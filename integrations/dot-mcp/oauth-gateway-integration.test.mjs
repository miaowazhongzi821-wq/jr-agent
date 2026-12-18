import {generateKeyPairSync,sign,randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { createServer,request } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { recordOpsEntry } from './ops-ledger.mjs';

const issuer='https://issuer.example.com/';
const resource='https://gateway.example.com/mcp';
const metadataUrl='https://gateway.example.com/.well-known/oauth-protected-resource/mcp';
const jwksUrl=issuer+'.well-known/jwks.json';
const clientId='fixture-authorized-client';
const subject='fixture-user';
const grantedScope='jr_agent:read';
function keys(){
  const rsa = generateKeyPairSync('rsa',{modulusLength:2048});
  const wrong = generateKeyPairSync('rsa',{modulusLength:2048});
  const name='fixture-key';
  const jwk={...rsa.publicKey.export({format:'jwk'}),alg:'RS256',use:'sig',kid:name};
  return {jwk,jwt(claims={},typ='at+jwt',invalidSignature=false){
    const iat=Math.floor(Date.now()/1000)-3;
    const header=Buffer.from(JSON.stringify({kid:name,typ,alg:'RS256'})).toString('base64url');
    const payload=Buffer.from(JSON.stringify({iss:issuer,aud:resource,sub:subject,client_id:clientId,iat,
      exp:iat+120,jti:randomUUID(),scope:grantedScope,...claims})).toString('base64url');
    return header+'.'+payload+'.'+sign('RSA-SHA256',Buffer.from(header+'.'+payload),
      (invalidSignature?wrong:rsa).privateKey).toString('base64url');
  }};
}
const proxyHeaders={Host:'gateway.example.com','X-Forwarded-Proto':'https'};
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

test('OAuth gateway RFC9728, strict auth policy and real MCP SDK tool dispatch', {timeout:25_000}, async t=>{
  const {createOAuthResourceAuth}=await import('./oauth-resource-auth.mjs');
  const {createOAuthReadonlyServer}=await import('./oauth-readonly.mjs');
  const {McpServer}=await import('@modelcontextprotocol/sdk/server/mcp.js');
  const {StreamableHTTPServerTransport}=await import('@modelcontextprotocol/sdk/server/streamableHttp.js');
  const env={...await prepareLedger(t),JR_RO_MCP_ENGINE_ID:one.engineId,JR_RO_MCP_SITE_ID:one.siteId,
    JR_RO_MCP_SITE_DOMAIN:'example.com',JR_OAUTH_ISSUER:issuer,JR_OAUTH_RESOURCE_URL:resource,
    JR_OAUTH_JWKS_URL:jwksUrl,JR_OAUTH_SUBJECT:subject,JR_OAUTH_CLIENT_ID:clientId};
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
  const fixture=keys();
  let reads=0;
  const fetchImpl=async (url, init)=>{
    assert.equal(String(url),jwksUrl);
    assert.equal(init.redirect,'error');
    assert.equal(new Headers(init.headers).has('authorization'),false);
    reads++;
    return Response.json({keys:[fixture.jwk]});
  };
  const auth=createOAuthResourceAuth({env,fetcher:fetchImpl});
  let authenticated=0;
  const server=createOAuthReadonlyServer({auth,resource,proxyIp:'127.0.0.1',
    async buildToolServer(authorization){
      authenticated++;
      assert.equal(authorization.subject,subject);
      const mcp=new McpServer({name:'fixture-readonly',version:'1.0.0'});
      const {registerReadonlySiteTools}=await import('./readonly-site-tools.mjs');
      await registerReadonlySiteTools(mcp,{env,...authorization,deps:{fetch:fakeGfs}});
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
  assert.match(blank.headers.get('www-authenticate'),/^Bearer resource_metadata="/);
  assert.ok(blank.headers.get('www-authenticate').includes(metadataUrl));
  assert.equal(authenticated,0);
  const meta=await localHttp(endpoint+new URL(metadataUrl).pathname,{headers:proxyHeaders});
  assert.equal(meta.status,200);
  const doc=await meta.json();
  assert.equal(doc.resource,resource);
  assert.deepEqual(doc.authorization_servers,[issuer]);
  assert.deepEqual(doc.scopes_supported,[grantedScope]);
  assert.deepEqual(doc.bearer_methods_supported,['header']);
  assert.equal(reads,0);
  const exp=Math.floor(Date.now()/1000)-360;
  const cases=[
    ['opaque_invalid',401], [fixture.jwt({},'at+jwt',true),401],
    [fixture.jwt({iat:exp-120,exp}),401],
    [fixture.jwt({aud:'https://other.example.com/mcp'}),401],
    [fixture.jwt({aud:[resource,'https://other.example.com/mcp']}),401],
    [fixture.jwt({sub:'outside-fixture-user'}),401],
    [fixture.jwt({client_id:'outside-fixture-client'}),401],
    [fixture.jwt({iss:'https://other.example.com/'}),401],
    [fixture.jwt({},'JWT'),401],
    [fixture.jwt({scope:'jr_agent:readwrite'}),403],
  ];
  for(const [token,code] of cases){
    const res=await post(token);
    assert.equal(res.status,code,await res.clone().text());
    assert.ok(!(await res.text()).includes(token));
    assert.ok(res.headers.get('www-authenticate').includes(code===403?'insufficient_scope':'invalid_token'));
    assert.equal(authenticated,0);
  }
  assert.equal((await localHttp(endpoint+'/.well-known/oauth-protected-resource',{headers:proxyHeaders})).status,404);
  const good=fixture.jwt();
  for (const header of [{Origin:'https://foreign.example.com'}, {Cookie:'fixture=1'},
    {'X-Forwarded-Proto':'http'}, {Host:'foreign.example.com'}]){
    assert.equal((await post(good,header)).status,403);
  }
  const {client,transport}=connector(endpoint+'/mcp',good);
  try {
    await client.connect(transport,{timeout:3000});
    const results=await client.listTools({}, {timeout:3000});
    assert.deepEqual(results.tools.map(x=>x.name).sort(),['get_site_pvuv','get_site_release','list_site_operations']);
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
  assert.ok(reads>=1 && authenticated>=1);
  assert.ok(gfsCalls.every(([name])=>name==="list_versions" || name==="pvuv_report"));
  const details=gfsCalls.filter(([kind])=>kind==='list_versions'||kind==='pvuv_report');
  assert.ok(details.length===2 && details.every(([,args])=>args.site===one.siteId));
});

test('production entry fails closed without OAuth install config', {timeout:5000}, async ()=>{
  const env={...process.env};
  for(const name of Object.keys(env)) if(/^JR_OAUTH_|^JR_RO_MCP_|^JR_MCP_OAUTH_PORT$|^JOT_DATA$/.test(name)) delete env[name];
  const child=spawn(process.execPath,[fileURLToPath(new URL('./oauth-readonly.mjs',import.meta.url))],
    {env,stdio:['ignore','ignore','pipe']});
  let error='';
  child.stderr.on('data',chunk=>{error+=chunk;});
  try {
    const [code]=await once(child,'close',{signal:AbortSignal.timeout(3000)});
    assert.notEqual(code,0);
    assert.match(error,/configuration or dependencies unavailable/);
    assert.doesNotMatch(error,/PRIVATE/);
  } finally { if(child.exitCode===null) child.kill(); }
});

test('production entry starts a private route with valid fixture env and challenges without calling IdP', {timeout:8000}, async t=>{
  const {JOT_DATA}=await prepareLedger(t,true);
  const secretDir=await mkdtemp(join(tmpdir(),'jr-readonly-fixture-'));
  t.after(()=>rm(secretDir,{recursive:true,force:true}));
  const secret=join(secretDir,'site-token');
  await writeFile(secret,'example-synthetic-token',{mode:0o400});
  const env={JOT_DATA,DOT_GFS_PORTFOLIO_TOKEN_FILE:secret,DOT_GFS_PORTFOLIO_MCP_URL:'https://fixtures.example.com/mcp',JR_OAUTH_ISSUER:issuer,JR_OAUTH_RESOURCE_URL:resource,JR_OAUTH_JWKS_URL:jwksUrl,
    JR_OAUTH_SUBJECT:subject,JR_OAUTH_CLIENT_ID:clientId,JR_OAUTH_PROXY_IP:'127.0.0.1',
    JR_RO_MCP_ENGINE_ID:one.engineId,JR_RO_MCP_SITE_ID:one.siteId,JR_RO_MCP_SITE_DOMAIN:'example.com'};
  // Force the actual CLI's listen socket to a newly allocated loopback port.
  // No IdP or external process is contacted: both probe requests omit a bearer.
  const preload='import{Server}from"node:http";const listen=Server.prototype.listen;Server.prototype.listen=function(_p,_h,cb){return listen.call(this,0,"127.0.0.1",()=>{process.stdout.write(String(this.address().port));cb?.();});}';
  const child=spawn(process.execPath,['--import','data:text/javascript,'+encodeURIComponent(preload),
    fileURLToPath(new URL('./oauth-readonly.mjs',import.meta.url))],{env,stdio:['ignore','pipe','pipe']});
  let stderr='';
  child.stderr.on('data',chunk=>{stderr+=chunk;});
  try {
    let socketPort;
    for(let i=0;i<50 && !socketPort && child.exitCode===null;i++){
      await delay(60);
      socketPort=child.stdout.read()?.toString();
    }
    assert.match(socketPort??'',/^\d+$/,stderr);
    const socket='http://127.0.0.1:'+socketPort;
    const probe=await localHttp(socket+'/mcp',{method:'POST',headers:proxyHeaders});
    assert.equal(probe.status,401);
    assert.ok(probe.headers.get('www-authenticate')?.includes(metadataUrl));
    assert.equal((await localHttp(socket+new URL(metadataUrl).pathname,{headers:proxyHeaders})).status,200);
  } finally {
    if(child.exitCode===null){const exit=once(child,'exit');child.kill();await exit;}
  }
});
