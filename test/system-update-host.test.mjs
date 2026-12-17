import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { hostUpdate } from '../scripts/jr-update-host.mjs';

import { request, fixture, fetcher, fakeDocker, digest, old, image } from './helpers/system-update-fixture.mjs';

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
test('request mismatch or pulled schema mismatch never stops services',async t=>{
  const f=await fixture(t), mock=fakeDocker({badFormat:true});
  await fs.writeFile(f.req,JSON.stringify({...request,digest:old}));
  assert.equal((await hostUpdate({env:f.env,run:mock.run,fetcher})).message,'release_no_longer_available');
  await fs.unlink(join(f.env.JOT_UPDATE_HOST_STATE,'terminal-receipt.json'));
  await fs.writeFile(f.req,JSON.stringify(request));
  assert.equal((await hostUpdate({env:f.env,run:mock.run,fetcher})).message,'release_labels_mismatch');
  assert.ok(!mock.calls.some(a=>a.includes('stop')));
});
