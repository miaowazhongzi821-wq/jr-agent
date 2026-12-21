import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { registerPeerHubTools, MAX_THREAD_DEPTH } from './peer-hub.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PEERS = ['huangdou', 'landun', 'dun', 'antigravity'];

function tempEnv(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inf-peer-mcp-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { JOT_DATA: dir };
}

function makePolicyStore() {
  const policies = new Map();
  return {
    set(id, entry) {
      policies.set(id, { ...entry, capabilities: [...entry.capabilities] });
    },
    revoke(id) {
      policies.delete(id);
    },
    getActiveManagedPolicy(id, transport) {
      const p = policies.get(id);
      if (!p || p.transport !== transport) return null;
      return { ...p, capabilities: [...p.capabilities] };
    },
  };
}

function makeScopeDeps({ sites = ['alpha.example', 'beta.example'], tasks = {} } = {}) {
  const siteSet = new Set(sites.map(s => s.toLowerCase()));
  return {
    resolveSite(domain) {
      const d = String(domain || '').toLowerCase();
      if (!siteSet.has(d)) throw new Error('Site is outside the authorized ops allowlist.');
      return { domain: d, project: d, label: d };
    },
    readTask(tid) {
      const t = tasks[tid];
      if (!t) throw new Error('Task not found');
      return t;
    },
    taskMatchesSite(task, resolved) {
      return Boolean(task && task.site_ref?.domain === resolved.domain);
    },
  };
}

async function connectClient({ env, store, principal, scopeDeps }) {
  const mcp = new McpServer(
    { name: `peer-mcp-${principal.id}`, version: '0.1.0' },
    { capabilities: { tools: {} } },
  );
  const { registered } = registerPeerHubTools((name, spec, handler) => {
    mcp.registerTool(name, spec, handler);
    return true;
  }, {
    principal,
    getEnv: () => env,
    getActiveManagedPolicy: (id, transport) => store.getActiveManagedPolicy(id, transport),
    ...scopeDeps,
  });
  if (registered.length === 0) {
    mcp.server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [] }));
  }
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await mcp.connect(serverTransport);
  const client = new Client({ name: `client-${principal.id}`, version: '0.1.0' });
  await client.connect(clientTransport);
  return {
    client,
    close: async () => {
      await client.close();
      await mcp.close();
    },
  };
}

function managedPrincipal(id, agentKey, capabilities, revision = 1, transport = 'bearer') {
  return {
    id,
    name: agentKey,
    permission: 'custom',
    policy: { agentKey, agentLabel: agentKey, transport, revision, capabilities },
  };
}

test('MCP SDK tools/list enforces builtin whitelist, read-only vs write, custom role, and legacy exclusion', async (t) => {
  const env = tempEnv(t);
  const store = makePolicyStore();
  const scopeDeps = makeScopeDeps();

  const rwCaps = ['tasks.read', 'tasks.propose', 'tasks.report'];
  const roCaps = ['tasks.read'];
  const pRw = managedPrincipal('tok-rw', 'huangdou', rwCaps);
  const pRo = managedPrincipal('tok-ro', 'dun', roCaps);
  const pCustom = managedPrincipal('tok-custom', 'agent_0123456789ab', rwCaps);
  const pLegacy = { id: 'tok-leg', name: 'legacy', permission: 'write' };
  const pAnon = null;
  const pDunUrl = { id: 'tok-url', name: 'dun', permission: 'dun_url', dotUrlRole: 'dun' };

  store.set(pRw.id, pRw.policy);
  store.set(pRo.id, pRo.policy);
  store.set(pCustom.id, pCustom.policy);

  const sessions = await Promise.all([
    connectClient({ env, store, principal: pRw, scopeDeps }),
    connectClient({ env, store, principal: pRo, scopeDeps }),
    connectClient({ env, store, principal: pCustom, scopeDeps }),
    connectClient({ env, store, principal: pLegacy, scopeDeps }),
    connectClient({ env, store, principal: pAnon || { id: 'anon' }, scopeDeps }),
    connectClient({ env, store, principal: pDunUrl, scopeDeps }),
  ]);
  t.after(async () => { for (const s of sessions) await s.close(); });

  const [cRw, cRo, cCustom, cLegacy, cAnon, cDunUrl] = sessions.map(s => s.client);

  const rwTools = (await cRw.listTools()).tools.map(x => x.name).sort();
  assert.deepEqual(rwTools, [
    'agent_ack', 'agent_claim', 'agent_inbox', 'agent_list',
    'agent_reply', 'agent_result', 'agent_send', 'agent_thread',
  ]);
  const roTools = (await cRo.listTools()).tools.map(x => x.name).sort();
  assert.deepEqual(roTools, ['agent_inbox', 'agent_list', 'agent_result', 'agent_thread']);

  for (const c of [cCustom, cLegacy, cAnon, cDunUrl]) {
    assert.deepEqual((await c.listTools()).tools, []);
  }
});

