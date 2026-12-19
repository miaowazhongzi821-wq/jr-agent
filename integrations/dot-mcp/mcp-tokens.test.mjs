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
import { createMcpToken, listMcpTokens, revokeMcpToken, authenticateMcpToken, activeMcpTokenCount }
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
