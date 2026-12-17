import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { readSystemUpdate, queueSystemUpdate } from '../src/system-update.mjs';

const digest = 'sha256:'+'a'.repeat(64);
const target = {version:'v2.0.0',digest};
const latest = {...target,url:'https://github.com/miaowazhongzi821-wq/jr-agent/releases/tag/v2.0.0',summary:'更新说明'};
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(),'jot-update-web-'));
  t.after(() => rm(dir,{recursive:true,force:true}));
  const env = {JOT_SYSTEM_UPDATE_DIR:dir};
  await mkdir(join(dir,'status'));
  await mkdir(join(dir,'requests'));
  const status = fields => writeFile(join(dir,'status','status.json'),JSON.stringify({
    state:'ready',current:'v1.0.0',latest,updatedAt:new Date().toISOString(),allowUpgrade:true,...fields,
  }));
  await status();
  return {dir,env,status};
}
test('refresh status and omit private paths, arbitrary messages and unsafe links', async t => {
  assert.equal((await readSystemUpdate({})).enabled,false);
  const {env,status} = await fixture(t);
  assert.deepEqual(await readSystemUpdate(env),{enabled:true,current:'v1.0.0',latest,state:'ready',canUpgrade:true});
  await status({message:'/secret/path',latest:{...latest,url:latest.url+'?token=secret',summary:'<script>'}});
  const r = await readSystemUpdate(env);
  assert.equal(r.latest.url,null);
  assert.equal(r.latest.summary,'');
  assert.equal(r.message,undefined);
});
test('reject stale, invalid, symlink and oversized status', async t => {
  const {dir,env,status} = await fixture(t);
  await status({updatedAt:new Date(Date.now()-3_600_000).toISOString()});
  assert.equal((await readSystemUpdate(env)).state,'stale');
  await assert.rejects(queueSystemUpdate(target,env),{status:409});
  const file = join(dir,'status','status.json');
  await writeFile(file,'x'.repeat(20_000));
  assert.equal((await readSystemUpdate(env)).state,'unavailable');
  await rm(file);
  await symlink('/dev/null',file);
  assert.equal((await readSystemUpdate(env)).state,'unavailable');
  await assert.rejects(queueSystemUpdate(target,env),{status:503});
});
test('match published target exactly, gate under host policy and queue once', async t => {
  const {dir,env,status} = await fixture(t);
  await assert.rejects(queueSystemUpdate({...target,command:'no'},env),{status:400});
  await assert.rejects(queueSystemUpdate({...target,version:'v9.0.0'},env),{status:409});
  await status({current:{version:'v1',digest}});
  await assert.rejects(queueSystemUpdate(target,env),{status:409});
  await status({allowUpgrade:false});
  await assert.rejects(queueSystemUpdate(target,env),{status:409});
  await status();
  const outputs = await Promise.allSettled(Array.from({length:12},()=>queueSystemUpdate(target,env)));
  assert.equal(outputs.filter(x=>x.status==='fulfilled').length,1);
  assert(outputs.filter(x=>x.status==='rejected').every(x=>x.reason.status===409));
  assert.deepEqual(JSON.parse(await readFile(join(dir,'requests','request.json'),'utf8')),target);
  assert.deepEqual((await readdir(join(dir,'requests'))).sort(),['request.json']);
  const pending = await readSystemUpdate(env);
  assert.equal(pending.state,'queued');
  assert.equal(pending.canUpgrade,false);
});
test('does not overwrite a symlink request', async t => {
  const {dir,env} = await fixture(t);
  await symlink('/dev/null',join(dir,'requests','request.json'));
  await assert.rejects(queueSystemUpdate(target,env),{status:409});
});
test('a failed or rolled-back state takes precedence over a leftover request', async t => {
  const {dir,env,status} = await fixture(t);
  await queueSystemUpdate(target,env);
  for (const value of ['failed','rolled_back']) {
    await status({state:value,allowUpgrade:true});
    const state = await readSystemUpdate(env);
    assert.equal(state.state,value);
    assert.equal(state.canUpgrade,false);
    await assert.rejects(queueSystemUpdate(target,env),{status:409});
    assert.deepEqual(JSON.parse(await readFile(join(dir,'requests','request.json'),'utf8')),target);
  }
});
