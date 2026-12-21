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
import {
  registerKeywordPoolTools,
  registerManagedKeywordPoolTools,
  registerDotUrlKeywordPoolTools,
  parseActorMap,
  resolveKeywordPoolActor,
} from './keyword-pool-tools.mjs';
import { POLICY_PRESETS, projectLegacyPermission } from './mcp-policy.mjs';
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

test('managed policy Dun URL + custom Agent: cross-stage anti-self-review without spoofing', async (t) => {
  if (process.platform === 'win32') {
    t.skip('Requires POSIX 0600; run on Linux');
    return;
  }

  const { createMcpAgent } = await import('./mcp-tokens.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inf-kw-managed-'));
  const customAgent = createMcpAgent({ label: '独立研究员', roleSummary: '外链与复核' }, { JOT_DATA: dir });

  const dunUrlTok = createMcpToken({
    name: 'Dun 综合',
    agentKey: 'dun',
    transport: 'url',
    capabilities: ['keywords.read', 'keywords.discover', 'keywords.review.seo', 'keywords.review.qa'],
  }, { JOT_DATA: dir });
  const dunBackupTok = createMcpToken({
    name: 'Dun 第二把',
    agentKey: 'dun',
    transport: 'bearer',
    capabilities: ['keywords.read', 'keywords.review.seo', 'keywords.review.qa'],
  }, { JOT_DATA: dir });
  const customTok = createMcpToken({
    name: '研究员令牌',
    agentKey: customAgent.key,
    transport: 'bearer',
    capabilities: ['keywords.read', 'keywords.discover', 'keywords.review.seo', 'keywords.review.qa'],
  }, { JOT_DATA: dir });

  const port = await freePort();
  const child = await startMcpProcess({
    JOT_DATA: dir,
    DOT_MCP_PORT: String(port),
    DOT_MCP_TOKEN: '',
  });

  const mcpUrl = `http://127.0.0.1:${port}/mcp`;
  const clients = [];
  t.after(async () => {
    for (const c of clients) await c.close().catch(() => {});
    await stopChild(child);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const dunClient = new Client({ name: 'dun-url', version: '1.0.0' });
  await dunClient.connect(new StreamableHTTPClientTransport(new URL(`${mcpUrl}?token=${dunUrlTok.token}`)));
  clients.push(dunClient);

  const dunBackup = new Client({ name: 'dun-bearer', version: '1.0.0' });
  await dunBackup.connect(new StreamableHTTPClientTransport(new URL(mcpUrl), {
    requestInit: { headers: { Authorization: `Bearer ${dunBackupTok.token}` } },
  }));
  clients.push(dunBackup);

  const customClient = new Client({ name: 'custom-agent', version: '1.0.0' });
  await customClient.connect(new StreamableHTTPClientTransport(new URL(mcpUrl), {
    requestInit: { headers: { Authorization: `Bearer ${customTok.token}` } },
  }));
  clients.push(customClient);

  // 1) Dun 通过 URL 提交新词
  const discRes = await dunClient.callTool({
    name: 'discover_keyword',
    arguments: {
      keyword: 'cross stage test tool',
      key: 'mng-disc-1',
      category: 'tool',
      intent: 'Test cross-stage review rules',
      source_url: 'https://example.com/cross-stage-1',
      evidence_summary: 'Discovered via URL transport',
    },
  });
  assert.equal(discRes.isError, undefined, JSON.stringify(discRes));
  const kwId = discRes.structuredContent.item.id;
  assert.equal(discRes.structuredContent.item.discovered_by, 'Dun');

  // 2) Dun 换另一把 token 也不能自审自己发现的词
  const selfClaim = await dunBackup.callTool({
    name: 'claim_keyword',
    arguments: { id: kwId },
  });
  assert.equal(selfClaim.isError, true);
  assert.match(selfClaim.content[0].text, /self_review_forbidden/);

  // 3) 自定义 Agent 领取并完成 SEO 复核 (pass_to_qa)
  const seoClaim = await customClient.callTool({ name: 'claim_keyword', arguments: { id: kwId } });
  assert.equal(seoClaim.isError, undefined, JSON.stringify(seoClaim));
  const seoCid = seoClaim.structuredContent.claim.claim_id;
  const seoRev = await customClient.callTool({
    name: 'review_keyword',
    arguments: {
      id: kwId,
      claim_id: seoCid,
      key: 'mng-seo-1',
      verdict: 'pass_to_qa',
      seo_class: 'a_fresh',
      reason: 'A fresh SERP verified',
      evidence_url: 'https://example.com/serp-proof',
      metrics: { new_pages_90d: 7, rd_0_5_count: 8, fresh_low_rd_count: 7 },
    },
  });
  assert.equal(seoRev.isError, undefined, JSON.stringify(seoRev));
  assert.equal(seoRev.structuredContent.item.status, 'product_qa');
  assert.equal(seoRev.structuredContent.item.reviews[0].by, '独立研究员');

  // 4) 同一个自定义 Agent 不能包办产品 QA 环节
  const sameAgentQa = await customClient.callTool({ name: 'claim_keyword', arguments: { id: kwId } });
  assert.equal(sameAgentQa.isError, true);
  assert.match(sameAgentQa.content[0].text, /cross_stage_self_review_forbidden/);

  // 5) 自定义 Agent 提交的新词，Dun 可做 SEO 复核并推进，不能跳过限制
  const customDisc = await customClient.callTool({
    name: 'discover_keyword',
    arguments: {
      keyword: 'dun reviews custom kw',
      key: 'mng-disc-2',
      category: 'tool',
      intent: 'Test Dun reviewing custom agent keyword',
      source_url: 'https://example.com/cross-stage-2',
      evidence_summary: 'Custom agent discovery',
    },
  });
  assert.equal(customDisc.isError, undefined);
  const kwId2 = customDisc.structuredContent.item.id;
  const dunSeoClaim = await dunClient.callTool({ name: 'claim_keyword', arguments: { id: kwId2 } });
  assert.equal(dunSeoClaim.isError, undefined, JSON.stringify(dunSeoClaim));
  const dunSeoArgs = {
    id: kwId2,
    claim_id: dunSeoClaim.structuredContent.claim.claim_id,
    key: 'mng-dun-seo-1',
    verdict: 'pass_to_qa',
    seo_class: 'a_fresh',
    reason: 'Dun SEO review verified fresh SERP',
    evidence_url: 'https://example.com/dun-seo-proof',
    metrics: { new_pages_90d: 6, rd_0_5_count: 7, fresh_low_rd_count: 6 },
  };
  const dunSeoRev = await dunClient.callTool({ name: 'review_keyword', arguments: dunSeoArgs });
  assert.equal(dunSeoRev.isError, undefined, JSON.stringify(dunSeoRev));
  assert.equal(dunSeoRev.structuredContent.item.status, 'product_qa');
  const dunSeoReplay = await dunClient.callTool({ name: 'review_keyword', arguments: dunSeoArgs });
  assert.equal(dunSeoReplay.isError, undefined);
  assert.equal(dunSeoReplay.structuredContent.duplicate, true);
  const dunCrossQa = await dunBackup.callTool({ name: 'claim_keyword', arguments: { id: kwId2 } });
  assert.equal(dunCrossQa.isError, true);
  assert.match(dunCrossQa.content[0].text, /cross_stage_self_review_forbidden/);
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

test('managed policy presets: seo_review/product_qa discover + keyword_dual_review backup + legacy non-escalation (portable)', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inf-kw-presets-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { JOT_DATA: dir };

  const presetById = (id) => POLICY_PRESETS.find((p) => p.id === id);
  const seoPreset = presetById('seo_review');
  const qaPreset = presetById('product_qa');
  const dualPreset = presetById('keyword_dual_review');
  const dunPreset = presetById('dun_research');

  assert.ok(seoPreset.capabilities.includes('keywords.discover'));
  assert.ok(seoPreset.capabilities.includes('keywords.review.seo'));
  assert.ok(qaPreset.capabilities.includes('keywords.discover'));
  assert.ok(qaPreset.capabilities.includes('keywords.review.qa'));
  assert.deepEqual(
    [...dualPreset.capabilities].sort(),
    ['keywords.read', 'keywords.review.qa', 'keywords.review.seo'],
  );
  assert.ok(dunPreset.capabilities.includes('keywords.discover'));

  // Legacy permissions must NOT auto-expand
  assert.deepEqual(projectLegacyPermission('contribute', 'huangdou').includes('keywords.discover'), false);
  assert.deepEqual(projectLegacyPermission('contribute', 'landun').includes('keywords.discover'), false);
  assert.deepEqual(projectLegacyPermission('read', 'antigravity').includes('keywords.review.seo'), false);
  assert.deepEqual(projectLegacyPermission('dun_url', 'dun'), ['keywords.read', 'keywords.discover']);

  const makeManagedClient = async (agentKey, agentLabel, tokenId, capabilities) => {
    const mcp = new McpServer({ name: `mng-${tokenId}`, version: '0.1.0' });
    registerManagedKeywordPoolTools((n, s, h) => mcp.registerTool(n, s, h), {
      policy: { agentKey, agentLabel, tokenId, capabilities },
      env,
      handlers: { listKeywordPool, discoverKeyword, claimKeyword, appendKeywordEvidence, reviewKeyword },
    });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await mcp.connect(st);
    const client = new Client({ name: tokenId, version: '1.0.0' });
    await client.connect(ct);
    t.after(async () => {
      await client.close().catch(() => {});
      await mcp.close().catch(() => {});
    });
    return client;
  };

  const hd = await makeManagedClient('huangdou', '黄豆儿', 'tok-hd-1', seoPreset.capabilities);
  const ld = await makeManagedClient('landun', '蓝墩儿', 'tok-ld-1', qaPreset.capabilities);
  const agyDual = await makeManagedClient('antigravity', 'Antigravity', 'tok-agy-dual', dualPreset.capabilities);
  const dun = await makeManagedClient('dun', 'Dun', 'tok-dun-1', dunPreset.capabilities);
  const ro = await makeManagedClient('antigravity', 'AGY只读', 'tok-agy-ro', presetById('readonly').capabilities);

  // Verify tool exposure
  const agyTools = (await agyDual.listTools()).tools.map((x) => x.name).sort();
  assert.deepEqual(agyTools, ['append_keyword_evidence', 'claim_keyword', 'list_keyword_pool', 'review_keyword']);
  const roTools = (await ro.listTools()).tools.map((x) => x.name).sort();
  assert.deepEqual(roTools, ['list_keyword_pool']);

  // Verify dun_url remains restricted to list + discover
  const dotMcp = new McpServer({ name: 'dot-url-check', version: '0.1.0' });
  const dotReg = registerDotUrlKeywordPoolTools(dotMcp, {
    principal: { id: 'tok-dot-1', permission: 'dun_url', dotUrlRole: 'dun' },
    env,
    handlers: { listKeywordPool, discoverKeyword },
  });
  assert.deepEqual(dotReg.registered, ['list_keyword_pool', 'discover_keyword']);
  await dotMcp.close().catch(() => {});

  // 1) Huangdou discovers -> AGY (dual preset) SEO -> Landun QA -> owner_review
  const d1 = await hd.callTool({
    name: 'discover_keyword',
    arguments: {
      keyword: 'mcp dual preset check',
      key: 'mcp-hd-1',
      category: 'tool',
      intent: 'Check preset discovery permission',
      source_url: 'https://example.com/mcp-hd-1',
      evidence_summary: 'Discovered by Huangdou',
    },
  });
  assert.equal(d1.isError, undefined, JSON.stringify(d1));
  const id1 = d1.structuredContent.item.id;
  assert.equal(d1.structuredContent.item.review_stage, 'seo_review');
  assert.equal(d1.structuredContent.item.suggested_reviewer, 'Antigravity 或 Dun（需补位授权）');

  // Huangdou cannot self-claim own discovery
  const hdSelf = await hd.callTool({ name: 'claim_keyword', arguments: { id: id1 } });
  assert.equal(hdSelf.isError, true);
  assert.match(hdSelf.content[0].text, /self_review_forbidden/);

  const agyClaim = await agyDual.callTool({ name: 'claim_keyword', arguments: { id: id1 } });
  assert.equal(agyClaim.isError, undefined, JSON.stringify(agyClaim));
  const agySeo = await agyDual.callTool({
    name: 'review_keyword',
    arguments: {
      id: id1,
      claim_id: agyClaim.structuredContent.claim.claim_id,
      key: 'mcp-agy-seo-1',
      verdict: 'pass_to_qa',
      seo_class: 'b_aged',
      reason: 'Aged SERP verified',
      evidence_url: 'https://example.com/mcp-agy-seo-1',
      metrics: { niche_site_age_days: 260 },
    },
  });
  assert.equal(agySeo.isError, undefined, JSON.stringify(agySeo));
  assert.equal(agySeo.structuredContent.item.review_stage, 'product_qa');
  assert.equal(agySeo.structuredContent.item.suggested_reviewer, '蓝墩儿');

  // AGY cannot cross-stage into QA on same item
  const agyCross = await agyDual.callTool({ name: 'claim_keyword', arguments: { id: id1 } });
  assert.equal(agyCross.isError, true);
  assert.match(agyCross.content[0].text, /cross_stage_self_review_forbidden/);

  const ldClaim = await ld.callTool({ name: 'claim_keyword', arguments: { id: id1 } });
  assert.equal(ldClaim.isError, undefined, JSON.stringify(ldClaim));
  const ldQa = await ld.callTool({
    name: 'review_keyword',
    arguments: {
      id: id1,
      claim_id: ldClaim.structuredContent.claim.claim_id,
      key: 'mcp-ld-qa-1',
      verdict: 'to_owner',
      reason: 'Product QA approved',
      evidence_url: 'https://example.com/mcp-ld-qa-1',
    },
  });
  assert.equal(ldQa.isError, undefined, JSON.stringify(ldQa));
  assert.equal(ldQa.structuredContent.item.status, 'owner_review');
  assert.equal(ldQa.structuredContent.item.review_stage, 'owner_review');
  assert.equal(ldQa.structuredContent.item.suggested_reviewer, '站长');

  // 2) Landun discovers -> Huangdou SEO -> Dun QA -> owner_review
  const d2 = await ld.callTool({
    name: 'discover_keyword',
    arguments: {
      keyword: 'mcp landun found idea',
      key: 'mcp-ld-2',
      category: 'saas',
      intent: 'Check Landun discovery and Dun QA',
      source_url: 'https://example.com/mcp-ld-2',
      evidence_summary: 'Discovered by Landun',
    },
  });
  assert.equal(d2.isError, undefined, JSON.stringify(d2));
  const id2 = d2.structuredContent.item.id;
  assert.equal(d2.structuredContent.item.suggested_reviewer, '黄豆儿');

  const hdClaim2 = await hd.callTool({ name: 'claim_keyword', arguments: { id: id2 } });
  assert.equal(hdClaim2.isError, undefined, JSON.stringify(hdClaim2));
  const hdSeo2 = await hd.callTool({
    name: 'review_keyword',
    arguments: {
      id: id2,
      claim_id: hdClaim2.structuredContent.claim.claim_id,
      key: 'mcp-hd-seo-2',
      verdict: 'pass_to_qa',
      seo_class: 'b_aged',
      reason: 'SERP gap verified',
      evidence_url: 'https://example.com/mcp-hd-seo-2',
      metrics: { niche_site_age_days: 210 },
    },
  });
  assert.equal(hdSeo2.isError, undefined, JSON.stringify(hdSeo2));

  const dunClaim2 = await dun.callTool({ name: 'claim_keyword', arguments: { id: id2 } });
  assert.equal(dunClaim2.isError, undefined, JSON.stringify(dunClaim2));
  const dunQa2 = await dun.callTool({
    name: 'review_keyword',
    arguments: {
      id: id2,
      claim_id: dunClaim2.structuredContent.claim.claim_id,
      key: 'mcp-dun-qa-2',
      verdict: 'to_owner',
      reason: 'QA passed by Dun',
      evidence_url: 'https://example.com/mcp-dun-qa-2',
    },
  });
  assert.equal(dunQa2.isError, undefined, JSON.stringify(dunQa2));
  assert.equal(dunQa2.structuredContent.item.status, 'owner_review');

  // Readonly client sees sanitized projection fields
  const listed = await ro.callTool({ name: 'list_keyword_pool', arguments: { status: 'owner_review' } });
  assert.equal(listed.isError, undefined);
  assert.equal(listed.structuredContent.total, 2);
  assert.equal(listed.structuredContent.items[0].review_stage, 'owner_review');
  assert.equal(listed.structuredContent.items[0].suggested_reviewer, '站长');
  assert.equal(listed.structuredContent.items[0].next_owner, 'owner');
});
