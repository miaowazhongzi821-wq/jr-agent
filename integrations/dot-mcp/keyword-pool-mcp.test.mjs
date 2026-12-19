import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { registerKeywordPoolTools, parseActorMap, resolveKeywordPoolActor } from './keyword-pool-tools.mjs';
import { createMcpToken } from './mcp-tokens.mjs';
import { listKeywordPool, discoverKeyword, claimKeyword, appendKeywordEvidence, reviewKeyword } from '../../src/keyword-pool.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

function startMcpProcess(env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['server.mjs'], {
      cwd: HERE,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      reject(new Error(`MCP server did not emit ready banner within timeout; stderr=${stderr.slice(0, 300)}`));
    }, 8000);
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
      if (stderr.includes('IRMAA MCP loopback pilot ready.')) {
        clearTimeout(timer);
        resolve(child);
      }
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`MCP server exited early (${code}); stderr=${stderr.slice(0, 300)}`));
    });
  });
}

function stopChild(child) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null || child.killed) return resolve();
    child.once('exit', () => resolve());
    child.kill('SIGTERM');
    setTimeout(() => resolve(), 2000);
  });
}

async function runMultiRoleAssertions(clients, expectEmptyPoolDir) {
  const { dun, hd, ld, rd } = clients;

  assert.deepEqual(
    (await rd.listTools()).tools.map((x) => x.name).filter((n) => n.includes('keyword')),
    ['list_keyword_pool'],
  );
  assert.deepEqual(
    (await dun.listTools()).tools.map((x) => x.name).filter((n) => n.includes('keyword')),
    ['list_keyword_pool', 'discover_keyword'],
  );
  for (const c of [hd, ld]) {
    assert.deepEqual(
      (await c.listTools()).tools.map((x) => x.name).filter((n) => n.includes('keyword')),
      ['list_keyword_pool', 'claim_keyword', 'append_keyword_evidence', 'review_keyword'],
    );
  }
  for (const c of [dun, hd, ld, rd]) {
    const names = (await c.listTools()).tools.map((x) => x.name);
    assert.ok(!names.includes('decide_keyword'), 'owner-only decide_keyword must never be registered');
  }

  // Dun discovers
  const disc = await dun.callTool({
    name: 'discover_keyword',
    arguments: {
      keyword: 'diagrams in tui',
      key: 'dun-tui-01',
      category: 'tool',
      intent: 'Check terminal width wrapping for ASCII/Mermaid diagrams',
      source_url: 'https://news.ycombinator.com/item?id=12345',
      evidence_summary: 'HN frontpage thread',
    },
  });
  assert.equal(disc.isError, undefined);
  const item = JSON.parse(disc.content[0].text).item;
  assert.equal(item.discovered_by_id, undefined);

  // Duplicate retry returns duplicate:true without error
  const discDup = await dun.callTool({
    name: 'discover_keyword',
    arguments: {
      keyword: 'diagrams in tui',
      key: 'dun-tui-01',
      category: 'tool',
      intent: 'Check terminal width wrapping for ASCII/Mermaid diagrams',
      source_url: 'https://news.ycombinator.com/item?id=12345',
      evidence_summary: 'HN frontpage thread',
    },
  });
  assert.equal(discDup.isError, undefined);
  assert.equal(JSON.parse(discDup.content[0].text).duplicate, true);

  // Landun cannot claim at discovered stage
  const wrongStageClaim = await ld.callTool({
    name: 'claim_keyword',
    arguments: { id: item.id, action: 'claim' },
  });
  assert.equal(wrongStageClaim.isError, true);

  // Huangdou claims, appends evidence, passes to QA
  const hdClaim = JSON.parse((await hd.callTool({
    name: 'claim_keyword',
    arguments: { id: item.id, action: 'claim', ttl_minutes: 60 },
  })).content[0].text);
  assert.ok(hdClaim.claim?.claim_id);

  // Reader list does not leak claim_id or private IDs
  const midList = JSON.parse((await rd.callTool({
    name: 'list_keyword_pool',
    arguments: { q: 'diagrams' },
  })).content[0].text);
  assert.equal(midList.items[0].claim.claim_id, undefined);
  assert.equal(midList.items[0].discovered_by_id, undefined);

  // Landun cannot append evidence with Huangdou's claim_id
  const hijack = await ld.callTool({
    name: 'append_keyword_evidence',
    arguments: {
      id: item.id,
      claim_id: hdClaim.claim.claim_id,
      key: 'hijack-1',
      summary: 'Attempted hijack',
      url: 'https://example.com/hijack',
    },
  });
  assert.equal(hijack.isError, true);

  const hdEv = await hd.callTool({
    name: 'append_keyword_evidence',
    arguments: {
      id: item.id,
      claim_id: hdClaim.claim.claim_id,
      key: 'hd-serp-01',
      kind: 'serp_us',
      summary: 'US top 10 check',
      url: 'https://example.com/serp-check',
      metrics: { new_pages_90d: 7, rd_0_5_count: 7, fresh_low_rd_count: 6 },
    },
  });
  assert.equal(hdEv.isError, undefined);

  const hdRev = await hd.callTool({
    name: 'review_keyword',
    arguments: {
      id: item.id,
      claim_id: hdClaim.claim.claim_id,
      key: 'hd-rev-01',
      verdict: 'pass_to_qa',
      seo_class: 'a_fresh',
      reason: '6/10 fresh low-RD pages',
      metrics: { new_pages_90d: 7, rd_0_5_count: 7, fresh_low_rd_count: 6 },
    },
  });
  assert.equal(hdRev.isError, undefined);

  // Landun claims product_qa and forwards to owner
  const ldClaim = JSON.parse((await ld.callTool({
    name: 'claim_keyword',
    arguments: { id: item.id, action: 'claim' },
  })).content[0].text);
  const ldRev = await ld.callTool({
    name: 'review_keyword',
    arguments: {
      id: item.id,
      claim_id: ldClaim.claim.claim_id,
      key: 'ld-rev-01',
      verdict: 'to_owner',
      reason: 'Verified gap against mermaid-cli',
      evidence_url: 'https://example.com/qa-check',
    },
  });
  assert.equal(ldRev.isError, undefined);

  const listed = JSON.parse((await rd.callTool({
    name: 'list_keyword_pool',
    arguments: { q: 'diagrams' },
  })).content[0].text);
  assert.equal(listed.total, 1);
  assert.equal(listed.sites, undefined);
  assert.equal(listed.items[0].status, 'owner_review');
  assert.equal(listed.items[0].discovered_by_id, undefined);
  assert.ok(fs.existsSync(path.join(expectEmptyPoolDir, 'keyword-pool.json')));
}

