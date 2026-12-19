import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createMcpToken, listMcpTokens, revokeMcpToken, authenticateMcpToken, authenticateDotUrlToken, activeMcpTokenCount }
  from './mcp-tokens.mjs';

const tmpEnv = async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'inf-mcp-tokens-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return { JOT_DATA: dir };
};

test('多令牌：生成只回一次明文、列表掩码、权限与过期、吊销', async t => {
  const env = await tmpEnv(t);
  const now = Date.parse('2026-12-19T00:00:00Z');
  assert.deepEqual(listMcpTokens(env, now), []);

  const ro = createMcpToken({ name: 'Claude Code', permission: 'read', expiresDays: 90 }, env, now);
  assert.match(ro.token, /^inf_[A-Za-z0-9_-]{40,}$/);
  assert.equal(ro.record.prefix, ro.token.slice(0, 12));
  assert.equal(ro.record.permission, 'read');
  assert.equal(ro.record.expiresAt, '2027-03-19T00:00:00.000Z');
  assert.equal(ro.record.status, 'active');
  assert.ok(!JSON.stringify(ro.record).includes(ro.token.slice(12)));

  const rw = createMcpToken({ name: 'Codex', permission: 'write' }, env, now);
  assert.equal(rw.record.expiresAt, null);
  const ct = createMcpToken({ name: 'Muse', permission: 'contribute', expiresDays: 30 }, env, now);
  assert.equal(ct.record.permission, 'contribute');
  assert.equal(activeMcpTokenCount(env, now), 3);
  assert.deepEqual(listMcpTokens(env, now).map(x => x.name).sort(), ['Claude Code', 'Codex', 'Muse']);

  // 鉴权：对的过、错的/格式不对的不过；最后使用时间落库
  assert.deepEqual(authenticateMcpToken(ro.token, env, now + 1000),
    { id: ro.record.id, name: 'Claude Code', permission: 'read' });
  assert.deepEqual(authenticateMcpToken(ct.token, env, now + 1000),
    { id: ct.record.id, name: 'Muse', permission: 'contribute' });
  assert.equal(listMcpTokens(env, now).find(x => x.id === ro.record.id).lastUsedAt,
    new Date(now + 1000).toISOString());
  assert.equal(authenticateMcpToken('inf_' + 'A'.repeat(43), env, now), null);
  assert.equal(authenticateMcpToken('not-a-token', env, now), null);
  assert.equal(authenticateMcpToken('', env, now), null);

  // 过期后失效
  assert.equal(authenticateMcpToken(ro.token, env, now + 91 * 86400000), null);
  assert.equal(listMcpTokens(env, now + 91 * 86400000).find(x => x.id === ro.record.id).status, 'expired');
  assert.equal(activeMcpTokenCount(env, now + 91 * 86400000), 1);

  // 吊销立即失效，重复吊销不报错
  assert.equal(revokeMcpToken(rw.record.id, env, now).status, 'revoked');
  assert.equal(revokeMcpToken(rw.record.id, env, now).status, 'revoked');
  assert.equal(authenticateMcpToken(rw.token, env, now), null);

  // 入参校验
  for (const bad of [{ name: '' }, { name: 'x', permission: 'admin' },
    { name: 'x', expiresDays: 0 }, { name: 'x', expiresDays: 1.5 }, { name: 'x'.repeat(61) }]) {
    assert.throws(() => createMcpToken(bad, env, now), e => e.reason === 'invalid_mcp_token');
  }
  assert.throws(() => revokeMcpToken(crypto.randomUUID(), env, now),
    e => e.reason === 'mcp_token_not_found');
});

