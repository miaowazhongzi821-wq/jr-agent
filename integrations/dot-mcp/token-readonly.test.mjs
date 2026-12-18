import {randomBytes,createHash} from 'node:crypto';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { createServer,request } from 'node:http';
import { chmod,link,symlink,mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { recordOpsEntry } from './ops-ledger.mjs';

const resource='https://sea.heimaomi.com/mcp';
const metadataUrl='https://sea.heimaomi.com/.well-known/oauth-protected-resource/mcp';
const proxyHeaders={Host:'sea.heimaomi.com','X-Forwarded-Proto':'https'};
const listen=async server=>{
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  return server.address().port;
};
const privateMarker='FIXTURE_PRIVATE_FIELD';
const one={engineId:'eng_fixture',siteId:'s_fixture'};
const two={engineId:'eng_other',siteId:'s_other'};
const scope=[{...one,domain:'example.com',label:privateMarker}];
async function prepareLedger(t,single=false){
  const JOT_DATA=await mkdtemp(join(tmpdir(),'jr-oauth-integration-'));
  t.after(()=>rm(JOT_DATA,{recursive:true,force:true}));
  const env={JOT_DATA,DOT_OPS_SITES_JSON:JSON.stringify([...scope,{...two,domain:'example.org',label:'Other'}])};
  for (const pair of single ? [one] : [one,two]) {
    assert.equal(recordOpsEntry({...pair,kind:'rank',key:'fixture-check',title:privateMarker,
      summary:privateMarker,result:'done'}, {env}).status,'ready');
  }
  return {JOT_DATA,DOT_OPS_SITES_JSON:JSON.stringify(scope)};
}
// Emulate the pinned trusted reverse proxy exactly; Fetch may normalize Host.
function localHttp(url,init={}){
  return new Promise((resolve,reject)=>{
    const req=request(url,{method:init.method,
      headers:Object.fromEntries(new Headers(init.headers)),signal:init.signal},res=>{
      const parts=[];
      res.on('data',c=>parts.push(c));
      res.on('error',reject);
      res.on('end',()=>{
        const payload=Buffer.concat(parts);
        resolve(new Response(payload.length?payload:null,{status:res.statusCode,headers:res.headers}));
      });
    });
    req.on('error',reject);
    req.end(init.body);
  });
}
function connector(endpoint, token) {
  const client=new Client({name:'oauth-fixture',version:'1.0.0'});
  const transport=new StreamableHTTPClientTransport(new URL(endpoint),{
    requestInit:{headers:{...proxyHeaders,Authorization:'Bearer '+token},redirect:'error'},fetch:localHttp,
  });
  return {client,transport};
}

test('Static Bearer gate, no false OAuth metadata, real MCP SDK initialize/list/read', {timeout:25_000}, async t=>{
  const {createTokenAuth}=await import('./token-readonly.mjs');
  const {createOAuthReadonlyServer}=await import('./oauth-readonly.mjs');
  const {McpServer}=await import('@modelcontextprotocol/sdk/server/mcp.js');
  const {StreamableHTTPServerTransport}=await import('@modelcontextprotocol/sdk/server/streamableHttp.js');
  const env={...await prepareLedger(t),JR_RO_MCP_ENGINE_ID:one.engineId,JR_RO_MCP_SITE_ID:one.siteId,
    JR_RO_MCP_SITE_DOMAIN:'example.com'};
  env.DOT_GFS_PORTFOLIO_MCP_URL='https://fixtures.example.com/mcp';
  env.DOT_GFS_PORTFOLIO_TOKEN_FILE=join(env.JOT_DATA,'gfs-fixture-token');
  await writeFile(env.DOT_GFS_PORTFOLIO_TOKEN_FILE,privateMarker,{mode:0o600});
  const gfsCalls=[];
  const fakeGfs=async (url,init)=>{
    assert.equal(url.href,env.DOT_GFS_PORTFOLIO_MCP_URL);
    assert.equal(new Headers(init.headers).get('authorization'),'Bearer '+privateMarker);
    const msg=JSON.parse(init.body);
    if(msg.method==='notifications/initialized')return new Response(null,{status:202});
    let result;
    if(msg.method==='initialize')result={serverInfo:{name:'synthetic',version:'1'},capabilities:{tools:{}},protocolVersion:msg.params.protocolVersion};
    else {
      assert.equal(msg.method,'tools/call');
      const {name,arguments:args}=msg.params;
      gfsCalls.push([name,args]);
      const answers={
        list_versions:{live_version:7,versions:[{version:7,created_at:'2026-12-01T00:00:00.000Z',note:privateMarker}]},
        pvuv_report:{pv:5,uv:0,uv_clean:null,sessions:3,data_note:privateMarker,rawVisitors:[privateMarker]},
      };
      assert.ok(Object.hasOwn(answers,name));
      result={content:[{type:'text',text:JSON.stringify(answers[name])}]};
    }
    return Response.json({jsonrpc:'2.0',id:msg.id,result});
  };
  const good=randomBytes(32).toString('hex');
  const auth=createTokenAuth(createHash('sha256').update(good).digest());
  let authenticated=0;
  const server=createOAuthReadonlyServer({auth,resource,proxyIp:'127.0.0.1',exposeOAuthMetadata:false,
    async buildToolServer(authorization){
      authenticated++;
      assert.equal(authorization.subject,'fixed-site-reader');
      const mcp=new McpServer({name:'fixture-readonly',version:'1.0.0'});
      const {registerReadonlySiteTools}=await import('./readonly-site-tools.mjs');
      await registerReadonlySiteTools(mcp,{env,...authorization,authMode:'static-bearer',deps:{fetch:fakeGfs}});
      return mcp;
    },
    transportFor:()=>new StreamableHTTPServerTransport({sessionIdGenerator:undefined,enableJsonResponse:true}),
  });
  const endpoint='http://127.0.0.1:'+await listen(server);
  t.after(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();}));
  async function post(token, extra={}){
    return localHttp(endpoint+'/mcp',{method:'POST',headers:{...proxyHeaders,accept:'application/json, text/event-stream',
      'content-type':'application/json',...(token===undefined ? {}:{authorization:'Bearer '+token}),...extra},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method:'initialize',params:{
        protocolVersion:'2025-03-26',clientInfo:{name:'fixture',version:'1.0.0'},capabilities:{}}})});
  }
  const blank=await post(undefined);
  assert.equal(blank.status,401);
  assert.equal(blank.headers.get('www-authenticate'),'Bearer realm="inf-agent"');
  assert.equal(authenticated,0);
  assert.equal((await localHttp(endpoint+new URL(metadataUrl).pathname,{headers:proxyHeaders})).status,404);
  assert.equal((await localHttp(endpoint+'/mcp?access_token='+good,{headers:proxyHeaders})).status,404);
  for(const header of ['Bearer '+randomBytes(32).toString('hex'),'Basic anything','Bearer '+good+'.x','Bearer '+good.toUpperCase()]){
    assert.equal((await post(undefined,{authorization:header})).status,401);
  }
  assert.equal(authenticated,0);
  for (const header of [{Origin:'https://foreign.example.com'}, {Cookie:'fixture=1'},
    {'X-Forwarded-Proto':'http'}, {Host:'foreign.example.com'}]){
    assert.equal((await post(good,header)).status,403);
  }
  const {client,transport}=connector(endpoint+'/mcp',good);
  try {
    await client.connect(transport,{timeout:3000});
    const results=await client.listTools({}, {timeout:3000});
    assert.deepEqual(results.tools.map(x=>x.name).sort(),['get_site_pvuv','get_site_release','list_site_operations']);
    assert.ok(results.tools.every(x=>!x._meta?.securitySchemes));
    assert.ok(results.tools.every(x=>x.annotations?.readOnlyHint===true && x.annotations?.destructiveHint===false));
    const call=(name,args)=>client.callTool({name,arguments:args},undefined,{timeout:3000});
    for(const tool of results.tools){
      const r=await call(tool.name,{});
      assert.equal(r.isError??false,false,JSON.stringify(r));
      assert.equal(r.structuredContent.status,'ready',JSON.stringify(r));
      if(tool.name==='get_site_release') assert.deepEqual(r.structuredContent,{status:'ready',liveVersion:7,createdAt:'2026-12-01T00:00:00.000Z',published:[{version:7,createdAt:'2026-12-01T00:00:00.000Z'}]});
      if(tool.name==='get_site_pvuv') assert.deepEqual(r.structuredContent,{status:'ready',period:'7d',pv:5,uv:0,uvClean:null,sessions:3,historyQualityNotice:true});
      if(tool.name==='list_site_operations') {
        assert.equal(r.structuredContent.entries.length,1);
        assert.equal(r.structuredContent.entries[0].kind,'rank');
        assert.equal(r.structuredContent.entries[0].status,'done');
      }
      assert.doesNotMatch(JSON.stringify(r),new RegExp(privateMarker+'|eng_other|s_other|example[.]org'));
      const cross=await call(tool.name,{engineId:two.engineId,siteId:two.siteId});
      assert.equal(cross.isError,true);
    }
    assert.equal((await call('record_ops_entry',{...two})).isError,true);
    assert.equal((await call('get_site_pvuv',{period:'365d'})).isError,true);
    assert.equal((await call('list_site_operations',{limit:6})).isError,true);
    delete env.DOT_GFS_PORTFOLIO_TOKEN_FILE;
    assert.deepEqual((await call('get_site_pvuv',{})).structuredContent,{status:'not_configured'});
    assert.equal((await call('list_site_operations',{})).structuredContent.status,'ready');
  } finally { await client.close(); }
  assert.ok(authenticated>=1);
  assert.ok(gfsCalls.every(([name])=>name==="list_versions" || name==="pvuv_report"));
  const details=gfsCalls.filter(([kind])=>kind==='list_versions'||kind==='pvuv_report');
  assert.ok(details.length===2 && details.every(([,args])=>args.site===one.siteId));
});

test('private file gate: strict 256-bit hex, owner-only, no symlink/hardlink/group read',async t=>{
  const {loadClientFingerprint,createTokenAuth}=await import('./token-readonly.mjs');
  const base=await mkdtemp(join(tmpdir(),'inf-token-fixture-'));t.after(()=>rm(base,{recursive:true,force:true}));
  const file=join(base,'fixture-token'), tok=randomBytes(32).toString('hex');
  await writeFile(file,tok+'\n',{mode:0o400});
  const fp=await loadClientFingerprint(file);
  assert.equal(createTokenAuth(fp).authorize('Bearer '+tok).ok,true);
  await symlink(file,file+'.sym');await assert.rejects(loadClientFingerprint(file+'.sym'));
  await chmod(file,0o640);await assert.rejects(loadClientFingerprint(file));
  await chmod(file,0o600);await writeFile(file,'x'.repeat(64));await assert.rejects(loadClientFingerprint(file));
  await writeFile(file,tok);await link(file,file+'.hard');await assert.rejects(loadClientFingerprint(file));
});