test('parseActorMap and resolveKeywordPoolActor reject prototype keys, owner role, and unmapped principals', () => {
  const raw = JSON.stringify({
    'tok-dun': 'dun',
    'tok-huang': 'huangdou',
    'tok-lan': 'landun',
    'tok-anti': 'antigravity',
    'tok-owner': 'owner',
    ['__proto__']: 'dun',
  });
  const map = parseActorMap(raw);
  assert.equal(map['tok-dun'], 'dun');
  assert.equal(map['tok-owner'], undefined);
  assert.equal(Object.getPrototypeOf(map), null);

  assert.equal(resolveKeywordPoolActor({ name: '主令牌', permission: 'write' }, { DOT_MCP_ACTOR_MAP: raw }), null);
  assert.equal(resolveKeywordPoolActor({ id: 'tok-unknown', name: 'dun', permission: 'write' }, { DOT_MCP_ACTOR_MAP: raw }), null);
  assert.equal(resolveKeywordPoolActor({ id: 'tok-owner', name: '站长', permission: 'write' }, { DOT_MCP_ACTOR_MAP: raw }), null);
  assert.deepEqual(resolveKeywordPoolActor({ id: 'tok-dun', name: 'Dun', permission: 'contribute' }, { DOT_MCP_ACTOR_MAP: raw }), {
    id: 'tok-dun',
    role: 'dun',
  });
});