test('MCP 服务：只读令牌看不到写工具，可写与主令牌全工具', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'inf-mcp-tokens-srv-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const env = { JOT_DATA: dir };
  const ro = createMcpToken({ name: '只读 agent', permission: 'read' }, env);
  const ct = createMcpToken({ name: 'Muse 协作', permission: 'contribute' }, env);
  const rw = createMcpToken({ name: '可写 agent', permission: 'write' }, env);
  const legacy = crypto.randomBytes(36).toString('base64url');

  process.env.JOT_DATA = dir;
  const { addProject } = await import('../../src/projects.mjs');
  addProject({ name: 'IRMAA Calc' });

  const sock = net.createServer();
  await new Promise((resolve, reject) => { sock.once('error', reject); sock.listen(0, '127.0.0.1', resolve); });
  const { port } = sock.address();
  await new Promise(resolve => sock.close(resolve));
  const endpoint = new URL('http://127.0.0.1:' + port + '/mcp');
  const child = spawn(process.execPath, [fileURLToPath(new URL('./server.mjs', import.meta.url))], {
    env: { ...process.env, JOT_DATA: dir, DOT_MCP_PORT: String(port), DOT_MCP_TOKEN: legacy,
      DOT_OPS_ALLOW_WRITE: '1' },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  t.after(async () => { if (child.exitCode === null) { const e = once(child, 'exit'); child.kill(); await e; } });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Server not ready')), 7000);
    child.stderr.on('data', b => { if (b.toString().includes('pilot ready')) { clearTimeout(timer); resolve(); } });
    child.once('exit', code => { clearTimeout(timer); reject(new Error('Server exited ' + code)); });
  });

  const toolsFor = async token => {
    const c = new Client({ name: 'mcp-tokens-test', version: '1.0.0' });
    await c.connect(new StreamableHTTPClientTransport(endpoint,
      { requestInit: { headers: { Authorization: 'Bearer ' + token } } }));
    try { return (await c.listTools()).tools.map(x => x.name).sort(); }
    finally { await c.close(); }
  };
  const writeTools = ['approve_followup', 'note_followup', 'propose_followup', 'propose_lesson',
    'record_ops_release', 'record_ops_result', 'record_site_release', 'reject_followup', 'submit_growth'];
  const contributeAllowed = ['list_playbook', 'note_followup', 'propose_followup', 'propose_lesson', 'submit_growth'];
  const contributeDenied = ['approve_followup', 'record_ops_release', 'record_ops_result', 'record_site_release', 'reject_followup'];

  const roTools = await toolsFor(ro.token);
  assert.ok(roTools.includes('list_ops_work') && roTools.includes('list_site_work') && roTools.includes('list_playbook'));
  assert.deepEqual(roTools.filter(n => writeTools.includes(n)), []);

  const ctTools = await toolsFor(ct.token);
  assert.deepEqual(contributeAllowed.filter(n => !ctTools.includes(n)), []);
  assert.deepEqual(ctTools.filter(n => contributeDenied.includes(n)), []);

  for (const token of [rw.token, legacy]) {
    const names = await toolsFor(token);
    assert.ok(names.includes('list_playbook'));
    assert.deepEqual(writeTools.filter(n => !names.includes(n)), []);
  }
  // 吊销后立刻 401
  revokeMcpToken(ro.record.id, env);
  const res = await fetch(endpoint, { method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream',
      authorization: 'Bearer ' + ro.token }, body: '{}' });
  assert.equal(res.status, 401);
});

test('Dot 专用 URL 令牌（dun_url）生命周期、权限隔离与脱敏', async t => {
  const env = await tmpEnv(t);
  const now = Date.parse('2026-12-19T00:00:00Z');

  // 默认 7 天过期，超过 30 天拒绝
  const dun = createMcpToken({ name: 'Dun', permission: 'dun_url' }, env, now);
  assert.match(dun.token, /^inf_dot\.[A-Za-z0-9_-]{43}$/);
  assert.equal(dun.record.permission, 'dun_url');
  assert.equal(dun.record.expiresAt, '2026-12-26T00:00:00.000Z');
  assert.throws(() => createMcpToken({ name: 'Dun31', permission: 'dun_url', expiresDays: 31 }, env, now),
    e => e.reason === 'invalid_mcp_token');

  // 普通令牌即便名字叫 dot 也不能走 Dot URL 鉴权；dun_url 不能走 Bearer
  const fakeDot = createMcpToken({ name: 'dot', permission: 'write' }, env, now);
  assert.equal(authenticateDotUrlToken(fakeDot.token, env, now + 1000), null);
  assert.equal(authenticateMcpToken(dun.token, env, now + 1000), null);

  // 正常鉴权返回固定 dun 授权且更新 lastUsedAt；过期与吊销失效
  assert.deepEqual(authenticateDotUrlToken(dun.token, env, now + 2000),
    { id: dun.record.id, name: 'Dun', permission: 'dun_url', dotUrlRole: 'dun' });
  assert.equal(listMcpTokens(env, now).find(x => x.id === dun.record.id).lastUsedAt,
    new Date(now + 2000).toISOString());
  assert.equal(authenticateDotUrlToken(dun.token, env, now + 8 * 86400000), null);

  // 脱敏遮罩裸 inf_dot. 令牌与 ?token=
  const { redact } = await import('../../src/redact.mjs');
  const maskedUrl = redact(`https://sea.heimaomi.com/mcp?token=${dun.token}`).text;
  const maskedBare = redact(`token ${dun.token}_`).text;
  assert.ok(!maskedUrl.includes(dun.token.slice(12)));
  assert.ok(!maskedBare.includes(dun.token.slice(12)));
  assert.equal(redact('regular_english_word').text, 'regular_english_word');
});

