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
import { createMcpToken, revokeMcpToken } from './mcp-tokens.mjs';

test('managed registry: claims are identity-bound; read, verification and owner roles stay separate',
  {skip:process.platform==='win32' ? 'POSIX token store exercised on Linux' : false, timeout:60000}, async t=>{
    const dir=await mkdtemp(join(tmpdir(),'registry-sdk-'));
    const pair={engineId:'eng_fixture', siteId:'s_fixture'};
    const env={JOT_DATA:dir,DOT_OPS_ALLOW_WRITE:'1',DOT_OPS_SITES_JSON:JSON.stringify([{...pair,domain:'example.org',label:'Example'}])};
    const grant=(agentKey,capabilities)=>createMcpToken({agentKey,transport:'bearer',capabilities},env);
    const accounts=[grant('antigravity',['sites.read','ops.record']),grant('landun',['sites.read','ops.record']),grant('huangdou',['sites.read']),grant('dun',['tasks.read'])];
    const listener=createServer();listener.listen(0,'127.0.0.1');await once(listener,'listening');
    const {port}=listener.address();await new Promise(resolve=>listener.close(resolve));
    const child=spawn(process.execPath,['server.mjs'],{cwd:new URL('.',import.meta.url),env:{...env,DOT_MCP_PORT:String(port)},stdio:['ignore','ignore','pipe']});
    const clients=[];
    t.after(async()=>{
      await Promise.all(clients.map(c=>c.close().catch(()=>{})));
      if(child.exitCode===null && child.signalCode===null){const exit=once(child,'exit');child.kill();await exit;}
      await rm(dir,{recursive:true,force:true});
    });
    await new Promise((resolve,reject)=>{
      child.stderr.on('data',chunk=>{if(chunk.toString().includes('pilot ready'))resolve();});
      child.once('exit',()=>reject(Error('SDK fixture failed to start')));
    });
    for(const account of accounts){
      const c=new Client({name:'registry-fixture',version:'1.0'});clients.push(c);
      await c.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`),{requestInit:{headers:{Authorization:`Bearer ${account.token}`}}}));
    }
    const [agy,ld,hd,limited]=clients, read='list_backlink_registry',write='change_backlink_registry';
    const names=async c=>(await c.listTools()).tools.map(x=>x.name).filter(x=>[read,write].includes(x)).sort();
    assert.deepEqual(await names(agy),[write,read]);assert.deepEqual(await names(ld),[write,read]);
    assert.deepEqual(await names(hd),[read]);assert.deepEqual(await names(limited),[]);
    const item={...pair,source:'catalog.org'};
    const call=(c,name,args)=>c.callTool({name,arguments:{...item,...args}});
    const denied=async promise=>{const out=await promise.catch(e=>({isError:e.code===-32602||e.code===-32601}));assert.ok(out.isError||out.structuredContent?.status==='error');};
    await denied(call(ld,write,{action:'reserve'}));await denied(call(agy,write,{action:'hold',note:'manual'}));
    await denied(call(agy,write,{action:'reserve',actor:'landun'}));
    await denied(call(agy,write,{action:'reserve',siteId:'s_elsewhere'}));
    assert.equal((await call(agy,write,{action:'reserve'})).structuredContent.acquired,true);
    assert.notEqual((await call(agy,write,{action:'reserve',source:'www.catalog.org'})).structuredContent?.acquired,true);
    await denied(call(ld,write,{action:'live',note:'not submitted'}));
    assert.equal((await call(agy,write,{action:'submit',note:'received'})).structuredContent.item.status,'submitted');
    assert.equal((await call(ld,write,{action:'live',note:'direct link verified'})).structuredContent.item.status,'live');
    assert.equal((await call(hd,read,{})).structuredContent.total,1);
    revokeMcpToken(accounts[0].record.id,env);
    const revoked=await call(agy,write,{action:'reserve',source:'second.org'}).catch(()=>null);
    assert.notEqual(revoked?.structuredContent?.acquired,true);
    assert.equal((await call(hd,read,{source:'second.org'})).structuredContent.total,0);
  });