test('registerKeywordPoolTools + InMemoryTransport end-to-end multi-role workflow (portable)', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inf-kw-mem-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const env = {
    JOT_DATA: dir,
    DOT_MCP_ACTOR_MAP: JSON.stringify({
      'id-dun': 'dun',
      'id-hd': 'huangdou',
      'id-ld': 'landun',
      'id-ag': 'antigravity',
    }),
  };

  const makeClient = async (principal, perm, label) => {
    const mcp = new McpServer({ name: `mem-${label}`, version: '0.1.0' });
    registerKeywordPoolTools(mcp, {
      principal,
      perm,
      env,
      handlers: { listKeywordPool, discoverKeyword, claimKeyword, appendKeywordEvidence, reviewKeyword },
    });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await mcp.connect(st);
    const client = new Client({ name: label, version: '1.0.0' });
    await client.connect(ct);
    t.after(async () => {
      await client.close().catch(() => {});
      await mcp.close().catch(() => {});
    });
    return client;
  };

  const dun = await makeClient({ id: 'id-dun', name: 'Dun' }, 'contribute', 'dun');
  const hd = await makeClient({ id: 'id-hd', name: '黄豆儿' }, 'contribute', 'hd');
  const ld = await makeClient({ id: 'id-ld', name: '蓝墩儿' }, 'write', 'ld');
  const rd = await makeClient({ id: 'id-ag', name: 'AG' }, 'read', 'rd');

  await runMultiRoleAssertions({ dun, hd, ld, rd }, dir);
});

test('unmapped master token does not expose keyword pool tools via real MCP SDK', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inf-kw-master-'));
  const masterToken = `test_master_${randomBytes(18).toString('hex')}`;
  const port = await freePort();
  const child = await startMcpProcess({
    JOT_DATA: dir,
    DOT_MCP_PORT: String(port),
    DOT_MCP_TOKEN: masterToken,
    DOT_MCP_ACTOR_MAP: JSON.stringify({ 'some-other-id': 'dun' }),
  });

  const mcpUrl = `http://127.0.0.1:${port}/mcp`;
  const client = new Client({ name: 'master-client', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(mcpUrl), {
    requestInit: { headers: { Authorization: `Bearer ${masterToken}` } },
  });
  await client.connect(transport);
  t.after(async () => {
    await client.close().catch(() => {});
    await stopChild(child);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const tools = (await client.listTools()).tools.map((x) => x.name);
  for (const name of ['list_keyword_pool', 'discover_keyword', 'claim_keyword', 'append_keyword_evidence', 'review_keyword', 'decide_keyword']) {
    assert.ok(!tools.includes(name), `unmapped master must not expose ${name}`);
  }
});

test('real multi-token SDK workflow (dun -> huangdou -> landun) on POSIX 0600 store', async (t) => {
  if (process.platform === 'win32') {
    t.skip('Requires POSIX 0600; run on Linux');
    return;
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inf-kw-posix-'));
  const dunTok = createMcpToken({ name: 'Dun', permission: 'contribute' }, { JOT_DATA: dir });
  const hdTok = createMcpToken({ name: '黄豆儿', permission: 'contribute' }, { JOT_DATA: dir });
  const ldTok = createMcpToken({ name: '蓝墩儿', permission: 'contribute' }, { JOT_DATA: dir });
  const readTok = createMcpToken({ name: '只读观察', permission: 'read' }, { JOT_DATA: dir });

  const actorMap = JSON.stringify({
    [dunTok.record.id]: 'dun',
    [hdTok.record.id]: 'huangdou',
    [ldTok.record.id]: 'landun',
    [readTok.record.id]: 'antigravity',
  });

  const port = await freePort();
  const child = await startMcpProcess({
    JOT_DATA: dir,
    DOT_MCP_PORT: String(port),
    DOT_MCP_TOKEN: '',
    DOT_MCP_ACTOR_MAP: actorMap,
  });

  const mcpUrl = `http://127.0.0.1:${port}/mcp`;
  const clients = [];
  t.after(async () => {
    for (const c of clients) await c.close().catch(() => {});
    await stopChild(child);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const connectAs = async (token, label) => {
    const client = new Client({ name: label, version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(mcpUrl), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    });
    await client.connect(transport);
    clients.push(client);
    return client;
  };

  const dun = await connectAs(dunTok.token, 'dun');
  const hd = await connectAs(hdTok.token, 'huangdou');
  const ld = await connectAs(ldTok.token, 'landun');
  const rd = await connectAs(readTok.token, 'reader');

  await runMultiRoleAssertions({ dun, hd, ld, rd }, dir);
});