test('MCP SDK end-to-end: 12 pairs, spoofing/.strict() rejection, site/task validation, privacy, revoke/role-change, and restart persistence', async (t) => {
  const env = tempEnv(t);
  const store = makePolicyStore();
  const scopeDeps = makeScopeDeps({
    sites: ['alpha.example', 'beta.example'],
    tasks: {
      'T-0001': { id: 'T-0001', site_ref: { domain: 'alpha.example' } },
      'T-0002': { id: 'T-0002', site_ref: { domain: 'beta.example' } },
    },
  });

  const caps = ['tasks.read', 'tasks.propose', 'tasks.report'];
  const sessions = {};
  for (const peer of PEERS) {
    const p = managedPrincipal(`tok-${peer}`, peer, caps);
    store.set(p.id, p.policy);
    sessions[peer] = await connectClient({ env, store, principal: p, scopeDeps });
  }
  t.after(async () => {
    for (const s of Object.values(sessions)) await s.close();
  });

  // All 12 directed pairs via tools/call
  let count = 0;
  for (const from of PEERS) {
    for (const to of PEERS) {
      if (from === to) continue;
      count++;
      const res = await sessions[from].client.callTool({
        name: 'agent_send',
        arguments: {
          to,
          kind: 'message',
          body: `mcp ${from} -> ${to} #${count}`,
          op_key: `mcp-pair-${count}`,
        },
      });
      assert.equal(res.isError, undefined);
      const data = JSON.parse(res.content[0].text);
      assert.equal(data.message.sender, from);
      assert.deepEqual(data.message.recipients, [to]);
      assert.equal(data.message.op_key, undefined);
    }
  }
  assert.equal(count, 12);

  // .strict() rejects extra properties (including caller/sender spoofing)
  const spoof = await sessions.huangdou.client.callTool({
    name: 'agent_send',
    arguments: {
      to: 'dun',
      body: 'spoof attempt',
      op_key: 'spoof-01',
      sender: 'antigravity',
    },
  });
  assert.equal(spoof.isError, true);

  // Site & task link validation (wrong site, nonexistent task, valid match)
  const badSite = await sessions.huangdou.client.callTool({
    name: 'agent_send',
    arguments: { to: 'dun', body: 'bad site', op_key: 'bad-site-1', site: 'gamma.example' },
  });
  assert.equal(badSite.isError, true);
  assert.match(badSite.content[0].text, /invalid_scope/);

  const wrongTaskSite = await sessions.huangdou.client.callTool({
    name: 'agent_send',
    arguments: { to: 'dun', body: 'mismatch', op_key: 'bad-link-1', site: 'alpha.example', task_id: 'T-0002' },
  });
  assert.equal(wrongTaskSite.isError, true);
  assert.match(wrongTaskSite.content[0].text, /invalid_scope/);

  const missingTask = await sessions.huangdou.client.callTool({
    name: 'agent_send',
    arguments: { to: 'dun', body: 'missing task', op_key: 'bad-task-1', site: 'alpha.example', task_id: 'T-9999' },
  });
  assert.equal(missingTask.isError, true);
  assert.match(missingTask.content[0].text, /invalid_scope/);

  const validLinked = await sessions.huangdou.client.callTool({
    name: 'agent_send',
    arguments: {
      to: ['antigravity', 'dun'],
      kind: 'task_request',
      body: 'Check alpha T-0001',
      op_key: 'valid-link-1',
      site: 'alpha.example',
      task_id: 'T-0001',
    },
  });
  assert.equal(validLinked.isError, undefined);
  const linkedMsg = JSON.parse(validLinked.content[0].text).message;

  // Claim returns ack_only: true, grants_task_execution: false
  const claimRes = await sessions.antigravity.client.callTool({
    name: 'agent_claim',
    arguments: { message_id: linkedMsg.id },
  });
  assert.equal(claimRes.isError, undefined);
  const claimData = JSON.parse(claimRes.content[0].text);
  assert.equal(claimData.ack_only, true);
  assert.equal(claimData.grants_task_execution, false);

  // Private reply inside broadcast is hidden from dun
  const privRep = await sessions.antigravity.client.callTool({
    name: 'agent_reply',
    arguments: {
      message_id: linkedMsg.id,
      to: ['huangdou'],
      body: 'private finding',
      op_key: 'priv-find-1',
    },
  });
  assert.equal(privRep.isError, undefined);
  const privRepId = JSON.parse(privRep.content[0].text).message.id;

  const dunRead = await sessions.dun.client.callTool({
    name: 'agent_result',
    arguments: { message_id: linkedMsg.id },
  });
  assert.equal(dunRead.isError, undefined);
  assert.equal(JSON.parse(dunRead.content[0].text).replies.length, 0);

  const dunGuess = await sessions.dun.client.callTool({
    name: 'agent_result',
    arguments: { message_id: privRepId },
  });
  assert.equal(dunGuess.isError, true);
  assert.match(dunGuess.content[0].text, /not_found/);

  // Depth limit via MCP SDK
  let lastId = linkedMsg.id;
  for (let d = 1; d <= MAX_THREAD_DEPTH; d++) {
    const actor = d % 2 === 1 ? 'antigravity' : 'huangdou';
    const r = await sessions[actor].client.callTool({
      name: 'agent_reply',
      arguments: { message_id: lastId, to: [actor === 'huangdou' ? 'antigravity' : 'huangdou'], body: `d${d}`, op_key: `mcp-d-${d}` },
    });
    assert.equal(r.isError, undefined);
    lastId = JSON.parse(r.content[0].text).message.id;
  }
  const overDepth = await sessions.antigravity.client.callTool({
    name: 'agent_reply',
    arguments: { message_id: lastId, to: ['huangdou'], body: 'too deep', op_key: 'mcp-d-over' },
  });
  assert.equal(overDepth.isError, true);
  assert.match(overDepth.content[0].text, /depth_limit/);

  // Read-side scope check rejects when site is removed from allowlist
  const restrictedScope = makeScopeDeps({ sites: ['beta.example'], tasks: {} });
  const restrictedSession = await connectClient({
    env,
    store,
    principal: managedPrincipal('tok-huangdou', 'huangdou', caps),
    scopeDeps: restrictedScope,
  });
  t.after(() => restrictedSession.close());
  const readRevokedSite = await restrictedSession.client.callTool({
    name: 'agent_result',
    arguments: { message_id: linkedMsg.id },
  });
  assert.equal(readRevokedSite.isError, true);
  assert.match(readRevokedSite.content[0].text, /invalid_scope/);

  // Restart persistence: fresh session still reads stored thread
  const freshSession = await connectClient({
    env,
    store,
    principal: managedPrincipal('tok-huangdou', 'huangdou', caps),
    scopeDeps,
  });
  t.after(() => freshSession.close());
  const persisted = await freshSession.client.callTool({
    name: 'agent_thread',
    arguments: { thread_id: linkedMsg.thread_id },
  });
  assert.equal(persisted.isError, undefined);
  assert.ok(JSON.parse(persisted.content[0].text).messages.length >= 2);

  // Role change invalidates live check immediately
  store.set('tok-landun', { ...sessions.landun ? {} : {}, agentKey: 'dun', agentLabel: 'dun', transport: 'bearer', revision: 1, capabilities: caps });
  const roleChanged = await sessions.landun.client.callTool({ name: 'agent_list', arguments: {} });
  assert.equal(roleChanged.isError, true);
  assert.match(roleChanged.content[0].text, /unauthorized/);

  // Revoke invalidates live check immediately
  store.revoke('tok-dun');
  const revoked = await sessions.dun.client.callTool({ name: 'agent_inbox', arguments: {} });
  assert.equal(revoked.isError, true);
  assert.match(revoked.content[0].text, /unauthorized/);
});

