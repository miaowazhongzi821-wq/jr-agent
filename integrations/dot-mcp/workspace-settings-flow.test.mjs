import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from 'node:net';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { effectiveWorkspaceEnv } from './workspace-settings.mjs';
import { getOpsJobs } from './ops-scheduler.mjs';

async function port() {
  const c=createServer(); await new Promise((r,j)=>c.once('error',j).listen(0,'127.0.0.1',r));
  const p=c.address().port; await new Promise(r=>c.close(r)); return p;
}
async function wait(fn) {for(let i=0;i<60;i++){if(await fn().catch(()=>false))return;await new Promise(r=>setTimeout(r,50));} assert.fail('Fixture not ready');}
test('browser config persists, secrets stay out of GET and fresh MCP uses rotations without restart', async () => {
  const data=await mkdtemp(join(tmpdir(),'jr-web-config-')), wp=await port(), mp=await port();
  const origin='http://127.0.0.1:'+wp, settings=origin+'/api/workspace/settings', mcp='http://127.0.0.1:'+mp+'/mcp';
  const env={PATH:process.env.PATH, HOME:data, JOT_DATA:data, JOT_AI:'none',JOT_CONNECT_SYNC:'0',
    JOT_PORT:String(wp),DOT_MCP_PORT:String(mp),JOT_WORKSPACE_MODE:'gfs'};
  const children=[];
  const start=file=>{const p=spawn(process.execPath,[file],{env,stdio:'ignore'});children.push(p);return p;};
  const stop=async p=>{if(p.exitCode===null && p.signalCode===null){const wait=once(p,'close');p.kill();await wait;}};
  const save=(data,headers={})=>fetch(settings,{method:'POST',headers:{'Content-Type':'application/json',...headers},body:JSON.stringify(data)});
  const uiHeaders={Origin:origin,'Sec-Fetch-Site':'same-origin'};
  const mcpStatus=async(token)=>{const res=await fetch(mcp,{method:'POST',headers:{
    'content-type':'application/json','accept':'application/json, text/event-stream',authorization:'Bearer '+token},body:
    JSON.stringify({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name:'test',version:'1'}}})});
    return res.status;
  };
  const t1='fixture_mcp_11111111111111111111111111111', t2='fixture_mcp_22222222222222222222222222222';
  try {
    let web=start('src/server.mjs');
    start('integrations/dot-mcp/server.mjs');
    await wait(async()=> (await fetch(settings)).status===200);
    await wait(async()=> (await mcpStatus(t1))===401);
    assert.equal((await save({mcp:{token:t1}})).status,403);
    assert.equal((await save({mcp:{token:t1}},{Origin:'https://outside.example'})).status,403);
    assert.equal((await save({mcp:{token:t1}},{Origin:origin,'Sec-Fetch-Site':'cross-site'})).status,403);
    const outbound='fixture_read_only_token_987654321';
    const saved=await save({gfs:{url:'https://gate.example.com/hidden-path',token:outbound},mcp:{token:t1},
      ops:{enabled:true,allowWrites:true,keyword:true,searchSync:false,time:'19:30',competitorDay:'Tue',backlinkDay:'Thu',keywordDay:6,
        sites:[{engineId:'eng_a',siteId:'s_a',domain:'audio.example.com',label:'Audio'}]}},uiHeaders);
    assert.equal(saved.status,200);
    for(const raw of [await saved.text(),await(await fetch(settings)).text()]){
      assert.ok(!raw.includes(t1) && !raw.includes(outbound) && !raw.includes('hidden-path'));
      assert.equal(JSON.parse(raw).gfs.host,'gate.example.com');
    }
    assert.equal((await stat(join(data,'workspace-settings.sqlite'))).mode&0o777,0o600);
    assert.equal(await mcpStatus(t1),200);
    const c=new Client({name:'flow-test',version:'1'});
    await c.connect(new StreamableHTTPClientTransport(new URL(mcp),{requestInit:{headers:{Authorization:'Bearer '+t1}}}));
    assert.ok((await c.listTools()).tools.some(t=>t.name==='record_ops_result'));
    assert.equal((await c.callTool({name:'list_ops_work',arguments:{}})).structuredContent.sites[0].siteId,'s_a');
    await c.close();
    const jobs=getOpsJobs({env:effectiveWorkspaceEnv(env),now:new Date('2026-12-22T11:30:00Z')});
    assert.equal(jobs.find(j=>j.kind==='competitor').due,true);
    assert.equal(jobs.find(j=>j.kind==='data').localTime,'19:30');
    assert.equal((await save({gfs:{url:'https://other.example.com/mcp'}},uiHeaders)).status,400);
    assert.equal((await save({mcp:{token:t2},ops:{enabled:false}},uiHeaders)).status,200);
    assert.equal(await mcpStatus(t1),401);assert.equal(await mcpStatus(t2),200);
    await stop(web);web=start('src/server.mjs');await wait(async()=> (await fetch(settings)).status===200);
    const after=await(await fetch(settings)).json();assert.equal(after.mcp.tokenConfigured,true);assert.equal(after.ops.enabled,false);
    assert.equal((await save({mcp:{clearToken:true}},uiHeaders)).status,200);
    assert.equal(await mcpStatus(t2),401);
  } finally {for(const proc of children)await stop(proc);await rm(data,{recursive:true,force:true});}
});
