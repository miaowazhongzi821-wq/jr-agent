import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { hostUpdate } from '../scripts/jr-update-host.mjs';

import { request, fixture, fetcher, releaseFetcher, fakeDocker, digest, image } from './helpers/system-update-fixture.mjs';

test('applies only official approved immutable release, preserves compose target and snapshots before start',async t=>{
  const f=await fixture(t), mock=fakeDocker();
  const r=await hostUpdate({env:f.env,run:mock.run,fetcher});
  assert.equal(r.state,'success');
  assert.equal(r.current,request.version);
  const actions=mock.calls.map(a=>a[0]==='compose' ? (a.find(x=>['ps','stop','up'].includes(x))) : a[0]);
  assert.ok(actions.indexOf('stop')<actions.indexOf('cp') && actions.indexOf('cp')<actions.indexOf('up'));
  const up=mock.calls.find(a=>a.includes('up'));
  assert.ok(up.includes('--wait'));
  assert.ok(!up.slice(up.indexOf('up')+1).includes('mcp'));
  assert.equal(JSON.parse(await fs.readFile(f.status,'utf8')).state,'success');
  assert.equal(JSON.parse(await fs.readFile(join(f.env.JOT_UPDATE_HOST_STATE,'current-image.compose.json'),'utf8')).services.ui.image,image+'@'+digest);
});
test('failed candidate health restores known previous image; no destructive commands',async t=>{
  const f=await fixture(t), mock=fakeDocker({failHealth:true});
  const r=await hostUpdate({env:f.env,run:mock.run,fetcher});
  assert.equal(r.state,'rolled_back');
  assert.equal(r.current,'v1.0.0');
  const ups=mock.calls.filter(a=>a.includes('up'));
  assert.equal(ups.length,2);
  assert.match(ups[1][ups[1].lastIndexOf('--file')+1],/previous.compose.json$/);
  assert.ok(!mock.calls.flat().some(a=>['rm','down','prune'].includes(a)));
  assert.ok(!JSON.stringify(r).includes('raw-health-output'));
  await fs.writeFile(f.req,JSON.stringify(request));
  const held = await hostUpdate({env:f.env,run:mock.run,fetcher});
  assert.equal(held.state,r.state);
  assert.equal(held.current,r.current);
  assert.ok(Date.parse(held.updatedAt) >= Date.parse(r.updatedAt));
  assert.equal(mock.calls.filter(a=>a.includes('up')).length,2);
});
for (const replacement of [
  {version:'v1.2.0',digest:'sha256:'+'5'.repeat(64)},
  {version:request.version,digest:'sha256:'+'6'.repeat(64)},
]) test('rejects outdated version/digest, persists the refusal and only runs a new exact request: '+replacement.version,async t=>{
  const f=await fixture(t), mock=fakeDocker({release:replacement});
  const run = () => hostUpdate({env:f.env,run:mock.run,fetcher:releaseFetcher(replacement)});
  const result = await run();
  assert.equal(result.state,'rejected');
  assert.equal(result.message,'release_no_longer_available');
  assert.equal(result.allowUpgrade,true);
  assert.equal(result.current,'v1.0.0');
  assert.equal(result.latest.version,replacement.version);
  assert.equal(result.latest.digest,replacement.digest);
  const rejectedFile=join(f.env.JOT_UPDATE_HOST_STATE,'request-rejection.json');
  const archived=JSON.parse(await fs.readFile(rejectedFile,'utf8'));
  assert.equal(archived.version,request.version);
  assert.equal(archived.digest,request.digest);
  assert.equal((await fs.stat(rejectedFile)).mode & 0o777,0o600);
  await assert.rejects(fs.stat(f.req),{code:'ENOENT'});
  await assert.rejects(fs.stat(join(f.env.JOT_UPDATE_HOST_STATE,'terminal-receipt.json')),{code:'ENOENT'});
  assert.equal((await run()).state,'rejected');
  const offline = await hostUpdate({env:f.env,run:mock.run,fetcher:async()=>new Response('',{status:503})});
  assert.equal(offline.state,'rejected');
  assert.equal(offline.allowUpgrade,false);
  assert.equal((await run()).allowUpgrade,true);
  assert.deepEqual(await fs.readdir(f.env.JOT_UPDATE_HOST_STATE),['request-rejection.json']);
  assert.ok(!mock.calls.some(a=>a[0]==='pull' || a[0]==='cp' || a.includes('stop') || a.includes('up')));
  await fs.writeFile(f.req,JSON.stringify(replacement));
  assert.equal((await run()).state,'success');
  assert.equal(mock.calls.filter(a=>a[0]==='pull').length,1);
  await assert.rejects(fs.stat(rejectedFile),{code:'ENOENT'});
});
test('does not offer an update when the current version is already the official latest',async t=>{
  const f=await fixture(t), mock=fakeDocker();
  const result=await hostUpdate({env:f.env,run:mock.run,fetcher:releaseFetcher({version:'v1.0.0',digest})});
  assert.equal(result.state,'rejected');
  assert.equal(result.allowUpgrade,false);
  assert.ok(!mock.calls.some(a=>a[0]==='pull'));
});
test('pulled schema mismatch never stops services and stays latched',async t=>{
  const f=await fixture(t), mock=fakeDocker({badFormat:true});
  const result=await hostUpdate({env:f.env,run:mock.run,fetcher});
  assert.equal(result.state,'failed');
  assert.equal(result.message,'release_labels_mismatch');
  assert.ok(!mock.calls.some(a=>a.includes('stop')));
  await fs.writeFile(f.req,JSON.stringify(request));
  assert.equal((await hostUpdate({env:f.env,run:mock.run,fetcher})).state,'failed');
  assert.equal(mock.calls.filter(a=>a[0]==='pull').length,1);
});
test('a real Docker failure stays latched and does not consume another request',async t=>{
  const f=await fixture(t), mock=fakeDocker({failPull:true});
  const result=await hostUpdate({env:f.env,run:mock.run,fetcher});
  assert.equal(result.state,'failed');
  assert.equal(result.message,'host_update_failed');
  await fs.writeFile(f.req,JSON.stringify(request));
  assert.equal((await hostUpdate({env:f.env,run:mock.run,fetcher})).state,'failed');
  assert.equal(mock.calls.filter(a=>a[0]==='pull').length,1);
  assert.deepEqual(JSON.parse(await fs.readFile(f.req,'utf8')),request);
});
test('does not automatically clear a historic stale release terminal failure',async t=>{
  const f=await fixture(t), mock=fakeDocker();
  const dir=f.env.JOT_UPDATE_HOST_STATE, path=join(dir,'terminal-receipt.json');
  const legacy={state:'failed',current:'v1.0.0',latest:request,allowUpgrade:false,message:'release_no_longer_available'};
  await fs.mkdir(dir,{mode:0o700});
  await fs.writeFile(path,JSON.stringify(legacy),{mode:0o600});
  const result=await hostUpdate({env:f.env,run:mock.run,fetcher:async()=>assert.fail('legacy latch must not discover a new release')});
  assert.equal(result.state,'failed');
  assert.equal(result.allowUpgrade,false);
  assert.deepEqual(JSON.parse(await fs.readFile(path,'utf8')),legacy);
  assert.deepEqual(JSON.parse(await fs.readFile(f.req,'utf8')),request);
  assert.deepEqual(mock.calls,[]);
});
