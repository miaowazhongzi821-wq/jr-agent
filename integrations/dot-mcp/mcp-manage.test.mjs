import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { effectiveWorkspaceEnv, readWorkspaceSettings, saveWorkspaceSettings } from './workspace-settings.mjs';
import { listMcpConnections, testMcpConnection } from './mcp-manage.mjs';

function envFor(t) {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-manage-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { JOT_DATA: dir,
    DOT_GFS_PORTFOLIO_MCP_URL: 'https://gfs.example.com/mcp',
    DOT_GFS_PORTFOLIO_READ_TOKEN: 'dummy-main-credential',
    DOT_GFS_INSTANCES_JSON: JSON.stringify([{ id:'wiki', label:'游戏 wiki',
      url:'https://wiki.example.com/mcp', token:'dummy-wiki-credential' }]),
    DOT_MCP_TOKEN: 'dummy-inbound-credential-1234567890' };
}

test('集成保存后 UI 只回掩码信息，令牌进 env 不回显', t => {
  const env = envFor(t);
  const saved = saveWorkspaceSettings({ integrations:{ items:[
    { id:'webcafe', label:'哥飞工具箱', type:'mcp', url:'https://seo.example.com/mcp', token:'dummy-int-credential' },
  ] } }, env);
  assert.equal(saved.status, 'ready');
  assert.deepEqual(saved.integrations, [{ id:'webcafe', label:'哥飞工具箱', type:'mcp',
    host:'seo.example.com', endpointConfigured:true, tokenConfigured:true }]);
  assert.ok(!JSON.stringify(saved).includes('dummy-int-credential'));
  const items = JSON.parse(effectiveWorkspaceEnv(env).DOT_MCP_INTEGRATIONS_JSON);
  assert.equal(items[0].token, 'dummy-int-credential');
});

test('轮换令牌保留地址；换地址不给新令牌被拒；删除生效', t => {
  const env = envFor(t);
  saveWorkspaceSettings({ integrations:{ items:[
    { id:'a', label:'A', url:'https://a.example.com/mcp', token:'dummy-a-credential-1' } ] } }, env);
  const rotated = saveWorkspaceSettings({ integrations:{ items:[
    { id:'a', label:'A', token:'dummy-a-credential-2' } ] } }, env);
  assert.equal(rotated.status, 'ready');
  assert.equal(JSON.parse(effectiveWorkspaceEnv(env).DOT_MCP_INTEGRATIONS_JSON)[0].url, 'https://a.example.com/mcp');
  assert.equal(JSON.parse(effectiveWorkspaceEnv(env).DOT_MCP_INTEGRATIONS_JSON)[0].token, 'dummy-a-credential-2');
  const bad = saveWorkspaceSettings({ integrations:{ items:[
    { id:'a', label:'A', url:'https://b.example.com/mcp' } ] } }, env);
  assert.equal(bad.status, 'error');
  const cleared = saveWorkspaceSettings({ integrations:{ items:[] } }, env);
  assert.deepEqual(cleared.integrations, []);
  assert.equal(effectiveWorkspaceEnv(env).DOT_MCP_INTEGRATIONS_JSON, undefined);
});

test('连接清单只含 inf 自身与集成（GFS 不在此重复），不带明文', t => {
  const env = envFor(t);
  saveWorkspaceSettings({ integrations:{ items:[
    { id:'x', label:'X', type:'other', url:'https://x.example.com/mcp', token:'dummy-x-credential' } ] } }, env);
  const list = listMcpConnections(effectiveWorkspaceEnv(env));
  assert.deepEqual(list.map(c => c.key), ['self', 'integration:x']);
  assert.ok(list.every(c => c.tokenConfigured));
  assert.ok(!JSON.stringify(list).includes('credential'));
  assert.equal(readWorkspaceSettings(env).integrations[0].host, 'x.example.com');
});

test('连接测试：self 看令牌、未知 key 报错、401 报授权失败', async t => {
  const env = envFor(t);
  assert.equal((await testMcpConnection('self', { env })).status, 'ok');
  assert.equal((await testMcpConnection('nope', { env })).reason, 'unknown_connection');
  saveWorkspaceSettings({ integrations:{ items:[
    { id:'y', label:'Y', url:'https://y.example.com/mcp', token:'dummy-y-credential' } ] } }, env);
  const denied = await testMcpConnection('integration:y', { env: effectiveWorkspaceEnv(env) },
    { fetch: async () => new Response('no', { status: 401 }) });
  assert.equal((await testMcpConnection('gfs:wiki', { env })).reason, 'unknown_connection');
  assert.equal(denied.status, 'error');
  assert.equal(denied.reason, 'authorization_failed');
});
