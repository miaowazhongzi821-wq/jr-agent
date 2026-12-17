import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { readFile, writeFile } from 'node:fs/promises';
import { hostUpdate } from '../scripts/jr-update-host.mjs';
import { request, fixture, fetcher, releaseFetcher, fakeDocker } from './helpers/system-update-fixture.mjs';

async function launch(t, f) {
  const listener = createServer().listen(0,'127.0.0.1');
  await once(listener,'listening');
  const {port} = listener.address();
  await new Promise(r => listener.close(r));
  const origin = 'http://127.0.0.1:'+port;
  const child = spawn(process.execPath,['src/server.mjs'], {env:{
    PATH:process.env.PATH,HOME:f.root,JOT_DATA:join(f.root,'web'),JOT_PORT:String(port),
    JOT_WORKSPACE_MODE:'gfs',JOT_AI:'none',JOT_CONNECT_SYNC:'0',JOT_SYSTEM_UPDATE_DIR:f.queue,
  },stdio:'ignore'});
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) { const exited=once(child,'exit'); child.kill(); await exited; } });
  const endpoint=origin+'/api/system-update';
  for (let i=0;i<100;i++) {
    if (await fetch(endpoint).then(r=>r.ok).catch(()=>false)) return {endpoint,origin};
    await new Promise(r=>setTimeout(r,40));
  }
  throw new Error('test app did not start');
}
for (const failHealth of [false,true]) test('web to host and back: '+(failHealth?'failed health rolls back':'verified version is applied'),async t=>{
  const f=await fixture(t,{pending:false}), mock=fakeDocker({failHealth});
  await writeFile(join(f.root,'before.txt'),'configuration retained');
  const {endpoint,origin}=await launch(t,f);
  assert.equal((await hostUpdate({env:f.env,run:mock.run,fetcher:async()=>new Response('',{status:404})})).state,'idle');
  assert.equal((await (await fetch(endpoint)).json()).canUpgrade,false);
  assert.equal((await hostUpdate({env:f.env,run:mock.run,fetcher})).allowUpgrade,true);
  const response=await fetch(endpoint);
  assert.equal(response.headers.get('cache-control'),'no-store');
  assert.equal((await response.json()).latest.version,request.version);
  const json={'content-type':'application/json'};
  const post=(headers,body=request)=>fetch(endpoint,{method:'POST',headers:{...json,...headers},body:JSON.stringify(body)});
  assert.equal((await post({'sec-fetch-site':'same-origin'})).status,403);
  assert.equal((await post({Origin:origin})).status,403);
  assert.equal((await post({Origin:origin,'sec-fetch-site':'same-site'})).status,403);
  assert.equal((await post({Origin:'https://foreign.example','sec-fetch-site':'cross-site'})).status,403);
  const same={Origin:origin,'sec-fetch-site':'same-origin'};
  assert.equal((await post(same,{...request,command:'not allowed'})).status,400);
  assert.equal((await post(same,{...request,version:'v1.2.0'})).status,409);
  assert.equal((await post(same)).status,202);
  assert.equal((await post(same)).status,409);
  const result=await hostUpdate({env:f.env,run:mock.run,fetcher});
  const expected=failHealth?'rolled_back':'success';
  assert.equal(result.state,expected);
  // A later health poll must not erase the result or make a retry automatic.
  await hostUpdate({env:f.env,run:mock.run,fetcher});
  const end=await (await fetch(endpoint)).json();
  assert.equal(end.state,expected);
  assert.equal(end.current,failHealth?'v1.0.0':request.version);
  assert.equal(end.canUpgrade,false);
  assert.equal(await readFile(join(f.root,'before.txt'),'utf8'),'configuration retained');
  assert.ok(mock.calls.some(args=>args[0]==='cp'&&args.at(-1).endsWith('/data')));
});
test('a queued old approval is rejected before pulling, and HTTP requires a fresh exact approval',async t=>{
  const f=await fixture(t,{pending:false}), replacement={version:'v1.2.0',digest:'sha256:'+'7'.repeat(64)};
  const mock=fakeDocker({release:replacement});
  const {endpoint,origin}=await launch(t,f);
  const get=async()=> (await fetch(endpoint)).json();
  const post=body=>fetch(endpoint,{method:'POST',headers:{'content-type':'application/json',Origin:origin,'sec-fetch-site':'same-origin'},body:JSON.stringify(body)});
  const run = fetcher=>hostUpdate({env:f.env,run:mock.run,fetcher});
  await run(fetcher);
  assert.equal((await post(request)).status,202);
  assert.equal((await get()).state,'queued');
  const next=releaseFetcher(replacement);
  await run(next);
  await run(next); // polling browsers may miss the first rejection
  const rejected=await get();
  assert.equal(rejected.state,'rejected');
  assert.equal(rejected.canUpgrade,true);
  assert.match(rejected.message,/原请求未执行/);
  assert.equal(rejected.current,'v1.0.0');
  assert.equal(rejected.latest.version,replacement.version);
  assert.equal(rejected.latest.digest,replacement.digest);
  assert.equal((await post(request)).status,409);
  assert.equal((await post({...request,version:replacement.version})).status,409);
  assert.ok(!mock.calls.some(a=>a[0]==='pull'));
  assert.equal((await post(replacement)).status,202);
  const queued=await get();
  assert.equal(queued.state,'queued');
  assert.equal(queued.message,undefined);
  assert.equal(queued.canUpgrade,false);
  assert.equal((await run(next)).state,'success');
  assert.equal((await get()).current,replacement.version);
});
