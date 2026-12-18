import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, statSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { effectiveWorkspaceEnv, readWorkspaceSettings, saveWorkspaceSettings } from './workspace-settings.mjs';

const token = 'dummy-outbound-credential';
const inbound = 'dummy-inbound-credential-1234567890';
const inboundNew = 'dummy-new-inbound-credential-1234567890';
const url = 'https://gfs.example.com/mcp';
const site = { engineId:'eng_1', siteId:'s_1', domain:'example.com', label:'Example' };
function envFor(t) {
  const dir = mkdtempSync(join(tmpdir(), 'workspace-settings-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { JOT_DATA: dir, DOT_GFS_PORTFOLIO_MCP_URL: url, DOT_GFS_PORTFOLIO_READ_TOKEN: token,
    DOT_GFS_PORTFOLIO_TOKEN_FILE:'/run/secrets/ignored', DOT_MCP_TOKEN: inbound, OTHER:'preserved' };
}
test('UI never returns secrets; saved options map to environment variables', t => {
  const env = envFor(t);
  assert.equal(readWorkspaceSettings(env).gfs.tokenConfigured, true);
  const saved = saveWorkspaceSettings({ mcp:{token:inboundNew}, gfs:{token:'another-test-credential'},
    ops:{enabled:true, allowWrites:false, keyword:true, sites:[site]},
    pilot:{gfsUrl:url, gfsToken:token, gscProperty:'https://irmaacalc.xyz/'} }, env);
  assert.equal(saved.status, 'ready');
  assert.equal(saved.mcp.tokenConfigured, true);
  assert.deepEqual(saved.ops.sites, [site]);
  assert.ok(!JSON.stringify(saved).includes('credential'));
  assert.equal(statSync(join(env.JOT_DATA,'workspace-settings.sqlite')).mode & 0o777, 0o600);
  const e = effectiveWorkspaceEnv(env);
  assert.equal(e.DOT_MCP_TOKEN, inboundNew);
  assert.equal(e.DOT_GFS_PORTFOLIO_READ_TOKEN, 'another-test-credential');
  assert.equal(e.DOT_GFS_PORTFOLIO_TOKEN_FILE, undefined);
  assert.equal(e.DOT_GFS_READ_TOKEN, token);
  assert.equal(e.DOT_GSC_PROPERTY, 'https://irmaacalc.xyz/');
  assert.equal(e.JOT_OPS_SCHEDULE, '1');
  assert.equal(e.DOT_OPS_ALLOW_WRITE, '0');
  assert.equal(e.JOT_OPS_KEYWORD_WATCH, '1');
  assert.equal(e.OTHER, 'preserved');
});
test('blank/missing preserves and explicit clear suppresses legacy token/file', t => {
  const env = envFor(t);
  assert.equal(saveWorkspaceSettings({ gfs:{token:' '} }, env).gfs.tokenConfigured, true);
  assert.equal(saveWorkspaceSettings({ mcp:{clearToken:true}, gfs:{clearToken:true} }, env).mcp.tokenConfigured, false);
  const e = effectiveWorkspaceEnv(env);
  assert.ok(!('DOT_MCP_TOKEN' in e));
  assert.ok(!('DOT_GFS_PORTFOLIO_READ_TOKEN' in e));
  assert.ok(!('DOT_GFS_PORTFOLIO_TOKEN_FILE' in e));
  assert.equal(e.DOT_GFS_PORTFOLIO_MCP_URL, url);
});
test('invalid updates do not modify prior settings', t => {
  const env = envFor(t);
  saveWorkspaceSettings({ ops:{enabled:true,sites:[site]} }, env);
  const bad = [{ listeningPort:8080 }, { gfs:{url:'https://user:secret@example.com/mcp'} },
    { gfs:{url:'https://example.com/mcp#'} }, { gfs:{url:'https://example.com/mcp?'} },
    { gfs:{url:'https://127.0.0.1/mcp'} }, { gfs:{url:'https://gfs.internal/mcp'} },
    { gfs:{url:'https://e.example.com/api/token/credential'} },
    { pilot:{gscProperty:'sc-domain:example.org'} }, { ops:{enabled:1} },
    { ops:{sites:[site,{...site, label:'Duplicate'}]} },
    { mcp:{token:'short'} }, { mcp:{token:inbound,clearToken:true} }];
  for (const data of bad) assert.deepEqual(saveWorkspaceSettings(data,env), {status:'error',reason:'invalid_workspace_settings'});
  assert.equal(readWorkspaceSettings(env).ops.enabled,true);
  assert.deepEqual(readWorkspaceSettings(env).ops.sites,[site]);
});
test('corrupt existing files, including empty files, are neither overwritten nor used for fallback', t => {
  const env = envFor(t);
  const file = join(env.JOT_DATA,'workspace-settings.sqlite');
  for (const value of ['', 'not sqlite: private']) {
    writeFileSync(file,value,{mode:0o600});
    assert.equal(readWorkspaceSettings(env).status,'error');
    assert.equal(effectiveWorkspaceEnv(env).DOT_MCP_TOKEN,undefined);
    assert.equal(effectiveWorkspaceEnv(env).DOT_GFS_PORTFOLIO_READ_TOKEN,undefined);
    assert.equal(effectiveWorkspaceEnv(env).OTHER,'preserved');
    assert.equal(saveWorkspaceSettings({ops:{enabled:true}},env).status,'error');
    assert.equal(readFileSync(file,'utf8'),value);
  }
});
test('refuses symlink to another private file', t => {
  const env = envFor(t);
  const target = join(env.JOT_DATA,'other');
  writeFileSync(target,'other',{mode:0o600});
  symlinkSync(target,join(env.JOT_DATA,'workspace-settings.sqlite'));
  assert.equal(readWorkspaceSettings(env).status,'error');
  assert.equal(saveWorkspaceSettings({},env).status,'error');
  assert.equal(readFileSync(target,'utf8'),'other');
});
test('only returns endpoint host, and changing even same-origin path never retains old token', t => {
  const env = envFor(t);
  assert.equal(readWorkspaceSettings(env).gfs.url, '');
  assert.equal(readWorkspaceSettings(env).gfs.host, 'gfs.example.com');
  assert.equal(readWorkspaceSettings(env).gfs.endpointConfigured, true);
  const updated = 'https://gfs.example.com/changed';
  assert.equal(saveWorkspaceSettings({gfs:{url:updated}},env).reason,'invalid_workspace_settings');
  const safe = saveWorkspaceSettings({gfs:{url:updated,clearToken:true}},env);
  assert.equal(safe.status,'ready');
  assert.equal(safe.gfs.tokenConfigured,false);
  assert.ok(!JSON.stringify(safe).includes('/changed'));
  assert.equal(effectiveWorkspaceEnv(env).DOT_GFS_PORTFOLIO_MCP_URL,updated);
  assert.equal(effectiveWorkspaceEnv(env).DOT_GFS_PORTFOLIO_READ_TOKEN,undefined);
});
test('extra GFS instances persist, UI hides tokens, env carries them, main stays legacy', t => {
  const env = envFor(t);
  const saved = saveWorkspaceSettings({ gfs: { instances: [
    { id:'wiki', label:'游戏 wiki', url:'https://wiki.example.com/mcp', token:'wiki-test-credential' }] } }, env);
  assert.equal(saved.status, 'ready');
  assert.deepEqual(saved.gfs.instances, [{ id:'wiki', label:'游戏 wiki', host:'wiki.example.com', endpointConfigured:true, tokenConfigured:true }]);
  assert.ok(!JSON.stringify(saved).includes('wiki-test-credential'));
  const e = effectiveWorkspaceEnv(env);
  assert.equal(e.DOT_GFS_PORTFOLIO_MCP_URL, url);
  assert.deepEqual(JSON.parse(e.DOT_GFS_INSTANCES_JSON),
    [{ id:'wiki', label:'游戏 wiki', url:'https://wiki.example.com/mcp', token:'wiki-test-credential' }]);
  // 只带 id/label 更新名称：保留地址与令牌；换地址不带新令牌拒绝
  assert.equal(saveWorkspaceSettings({ gfs:{ instances:[{ id:'wiki', label:'Wiki 站群' }] } }, env).status, 'ready');
  assert.equal(JSON.parse(effectiveWorkspaceEnv(env).DOT_GFS_INSTANCES_JSON)[0].token, 'wiki-test-credential');
  assert.equal(saveWorkspaceSettings({ gfs:{ instances:[{ id:'wiki', label:'Wiki', url:'https://other.example.com/mcp' }] } }, env).status, 'error');
  assert.equal(saveWorkspaceSettings({ gfs:{ instances:[{ id:'main', label:'x', url, token }] } }, env).status, 'error');
});
test('registryChanged only when selected sites or GFS engines actually change', t => {
  const env = envFor(t);
  // 首次保存选中站：清单变了，调用方要马上拉一轮归档
  assert.equal(saveWorkspaceSettings({ ops:{sites:[site]} }, env).registryChanged, true);
  // 原样再存、或只改无关开关：不变，不重复触发同步
  assert.equal(saveWorkspaceSettings({ ops:{sites:[site]} }, env).registryChanged, undefined);
  assert.equal(saveWorkspaceSettings({ ops:{enabled:true} }, env).registryChanged, undefined);
  // 增删选中站、新接一个引擎实例：都算清单变了
  const wiki = { engineId:'eng_wiki__1', siteId:'s_2', domain:'wiki.example.com', label:'Wiki' };
  assert.equal(saveWorkspaceSettings({ ops:{sites:[site, wiki]} }, env).registryChanged, true);
  assert.equal(saveWorkspaceSettings({ gfs:{instances:[{id:'wiki', label:'wiki', url:'https://wiki.example.com/mcp', token}]} }, env).registryChanged, true);
  assert.equal(saveWorkspaceSettings({ gfs:{instances:[{id:'wiki', label:'wiki', url:'https://wiki.example.com/mcp'}]} }, env).registryChanged, undefined);
});
