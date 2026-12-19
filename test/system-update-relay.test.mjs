import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { hostUpdate, inspectInstallation } from '../scripts/jr-update-host.mjs';
import { request, fetcher, digest, old, image } from './helpers/system-update-fixture.mjs';

const next = 'sha256:' + '2'.repeat(64);
const uiId = '4'.repeat(64);
const uiNextId = '5'.repeat(64);
const mcpId = '6'.repeat(64);
const relayId = '7'.repeat(64);
const baseFiles = [
  '/deploy/compose.yaml',
  '/deploy/compose.override.yaml',
  '/deploy/compose.update.yaml',
  '/deploy/compose.loginfix.yaml',
];

async function relayFixture(t, { pending = true } = {}) {
  const root = await fs.mkdtemp(join(tmpdir(), 'jot-relay-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const queue = join(root, 'exchange');
  const state = join(root, 'private');
  await fs.mkdir(join(queue, 'status'), { recursive: true, mode: 0o755 });
  await fs.mkdir(join(queue, 'requests'));
  const req = join(queue, 'requests', 'request.json');
  if (pending) await fs.writeFile(req, JSON.stringify(request));
  const sock = join(root, 'ui.sock');
  return {
    root,
    queue,
    state,
    req,
    sock,
    status: join(queue, 'status', 'status.json'),
    env: {
      JOT_UPDATE_EXCHANGE: queue,
      JOT_UPDATE_HOST_STATE: state,
      JOT_UPDATE_COMPOSE_PROJECT: 'real',
      JOT_UPDATE_COMPOSE_FILES_JSON: JSON.stringify(baseFiles),
      JR_RELAY_SOCKET: sock,
      JR_RELAY_HOST: 'sea.heimaomi.com',
    },
  };
}

function fakeRelayDocker({
  activeFiles = [...baseFiles, '/tmp/current-image.compose.json'].join(','),
  missingMcp = false,
  missingRelay = false,
  relayWrongNs = false,
  relayUnhealthy = false,
  failHealth = false,
} = {}) {
  let active = old;
  let currentUiId = uiId;
  let currentFiles = activeFiles;
  let running = true;
  const calls = [];
  const run = async args => {
    calls.push(args);
    if (args[0] === 'pull') return '';
    if (args[0] === 'image') {
      const target = args[2].startsWith(image + '@');
      return JSON.stringify([{
        Id: target || args[2] === next ? next : old,
        RepoDigests: [image + '@' + digest],
        Config: {
          Labels: {
            'org.opencontainers.image.version': target || args[2] === next ? request.version : 'v1.0.0',
            'io.jr-agent.data-format': '1',
          },
        },
      }]);
    }
    if (args[0] === 'inspect') {
      const targetId = args[1];
      if (targetId === relayId) {
        return JSON.stringify([{
          Id: relayId,
          Image: 'sha256:' + '9'.repeat(64),
          State: { Running: true, Health: { Status: relayUnhealthy ? 'unhealthy' : 'healthy' } },
          HostConfig: { NetworkMode: relayWrongNs ? 'container:' + 'f'.repeat(64) : 'container:' + currentUiId },
          Mounts: [],
          Config: {
            Labels: {
              'com.docker.compose.project': 'real',
              'com.docker.compose.service': 'ui-relay',
              'com.docker.compose.project.config_files': currentFiles,
            },
          },
        }]);
      }
      const svc = targetId === mcpId ? 'mcp' : 'ui';
      return JSON.stringify([{
        Id: targetId,
        Image: active,
        State: { Running: true, Health: { Status: 'healthy' } },
        Mounts: [{ Destination: '/var/lib/jr-agent', Type: 'volume', Name: 'real_data' }],
        Config: {
          Labels: {
            'com.docker.compose.project': 'real',
            'com.docker.compose.service': svc,
            'com.docker.compose.project.config_files': currentFiles,
          },
        },
      }]);
    }
    if (args[0] === 'ps') {
      if (!running) return '';
      return missingMcp ? currentUiId + '\n' : currentUiId + '\n' + mcpId + '\n';
    }
    if (args.includes('ps')) {
      const svc = args.at(-1);
      if (!running) return '';
      if (svc === 'ui') return currentUiId + '\n';
      if (svc === 'mcp') return missingMcp ? '' : mcpId + '\n';
      if (svc === 'ui-relay') return missingRelay ? '' : relayId + '\n';
      return '';
    }
    if (args[0] === 'cp') {
      await fs.writeFile(join(args.at(-1), 'data.txt'), 'mock preserved data');
      return '';
    }
    if (args.includes('stop')) {
      running = false;
      return '';
    }
    if (args.includes('up')) {
      const override = args[args.lastIndexOf('--file') + 1];
      const config = JSON.parse(await fs.readFile(override, 'utf8'));
      const targets = args.slice(args.indexOf('up') + 1);
      if (targets.includes('ui')) {
        const isOld = config.services.ui.image === old;
        active = isOld ? old : next;
        currentUiId = isOld ? uiId : uiNextId;
        currentFiles = baseFiles.join(',') + ',' + override;
        running = true;
        if (!isOld && failHealth) throw Error('raw-health-output');
      }
      return '';
    }
    throw Error('unexpected: ' + args.join(' '));
  };
  return { run, calls };
}

test('relay mode accepts 4+1 compose layout, recreates relay, and probes /healthz', async t => {
  const f = await relayFixture(t);
  const persistent = join(f.state, 'current-image.compose.json');
  const mock = fakeRelayDocker({ activeFiles: [...baseFiles, persistent].join(',') });
  const probed = [];
  const probeRelay = async (sock, host) => {
    probed.push({ sock, host });
    return { ok: true, status: 200 };
  };
  const r = await hostUpdate({ env: f.env, run: mock.run, fetcher, probeRelay });
  assert.equal(r.state, 'success');
  assert.equal(r.current, request.version);
  const stopCall = mock.calls.find(a => a.includes('stop'));
  assert.ok(stopCall.includes('ui-relay') && stopCall.includes('mcp') && stopCall.includes('ui'));
  const upCalls = mock.calls.filter(a => a.includes('up'));
  assert.equal(upCalls.length, 2);
  assert.ok(upCalls[0].includes('ui') && upCalls[0].includes('mcp'));
  assert.ok(upCalls[1].includes('--force-recreate') && upCalls[1].includes('ui-relay'));
  assert.ok(probed.length >= 2);
  assert.equal(probed[0].sock, f.sock);
  assert.equal(probed[0].host, 'sea.heimaomi.com');
});

test('relay mode rejects wrong compose order or extra files', async t => {
  const f = await relayFixture(t, { pending: false });
  const reordered = [baseFiles[0], baseFiles[1], baseFiles[3], baseFiles[2]].join(',');
  const mock = fakeRelayDocker({ activeFiles: reordered });
  const r = await hostUpdate({ env: f.env, run: mock.run, fetcher, probeRelay: async () => ({ ok: true }) });
  assert.equal(r.state, 'failed');
  assert.equal(r.message, 'unsafe_compose_config');
});

test('relay mode rejects missing mcp and wrong relay namespace', async t => {
  const f1 = await relayFixture(t, { pending: false });
  const m1 = fakeRelayDocker({ activeFiles: baseFiles.join(','), missingMcp: true });
  const r1 = await hostUpdate({ env: f1.env, run: m1.run, fetcher, probeRelay: async () => ({ ok: true }) });
  assert.equal(r1.state, 'failed');
  assert.equal(r1.message, 'mcp_not_running');

  const f2 = await relayFixture(t, { pending: false });
  const m2 = fakeRelayDocker({ activeFiles: baseFiles.join(','), relayWrongNs: true });
  const r2 = await hostUpdate({ env: f2.env, run: m2.run, fetcher, probeRelay: async () => ({ ok: true }) });
  assert.equal(r2.state, 'failed');
  assert.equal(r2.message, 'relay_wrong_namespace');
});

test('relay mode rolls back ui, mcp, and relay when candidate health fails', async t => {
  const f = await relayFixture(t);
  const persistent = join(f.state, 'current-image.compose.json');
  const mock = fakeRelayDocker({ activeFiles: [...baseFiles, persistent].join(','), failHealth: true });
  const r = await hostUpdate({ env: f.env, run: mock.run, fetcher, probeRelay: async () => ({ ok: true }) });
  assert.equal(r.state, 'rolled_back');
  assert.equal(r.current, 'v1.0.0');
  const upCalls = mock.calls.filter(a => a.includes('up'));
  assert.equal(upCalls.length, 3); // candidate ui+mcp (fails), rollback ui+mcp, rollback ui-relay
  assert.match(upCalls[1][upCalls[1].lastIndexOf('--file') + 1], /previous\.compose\.json$/);
  assert.ok(upCalls[2].includes('--force-recreate') && upCalls[2].includes('ui-relay'));
});

test('inspectInstallation is strictly read-only and never mutates state or consumes requests', async t => {
  const f = await relayFixture(t, { pending: false });
  const persistent = join(f.state, 'current-image.compose.json');
  const mock = fakeRelayDocker({ activeFiles: [...baseFiles, persistent].join(',') });
  const info = await inspectInstallation({
    env: f.env,
    run: mock.run,
    fetcher,
    probeRelay: async () => ({ ok: true }),
  });
  assert.equal(info.ok, true);
  assert.equal(info.relayMode, true);
  assert.equal(info.relayOk, true);
  assert.equal(info.current, 'v1.0.0');
  assert.equal(info.latest.version, request.version);
  assert.equal(info.hasLock, false);
  assert.equal(info.hasRequest, false);
  await assert.rejects(fs.stat(f.status));
  await assert.rejects(fs.stat(join(f.state, 'terminal-receipt.json')));
  await assert.rejects(fs.stat(join(f.state, 'lock')));
});

test('real Unix socket /healthz probe succeeds on 200 ok:true and fails on 401', async t => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'jot-sock-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const sock = join(dir, 'relay.sock');
  let mode = 200;
  const seen = [];
  const srv = http.createServer((req, res) => {
    seen.push({ url: req.url, host: req.headers.host, cookie: req.headers.cookie });
    res.writeHead(mode, { 'content-type': 'application/json' });
    res.end(JSON.stringify(mode === 200 ? { ok: true } : { error: 'unauthorized' }));
  });
  await new Promise(resolve => srv.listen(sock, resolve));
  t.after(() => new Promise(resolve => srv.close(resolve)));

  const ok = await inspectInstallation({
    env: {
      JOT_UPDATE_EXCHANGE: join(dir, 'exchange'),
      JOT_UPDATE_HOST_STATE: join(dir, 'state'),
      JOT_UPDATE_COMPOSE_PROJECT: 'real',
      JOT_UPDATE_COMPOSE_FILES_JSON: JSON.stringify(baseFiles),
      JR_RELAY_SOCKET: sock,
      JR_RELAY_HOST: 'sea.heimaomi.com',
    },
    run: fakeRelayDocker({ activeFiles: baseFiles.join(',') }).run,
    fetcher,
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.relayOk, true);
  assert.equal(seen[0].url, '/healthz');
  assert.equal(seen[0].host, 'sea.heimaomi.com');
  assert.equal(seen[0].cookie, undefined);

  mode = 401;
  const bad = await inspectInstallation({
    env: {
      JOT_UPDATE_EXCHANGE: join(dir, 'exchange'),
      JOT_UPDATE_HOST_STATE: join(dir, 'state'),
      JOT_UPDATE_COMPOSE_PROJECT: 'real',
      JOT_UPDATE_COMPOSE_FILES_JSON: JSON.stringify(baseFiles),
      JR_RELAY_SOCKET: sock,
      JR_RELAY_HOST: 'sea.heimaomi.com',
    },
    run: fakeRelayDocker({ activeFiles: baseFiles.join(',') }).run,
    fetcher,
  });
  assert.equal(bad.ok, false);
  assert.equal(bad.error, 'relay_health_failed');
});
