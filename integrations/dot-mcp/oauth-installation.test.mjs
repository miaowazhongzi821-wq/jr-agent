import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,rm,writeFile,chmod} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {assertReadonlyInstallation} from './oauth-installation.mjs';
async function fixture(t) {
  const base=await mkdtemp(join(tmpdir(),'inf-install-')); t.after(()=>rm(base,{recursive:true,force:true}));
  const root=join(base,'ledger'), token=join(base,'key');
  await mkdir(root,{mode:0o700});await writeFile(token,'example-opaque-fixture',{mode:0o400});
  const file=join(root,'ops-ledger.sqlite');
  const db=new DatabaseSync(file);db.exec('CREATE TABLE entries(engine_id TEXT NOT NULL,site_id TEXT NOT NULL)');db.close();
  await chmod(file,0o600);
  return {file,root,token,env:{JOT_DATA:root,JR_RO_MCP_ENGINE_ID:'eng_a',JR_RO_MCP_SITE_ID:'s_a',
    JR_RO_MCP_SITE_DOMAIN:'example.com',DOT_GFS_PORTFOLIO_MCP_URL:'https://gateway.example.com/mcp',DOT_GFS_PORTFOLIO_TOKEN_FILE:token}};
}
test('scoped deployment accepts the prepared isolated snapshot without fetching anything',async t=>{
  const {env}=await fixture(t); await assertReadonlyInstallation(env);
});
test('missing/guessable settings, non-HTTPS, world-readable credential and broad volume fail at startup',async t=>{
  const {env,root,token}=await fixture(t);
  for(const change of [{JR_RO_MCP_SITE_ID:''},{DOT_GFS_PORTFOLIO_MCP_URL:'http://gateway.example.com/mcp'},
    {DOT_GFS_PORTFOLIO_MCP_URL:'https://127.0.0.1/mcp'},{DOT_GFS_PORTFOLIO_TOKEN_FILE:join(root,'absent')}])
    await assert.rejects(assertReadonlyInstallation({...env,...change}));
  await chmod(token,0o404);await assert.rejects(assertReadonlyInstallation(env));await chmod(token,0o400);
  await writeFile(join(root,'workspace-settings.sqlite'),'irrelevant synthetic marker');
  await assert.rejects(assertReadonlyInstallation(env));
});
test('rows for the same textual site ID on another engine are not an acceptable mounted snapshot',async t=>{
  const {env,file}=await fixture(t);
  const db=new DatabaseSync(file);db.exec("INSERT INTO entries VALUES('eng_b','s_a')");db.close();
  await assert.rejects(assertReadonlyInstallation(env));
});
