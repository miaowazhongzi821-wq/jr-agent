import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from 'node:net';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { recordVerifiedOpsRelease } from './ops-release.mjs';
import { runOpsTick } from './ops-scheduler.mjs';

async function freePort() {
  const s = createServer(); await new Promise((r,j) => s.once('error',j).listen(0,'127.0.0.1',r));
  const {port} = s.address(); await new Promise(r => s.close(r)); return port;
}
async function waitFor(check) {
  for (let i=0;i<70;i++) {
    if (await check().catch(()=>false)) return;
    await new Promise(r=>setTimeout(r,50));
  }
  assert.fail('Expected isolated service to start');
}

test('blank-volume MCP plus opt-in scheduled work: scopes, write-back, reload and browser table', async () => {
  const dir = await mkdtemp(join(tmpdir(),'jr-ops-flow-'));
  const mp = await freePort(), wp = await freePort();
  const token = 'test_only_operating_workflow_0123456789';
  const site = {engineId:'eng_fixture',siteId:'s_audio',domain:'audio.example.com',label:'Fixture Audio'};
  const env={PATH:process.env.PATH,HOME:dir,JOT_DATA:dir,JOT_AI:'none',JOT_CONNECT_SYNC:'0',
    DOT_MCP_TOKEN:token,DOT_MCP_PORT:String(mp),JOT_PORT:String(wp),DOT_OPS_SITES_JSON:JSON.stringify([site]),
    JOT_WORKSPACE_MODE:'gfs',JOT_OPS_SCHEDULE:'1'};
  const endpoint=new URL('http://127.0.0.1:'+mp+'/mcp'), ui='http://127.0.0.1:'+wp;
  const children=new Set();
  function start(file, extra = {}) { const p=spawn(process.execPath,[file],{env:{...env,...extra},stdio:'ignore'});children.add(p);return p; }
  async function stop(p) { if (p.exitCode===null && p.signalCode===null) {const exited=once(p,'close');p.kill();await exited;} children.delete(p); }
  async function connect() {
    await waitFor(async()=> (await fetch(endpoint,{method:'POST'})).status===401);
    const c=new Client({name:'ops-fixture',version:'1'});
    await c.connect(new StreamableHTTPClientTransport(endpoint,{requestInit:{headers:{Authorization:'Bearer '+token}}}));
    return c;
  }
  const payload=(c,name,o={})=>c.callTool({name,arguments:o}).then(x=>x.structuredContent);
  try {
    let m = start('integrations/dot-mcp/server.mjs');
    let c = await connect();
    assert.deepEqual((await c.listTools()).tools.map(t=>t.name).sort(),
        ['list_alerts','list_gfs_portfolio','list_opportunities','list_ops_work','read_gfs_portfolio_site','read_site_series','read_site_snapshot']);
    assert.deepEqual((await payload(c,'list_ops_work')).entries,[]);
    await c.close();await stop(m);
    m=start('integrations/dot-mcp/server.mjs',{DOT_OPS_ALLOW_WRITE:'1'});
    c=await connect();
    const now=new Date('2026-12-17T10:10:00Z');
    const readSite=async () => ({status:'ready',site:{id:site.siteId,engineId:site.engineId,domain:site.domain},
      pvuv:{status:'ready',period:'7d',pv:0,uv:0,uvClean:0,sessions:0}});
    assert.equal((await runOpsTick({now,env,readSite})).recorded,3);
    const pending=(await payload(c,'list_ops_work')).entries.find(x=>x.kind==='rank');
    assert.equal(pending.result,'proposed');
    const result={engineId:site.engineId,siteId:site.siteId,kind:pending.kind,key:pending.key,title:pending.title,
      summary:'模拟排名证据；不代表真实 GSC。',urls:['https://audio.example.com/mp3-to-midi'],result:'done'};
    assert.equal((await payload(c,'record_ops_result',result)).updated,true);
    assert.equal((await payload(c,'record_ops_result',result)).duplicate,true);
    assert.equal((await payload(c,'record_ops_result',{...result,siteId:'s_unlisted'})).status,'error');
    assert.equal((await payload(c,'record_ops_release',{engineId:site.engineId,siteId:site.siteId,releaseVersion:12,title:'示例改动',summary:'本次未取得真实 GFS 数据。',urls:result.urls})).reason,'live_version_not_verified');
    await c.close(); await stop(m);
    const release={engineId:site.engineId,siteId:site.siteId,releaseVersion:12,title:'模拟发版简介',summary:'已核对上线版本与页面。',urls:result.urls};
    const readRelease = async()=>({status:'ready',site:{id:site.siteId,engineId:site.engineId,domain:site.domain,status:'live',domainReady:true},release:{status:'ready',liveVersion:12}});
    assert.equal((await recordVerifiedOpsRelease(release,{env,readSite:readRelease})).duplicate,false);
    assert.equal((await recordVerifiedOpsRelease(release,{env,readSite:async()=>{throw Error('not called')}})).duplicate,true);
    assert.equal((await recordVerifiedOpsRelease({...release,summary:'冲突内容'},{env,readSite:readRelease})).reason,'ops_entry_conflict');
    start('src/server.mjs');
    await waitFor(async()=> (await fetch(ui)).ok);
    const legacy = await fetch(ui+'/ops-dashboard.html', {redirect:'manual'});
    assert.equal(legacy.headers.get('location'), '/#/todos?section=ops');
    assert.match(await (await fetch(ui+'/ops-dashboard.html?embedded=1')).text(), /站点进展/);
    const r=await fetch(ui+'/api/ops/dashboard');
    assert.equal(r.headers.get('cache-control'),'no-store');
    const read=await r.json();
    assert.equal(read.entries.filter(x=>x.key===pending.key).length,1);
    assert.equal(read.entries.find(x=>x.key===pending.key).result,'done');
    assert.equal(read.entries.filter(x=>x.kind==='release').length,1);
    assert.equal(read.entries.find(x=>x.kind==='release').summary,'已核对上线版本与页面。');
    assert.equal((await fetch(ui+'/api/ops/dashboard',{method:'POST',headers:{'content-type':'application/json'},body:'{}'})).status,405);
    assert.equal((await fetch(ui+'/api/ops/dashboard',{headers:{Origin:'https://outside.example'}})).status,403);
    assert.equal((await runOpsTick({now,env,readSite})).recorded,0);
  } finally { for(const p of children) await stop(p); await rm(dir,{recursive:true,force:true}); }
});