test('multi-process real SQLite concurrency: idempotent race and parallel distinct sends', async (t) => {
  const env = tempEnv(t);
  const runChild = (payload) => new Promise((resolve, reject) => {
    const script = `
      import { sendPeerMessage } from './peer-hub.mjs';
      const p = JSON.parse(process.argv[1]);
      try {
        const res = sendPeerMessage(p.msg, { JOT_DATA: p.dir });
        console.log(JSON.stringify({ ok: true, id: res.message.id, duplicate: res.duplicate }));
      } catch (e) {
        console.log(JSON.stringify({ ok: false, code: e.code || 'err', message: e.message }));
      }
    `;
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, JSON.stringify({ ...payload, dir: env.JOT_DATA })], {
      cwd: HERE,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    child.once('close', code => {
      if (code !== 0) return reject(new Error(`child exited ${code}: ${err}`));
      resolve(JSON.parse(out.trim()));
    });
  });

  // 4 processes racing the exact same (sender, op_key)
  const race = await Promise.all(Array.from({ length: 4 }, () => runChild({
    msg: { sender: 'huangdou', to: 'antigravity', kind: 'message', body: 'race body', opKey: 'proc-race-01' },
  })));
  assert.ok(race.every(r => r.ok), JSON.stringify(race));
  assert.equal(new Set(race.map(r => r.id)).size, 1);
  assert.equal(race.filter(r => !r.duplicate).length, 1);
  assert.equal(race.filter(r => r.duplicate).length, 3);

  // 4 processes sending distinct messages concurrently
  const distinct = await Promise.all(PEERS.map((sender, i) => runChild({
    msg: { sender, to: PEERS[(i + 1) % PEERS.length], kind: 'message', body: `proc distinct ${i}`, opKey: `proc-dist-${i}` },
  })));
  assert.ok(distinct.every(r => r.ok && !r.duplicate), JSON.stringify(distinct));
});
