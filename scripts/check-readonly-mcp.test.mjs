import test from 'node:test';
import assert from 'node:assert/strict';
import {verifyAnonymousMcpBoundary,verifyOidcDiscovery} from './check-readonly-mcp.mjs';
const resource='https://mcp.example.com/mcp', issuer='https://auth.example.com/oidc';
const meta='https://mcp.example.com/.well-known/oauth-protected-resource/mcp';
const clean={resource,authorization_servers:[issuer],scopes_supported:['jr_agent:read']};
const simulation=(fields=clean,{http=401,auth=`Bearer resource_metadata="${meta}"`,type='application/json'}={})=>{
  let count=0;
  return async (url,init)=>{
    assert.equal(init.redirect,'error');
    assert.equal(init.headers.authorization,undefined);
    if(++count===1){
      assert.equal(url.href,meta);assert.equal(init.method,'GET');
      return new Response(JSON.stringify(fields),{headers:{'content-type':type}});
    }
    assert.equal(url.href,resource);assert.equal(init.method,'POST');assert.equal(JSON.parse(init.body).method,'initialize');
    return new Response(null,{status:http,headers:{'www-authenticate':auth}});
  };
};
test('public discovery / proof does not report authentication or Dot connected',async()=>{
  assert.deepEqual(await verifyAnonymousMcpBoundary(resource,issuer,simulation()),{status:'anonymous_boundary_verified',authenticatedToolDiscovery:false,dotRead:false});
});
test('does not accept misrouted HTML or browser Basic or anonymously open endpoint',async()=>{
  for(const opt of [{type:'text/html'},{auth:'Basic realm="old app"'},{http:200},{auth:'Bearer'}])
    await assert.rejects(verifyAnonymousMcpBoundary(resource,issuer,simulation(clean,opt)));
});
test('fails on different resource, issuer, scope or embedded credentials',async()=>{
  for(const m of [{...clean,resource:resource+'/'},{...clean,authorization_servers:['https://elsewhere.example.com/']},{...clean,scopes_supported:['write']}])
    await assert.rejects(verifyAnonymousMcpBoundary(resource,issuer,simulation(m)));
  await assert.rejects(verifyAnonymousMcpBoundary('https://user:pass@mcp.example.com/mcp',issuer,simulation()));
});

test('OIDC declares S256 and exact same-origin authorization server; no real token claimed',async()=>{
  const doc={issuer,code_challenge_methods_supported:['S256'],response_types_supported:['code'],
    grant_types_supported:['authorization_code','refresh_token'],authorization_endpoint:issuer+'/auth',
    token_endpoint:issuer+'/token',jwks_uri:issuer+'/jwks'};
  const reply=record=>async (url,init)=>{
    assert.equal(url.href,issuer+'/.well-known/openid-configuration');
    assert.equal(init.redirect,'error');assert.equal(init.headers.authorization,undefined);
    return new Response(JSON.stringify(record),{headers:{'content-type':'application/json'}});
  };
  assert.deepEqual(await verifyOidcDiscovery(issuer,reply(doc)),{status:'issuer_metadata_verified',realTokenIssued:false});
  await assert.rejects(verifyOidcDiscovery(issuer,reply({...doc,code_challenge_methods_supported:['plain']})));
  await assert.rejects(verifyOidcDiscovery(issuer,reply({...doc,jwks_uri:'https://elsewhere.example.com/jwks'})));
});
