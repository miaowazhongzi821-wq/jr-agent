import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createMcpAgent, createMcpToken, revokeMcpToken } from './mcp-tokens.mjs';
import { batchHash, fact, fingerprint, scopeHash } from '../../src/daily-facts.mjs';
import { readDailyDigest, runDigestTick } from '../../src/daily-digest.mjs';

test('managed Bearer through real SDK: facts and final text are disjoint grants', {skip:process.platform==='win32'}, async t=>{
  const dir=await mkdtemp(join(tmpdir(),'daily-sdk-'));
  const domain='sample.org', day='2025-02-03', now=new Date('2025-02-04T01:00:00Z');
  const env={JOT_DATA:dir, DOT_OPS_SITES_JSON:JSON.stringify([{engineId:'eng_fixture',siteId:'s_1',domain,label:'Example'}])};
  const agentKey=createMcpAgent({label:'Digest fixture'},env,+now-1000000).key;
  const grant=cap=>createMcpToken({agentKey,transport:'bearer',capabilities:[cap]},env,+now-1000000);
  const reader=grant('daily.read'), writer=grant('daily.write'), sites=grant('sites.read');
  const legacy=createMcpToken({name:'Legacy test',permission:'write'},env,+now-1000000);
  const sock=createServer();
  sock.listen(0,'127.0.0.1'); await once(sock,'listening');
  const {port}=sock.address();
  await new Promise(resolve=>sock.close(resolve));
  // Only this disposable child has a deterministic test clock; use the real
  // token store, auth middleware, SDK schemas, handlers and private volume.
  const script=`import {mock} from 'node:test';
    mock.timers.enable({apis:['Date'],now:${+now-600000}});
    process.once('message',()=>{ mock.timers.setTime(${+now}); process.send('09:00'); });
    await import('./server.mjs');`;
  const child=spawn(process.execPath,['--input-type=module','-e',script],{cwd:new URL('.',import.meta.url),
    env:{...env,DOT_MCP_PORT:String(port)},stdio:['ignore','ignore','pipe','ipc']});
  const clients=[];
  t.after(async()=>{
    for(const c of clients) await c.close().catch(()=>{});
    if(child.exitCode===null && child.signalCode===null) {const exit=once(child,'exit');child.kill();await exit;}
    await rm(dir,{recursive:true,force:true});
  });
  await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(Error('SDK loopback startup timed out')),60000);
    child.stderr.on('data',chunk=>{if(chunk.toString().includes('pilot ready')) {clearTimeout(timer);resolve();}});
    child.once('exit',()=>{clearTimeout(timer);reject(Error('SDK loopback exited'));});
  });
  const endpoint=new URL(`http://127.0.0.1:${port}/mcp`);
  async function connect({token}) {
    const c=new Client({name:'daily-fixture',version:'1.0'});
    clients.push(c);
    await c.connect(new StreamableHTTPClientTransport(endpoint,{requestInit:{headers:{Authorization:`Bearer ${token}`}}}));
    return c;
  }
  const read='read_daily_digest', write='record_daily_facts';
  const names=async c=>(await c.listTools()).tools.map(v=>v.name).filter(n=>[read,write].includes(n));
  const call=(c,name,args={})=>c.callTool({name,arguments:args});
  const denied=async action=>{
    const out=await action.catch(e=>({isError:e.code===-32602 || e.code===-32601}));
    assert.equal(out.isError,true); assert.equal(out.structuredContent,undefined);
  };
  const snapshot={day,scope:scopeHash([domain],[]),coverage:'partial',facts:[fact(day,'release',domain,'v4','search+filters',fingerprint('verified'))]};
  const input={...snapshot,batch:batchHash(snapshot),index:0,total:1};
  const r=await connect(reader), w=await connect(writer);
  assert.deepEqual(await names(r),[read]); assert.deepEqual(await names(w),[write]);
  await denied(call(w,read)); await denied(call(r,write,input));
  for(const account of [sites,legacy]) {
    const limited=await connect(account);
    assert.deepEqual(await names(limited),[]); await denied(call(limited,read));
  }
  const save=await call(w,write,input);
  assert.deepEqual(save.structuredContent,{status:'ready',received:1,complete:true});
  assert.deepEqual((await call(r,read)).structuredContent,{status:'not_ready'});
  runDigestTick({now,env});
  const ack=once(child,'message'); child.send('advance'); await ack;
  const digest=(await call(r,read)).structuredContent;
  assert.deepEqual(digest,readDailyDigest({now,env}));
  assert.deepEqual(Object.keys(digest).sort(),['day','text']);
  assert.match(digest.text,/sample\.org[^。]*搜索[^。]*筛选/);
  await denied(call(w,read)); await denied(call(w,write,input));
  revokeMcpToken(reader.record.id,env);
  const revoked=await fetch(endpoint,{method:'POST',headers:{Authorization:`Bearer ${reader.token}`,'Content-Type':'application/json'},body:'{}'});
  assert.equal(revoked.status,401);
});
