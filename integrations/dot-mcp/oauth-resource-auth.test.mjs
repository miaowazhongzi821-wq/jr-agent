import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { createOAuthResourceAuth } from './oauth-resource-auth.mjs';

const {publicKey,privateKey}=generateKeyPairSync('rsa',{modulusLength:2048});
const key={...publicKey.export({format:'jwk'}),kid:'good-key',use:'sig',alg:'RS256'};
const env={JR_OAUTH_RESOURCE_URL:'https://mcp.example.com/mcp',JR_OAUTH_ISSUER:'https://issuer.example.com/',
  JR_OAUTH_JWKS_URL:'https://issuer.example.com/.well-known/jwks.json',JR_OAUTH_SUBJECT:'auth0|single',
  JR_OAUTH_CLIENT_ID:'client-id'};
const now=()=>1_800_000_000_000;
const encode=x=>Buffer.from(JSON.stringify(x)).toString('base64url');
const claims={iss:env.JR_OAUTH_ISSUER,aud:env.JR_OAUTH_RESOURCE_URL,sub:env.JR_OAUTH_SUBJECT,
  client_id:env.JR_OAUTH_CLIENT_ID,jti:'test-id',scope:'jr_agent:read',iat:now()/1000-5,exp:now()/1000+300};
const token=(head={},body={})=>{
  const message=encode({typ:'at+jwt',alg:'RS256',kid:key.kid,...head})+'.'+encode({...claims,...body});
  return 'Bearer '+message+'.'+sign('RSA-SHA256',Buffer.from(message),privateKey).toString('base64url');
};
const make=(fetcher=async()=>Response.json({keys:[key]}))=>createOAuthResourceAuth({env,now,fetcher});

test('valid access token discovers exact protected resource and fetches pinned JWKS without sending token',async()=>{
  let calls=0;
  const auth=make(async(url,opts)=>{
    calls++; assert.equal(url,env.JR_OAUTH_JWKS_URL);
    assert.equal(opts.redirect,'error'); assert.deepEqual(opts.headers,{accept:'application/json'}); assert.equal(opts.body,undefined);
    return Response.json({keys:[key]});
  });
  assert.equal(auth.metadataPath,'/.well-known/oauth-protected-resource/mcp');
  assert.deepEqual(auth.metadata(),{resource:env.JR_OAUTH_RESOURCE_URL,authorization_servers:[env.JR_OAUTH_ISSUER],
    scopes_supported:['jr_agent:read'],bearer_methods_supported:['header']});
  assert.match((await auth.authorize()).challenge,/resource_metadata="https:\/\/mcp.example.com\//);
  assert.deepEqual(await auth.authorize(token()),{ok:true,status:200,subject:env.JR_OAUTH_SUBJECT});
  assert.equal((await auth.authorize(token({typ:'application/at+jwt'},{aud:[claims.aud]}))).ok,true);
  assert.equal(calls,1);
});
test('rejects ID token even with matching claims/signature, wrong algorithm/issuer/audience/identity, and bad lifetime',async()=>{
  const auth=make();
  for (const bearer of [
    token({typ:'JWT'}),token({alg:'none'}),token({jku:'https://attacker.example/'}),token({crit:['x']}),
    token({}, {iss:'https://issuer.example.com.evil/'}),token({}, {aud:[claims.aud,'other']}),
    token({}, {sub:'someone'}),token({}, {client_id:'other'}),token({}, {exp:now()/1000}),
    token({}, {exp:claims.iat+901}),token({}, {iat:now()/1000+1}),token({}, {jti:null}),token({}, {cnf:{}}),
    token({kid:'another'}),
  ]) assert.equal((await auth.authorize(bearer)).status,401);
  const [header,payload,sig] = token().split('.');
  assert.equal((await auth.authorize(header+'.'+encode({...claims,jti:'edited'})+'.'+sig)).status,401);
  const denied=await auth.authorize(token({}, {scope:'other'}));
  assert.equal(denied.status,403); assert.match(denied.challenge,/insufficient_scope/);
  assert.equal((await auth.authenticate({rawHeaders:['Authorization',token(),'authorization',token()],headers:{authorization:token()}})).status,401);
});
test('claims are not enough during invalid configuration, unavailable or ambiguous JWKS',async()=>{
  assert.throws(()=>createOAuthResourceAuth({env:{...env,JR_OAUTH_JWKS_URL:'https://other.example.com/.well-known/jwks.json'}}),/Invalid OAuth configuration/);
  for (const fetcher of [
    async()=>{throw Error('private failure');},
    async()=>Response.json({keys:[key,key]}),
    async()=>Response.json({keys:[{...key,n:'a'.repeat(32)}]}),
    async()=>new Response('x'.repeat(40000),{headers:{'content-type':'application/json'}}),
  ]) {
    const denied=await make(fetcher).authorize(token()); assert.equal(denied.status,503);
    assert.doesNotMatch(JSON.stringify(denied),/private failure/);
  }
});


test('self-hosted Logto profile pins same-origin issuer and JWKS without relaxing token claims', async () => {
  const host = 'https://auth.example.com';
  const cfg = {...env, JR_OAUTH_PROVIDER_PROFILE:'logto', JR_OAUTH_ISSUER:host+'/oidc',
    JR_OAUTH_JWKS_URL:host+'/oidc/jwks', JR_OAUTH_SUBJECT:'owner-fixture'};
  const seen=[];
  const auth=createOAuthResourceAuth({env:cfg,now,fetcher:async (url,opts)=>{
    seen.push(url); assert.equal(opts.redirect,'error'); assert.equal(opts.headers.authorization,undefined);
    return new Response(JSON.stringify({keys:[key]}),{status:200,headers:{'content-type':'application/json'}});
  }});
  const issue=(extra={},typ='at+jwt')=>{
    const header=encode({alg:'RS256',kid:'good-key',typ});
    const payload=encode({...claims,iss:cfg.JR_OAUTH_ISSUER,sub:cfg.JR_OAUTH_SUBJECT,...extra});
    const signingInput=header+'.'+payload;
    return 'Bearer '+signingInput+'.'+sign('RSA-SHA256',Buffer.from(signingInput),privateKey).toString('base64url');
  };
  assert.deepEqual(auth.metadata().authorization_servers,[host+'/oidc']);
  assert.equal((await auth.authorize(issue())).subject,'owner-fixture');
  assert.deepEqual(seen,[host+'/oidc/jwks']);
  for (const bad of [issue({aud:[env.JR_OAUTH_RESOURCE_URL,'https://another.example.com/']}),
    issue({sub:'different-owner'}),issue({client_id:'arbitrary-client'}),issue({},'JWT')]) {
    assert.equal((await auth.authorize(bad)).status,401);
  }
  for (const scope of ['other:read', 'jr_agent:read unrelated:write', 'openid jr_agent:read', 'jr_agent:read jr_agent:read']) {
    assert.equal((await auth.authorize(issue({scope}))).status,403);
  }
  for (const bad of [{JR_OAUTH_PROVIDER_PROFILE:'auto'},{JR_OAUTH_JWKS_URL:'https://other.example.com/oidc/jwks'},
    {JR_OAUTH_ISSUER:host+'/oidc/'},{JR_OAUTH_JWKS_URL:host+'/oidc/jwks?other=true'}]) {
    assert.throws(()=>createOAuthResourceAuth({env:{...cfg,...bad}}),/Invalid OAuth configuration/);
  }
});
