import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { recordOpsEntry } from './ops-ledger.mjs';
import { registerReadonlySiteTools } from './readonly-site-tools.mjs';

const pair = {engineId:'eng_a',siteId:'s_a',domain:'mysite.com'};
const upstream = 'https://fixture.example.com/mcp';
const marker = 'PRIVATE_FIXTURE_1';
function mock(initial = {}) {
  const calls = [];
  const answers = {
    list_versions:{live_version:7,versions:[{version:8,note:marker},{version:7,created_at:'2026-12-01T00:00:00Z',note:marker}]},
    pvuv_report:{pv:10,uv:0,sessions:3,data_note:marker},
    ...initial,
  };
  const fetch = async (url, init) => {
    assert.equal(url.href,upstream);
    assert.equal(new Headers(init.headers).get('authorization'),'Bearer '+marker);
    const m = JSON.parse(init.body);
    if (m.method==='notifications/initialized') return new Response(null,{status:202});
    let result;
    if (m.method==='initialize') result = {serverInfo:{name:'fixture',version:'1'},capabilities:{tools:{}},protocolVersion:m.params.protocolVersion};
    else {
      assert.equal(m.method,'tools/call');
      const name = m.params.name;
      calls.push([name,m.params.arguments]);
      assert.ok(Object.hasOwn(answers,name));
      const answer = typeof answers[name]==='function' ? answers[name](m.params.arguments) : answers[name];
      result = {content:[{type:'text',text:JSON.stringify(answer)}]};
    }
    return Response.json({jsonrpc:'2.0',id:m.id,result});
  };
  return { fetch,calls,answers };
}
async function setup(t, mockGfs) {
  const root=mkdtempSync(join(tmpdir(),'site-tools-'));
  const token=join(root,'token.fixture');
  writeFileSync(token,marker,{mode:0o600});
  const env={JOT_DATA:root,JR_RO_MCP_ENGINE_ID:pair.engineId,JR_RO_MCP_SITE_ID:pair.siteId,
    JR_RO_MCP_SITE_DOMAIN:pair.domain,DOT_GFS_PORTFOLIO_MCP_URL:upstream,DOT_GFS_PORTFOLIO_TOKEN_FILE:token};
  const ledgerEnv={JOT_DATA:root,DOT_OPS_SITES_JSON:JSON.stringify([{...pair,label:marker}])};
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const s=new McpServer({name:'site-fixture',version:'1.0.0'});
  registerReadonlySiteTools(s,{env,deps:{fetch:mockGfs.fetch}});
  const [ct,st]=InMemoryTransport.createLinkedPair();
  const c=new Client({name:'fixture',version:'1.0.0'});
  await s.connect(st);
  await c.connect(ct);
  t.after(async()=>{ await c.close();await s.close(); });
  return { c,env,ledgerEnv,call:(name,args={})=>c.callTool({name,arguments:args}) };
}
test('exact client-visible tools, validated args, live release only, PVUV missing distinct from zero, metadata-only ops',async t=>{
  const m=mock();
  const {c,call,ledgerEnv}=await setup(t,m);
  const tools=(await c.listTools()).tools;
  assert.deepEqual(tools.map(x=>x.name),['get_site_release','get_site_pvuv','list_site_operations']);
  assert.ok(tools.every(x=>x.annotations?.readOnlyHint===true && x.inputSchema.additionalProperties===false &&
    x._meta?.securitySchemes?.[0].scopes[0]==='jr_agent:read'));
  for (const [name,args] of [
    ['get_site_release',{siteId:'s_b'}],['get_site_pvuv',{period:'180d'}],['get_site_pvuv',{url:upstream}],
    ['list_site_operations',{limit:6}],['list_site_operations',{query:'anything'}],['record_ops_entry',{}],
  ]) assert.equal((await call(name,args)).isError,true);
  assert.equal(m.calls.length,0);
  for (let i=0;i<6;i++) assert.equal(recordOpsEntry({engineId:pair.engineId,siteId:pair.siteId,
    kind:'rank',key:'row-'+i,title:marker,summary:marker},{env:ledgerEnv}).status,'ready');
  const results=await Promise.all([call('get_site_release'),call('get_site_pvuv',{period:'30d'}),call('list_site_operations')]);
  assert.deepEqual(results[0].structuredContent,{status:'ready',liveVersion:7,createdAt:'2026-12-01T00:00:00.000Z',
    published:[{version:8,createdAt:null},{version:7,createdAt:'2026-12-01T00:00:00.000Z'}]});
  assert.deepEqual(results[1].structuredContent,{status:'ready',period:'30d',pv:10,uv:0,uvClean:null,sessions:3,historyQualityNotice:true});
  assert.equal(results[2].structuredContent.entries.length,5);
  assert.ok(results[2].structuredContent.entries.every(x=>x.kind==='rank'&&x.status==='proposed'&&/Z$/.test(x.createdAt)));
  assert.doesNotMatch(JSON.stringify(results),new RegExp(marker+'|mysite.com'));
  assert.deepEqual(m.calls.sort(([a],[b])=>a.localeCompare(b)),[
    ['list_versions',{site:pair.siteId}],['pvuv_report',{site:pair.siteId,report:'overview',params:{period:'30d'}}]]);
});
test('a mismatched identity, widened config or missing ledger fails closed',async t=>{
  const m=mock();
  const {env,call}=await setup(t,m);
  assert.deepEqual((await call('list_site_operations')).structuredContent,{status:'unavailable'});
  assert.equal(m.calls.length,0);
  m.answers.pvuv_report={site:{id:pair.siteId,domain:'wrongsite.com'},uv:10};
  assert.deepEqual((await call('get_site_pvuv')).structuredContent,{status:'unavailable'});
  m.answers.list_versions={site_id:'s_wrong',live_version:7,versions:[{version:7}]};
  assert.deepEqual((await call('get_site_release')).structuredContent,{status:'unavailable'});
  env.JR_RO_MCP_SITE_ID='s_a,s_b';
  assert.deepEqual((await call('get_site_release')).structuredContent,{status:'not_configured'});
});
test('provider domain warning is unavailable and pure published history is not treated as current live',async t=>{
  const m=mock();
  const {call}=await setup(t,m);
  m.answers.pvuv_report={pv:0,uv:0,domain_warning:marker};
  assert.deepEqual((await call('get_site_pvuv')).structuredContent,{status:'unavailable'});
  m.answers.list_versions=[{version:8,actor:marker,changes:marker},{version:7,created_at:'2026-12-01T00:00:00Z',note:marker}];
  assert.deepEqual((await call('get_site_release')).structuredContent,{status:'partial',liveVersion:null,createdAt:null,
    published:[{version:8,createdAt:null},{version:7,createdAt:'2026-12-01T00:00:00.000Z'}]});
  m.answers.list_versions={versions:[{version:7,is_live:true}],domain:'www.'+pair.domain};
  assert.equal((await call('get_site_release')).structuredContent.liveVersion,7);
  assert.ok(m.calls.every(([n])=>n==='list_versions'||n==='pvuv_report'));
});