test('MCP 服务：Dot 专用 URL 鉴权、工具白名单与异常参数拒绝', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'inf-mcp-dot-url-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const env = { JOT_DATA: dir };
  const dun = createMcpToken({ name: 'Dun', permission: 'dun_url', expiresDays: 7 }, env);
  const bearerTok = createMcpToken({ name: 'dot', permission: 'write' }, env);
  const legacy = crypto.randomBytes(36).toString('base64url');

  process.env.JOT_DATA = dir;
  const { addProject } = await import('../../src/projects.mjs');
  addProject({ name: 'IRMAA Calc' });

  const sock = net.createServer();
  await new Promise((resolve, reject) => { sock.once('error', reject); sock.listen(0, '127.0.0.1', resolve); });
  const { port } = sock.address();
  await new Promise(resolve => sock.close(resolve));
  const baseUrl = `http://127.0.0.1:${port}/mcp`;
  const child = spawn(process.execPath, [fileURLToPath(new URL('./server.mjs', import.meta.url))], {
    env: {
      ...process.env,
      JOT_DATA: dir,
      DOT_MCP_PORT: String(port),
      DOT_MCP_TOKEN: legacy,
      DOT_OPS_SITES_JSON: JSON.stringify([{ engineId: 'eng_test1', siteId: 's_test1', domain: 'example.com', label: 'Example Tool' }]),
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  t.after(async () => { if (child.exitCode === null) { const e = once(child, 'exit'); child.kill(); await e; } });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Server not ready')), 7000);
    child.stderr.on('data', b => { if (b.toString().includes('pilot ready')) { clearTimeout(timer); resolve(); } });
    child.once('exit', code => { clearTimeout(timer); reject(new Error('Server exited ' + code)); });
  });

  // 1) SDK 使用纯带 query URL（无 Authorization 头）真实建连，仅暴露 2 个新词工具
  const dotClient = new Client({ name: 'dot-url-test', version: '1.0.0' });
  await dotClient.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}?token=${dun.token}`)));
  t.after(async () => { await dotClient.close().catch(() => {}); });
  const toolNames = (await dotClient.listTools()).tools.map(x => x.name).sort();
  assert.deepEqual(toolNames, ['discover_keyword', 'list_keyword_pool']);

  const poolRes = await dotClient.callTool({ name: 'list_keyword_pool', arguments: {} });
  assert.equal(poolRes.isError, undefined);
  assert.equal(JSON.parse(poolRes.content[0].text).status, 'ready');

  const discArgs = {
    keyword: 'example dot url keyword',
    key: 'dot-url-001',
    category: 'tool',
    intent: 'Test limited discover_keyword via Dot URL token',
    source_url: 'https://example.com/post/dot-url-test',
    evidence_summary: 'Verified example.com test signal',
  };
  const disc1 = await dotClient.callTool({ name: 'discover_keyword', arguments: discArgs });
  assert.equal(disc1.isError, undefined);
  assert.equal(JSON.parse(disc1.content[0].text).duplicate, false);
  const disc2 = await dotClient.callTool({ name: 'discover_keyword', arguments: discArgs });
  assert.equal(disc2.isError, undefined);
  assert.equal(JSON.parse(disc2.content[0].text).duplicate, true);

  // 2) 安全拒绝：普通 Bearer/主令牌走 query、dun_url 走 Bearer、混用 header、重复/多余参数、非 POST
  const postHeaders = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
  const badBearerOnDot = await fetch(baseUrl, { method: 'POST', headers: { ...postHeaders, authorization: 'Bearer ' + dun.token }, body: '{}' });
  assert.equal(badBearerOnDot.status, 401);

  for (const badUrl of [
    `${baseUrl}?token=${bearerTok.token}`,
    `${baseUrl}?token=${legacy}`,
    `${baseUrl}?token=${dun.token}&extra=1`,
    `${baseUrl}?token=${dun.token}&token=${dun.token}`,
    `${baseUrl}?token=`,
  ]) {
    const r = await fetch(badUrl, { method: 'POST', headers: postHeaders, body: '{}' });
    assert.ok(r.status === 400 || r.status === 401, `expected 400/401 for ${badUrl.slice(0, 40)}, got ${r.status}`);
    assert.equal(r.headers.get('cache-control'), 'no-store');
    assert.equal(r.headers.get('referrer-policy'), 'no-referrer');
    const txt = await r.text();
    assert.ok(!txt.includes(dun.token) && !txt.includes(bearerTok.token) && !txt.includes(legacy));
  }

  const mixed = await fetch(`${baseUrl}?token=${dun.token}`, {
    method: 'POST',
    headers: { ...postHeaders, authorization: 'Bearer ' + bearerTok.token },
    body: '{}',
  });
  assert.equal(mixed.status, 400);

  const getRes = await fetch(`${baseUrl}?token=${dun.token}`, { method: 'GET' });
  assert.equal(getRes.status, 405);
  assert.equal(getRes.headers.get('cache-control'), 'no-store');

  // 3) 吊销后立即 401
  revokeMcpToken(dun.record.id, env);
  const afterRevoke = await fetch(`${baseUrl}?token=${dun.token}`, { method: 'POST', headers: postHeaders, body: '{}' });
  assert.equal(afterRevoke.status, 401);
});
