import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request } from 'node:http';
import { createOAuthReadonlyServer } from './oauth-readonly.mjs';

const host='readonly.example.com';
const resource='https://'+host+'/mcp';
const metadataPath='/.well-known/oauth-protected-resource/mcp';
const challenge=`Bearer resource_metadata="https://${host}${metadataPath}"`;
test('OAuth ingress fencing, metadata, authorization before dispatch and body limits', async () => {
  let tools=0;
  const auth={
    authorize:async h=>h==='Bearer authorized' ? {ok:true,status:200,subject:'owner'} : {ok:false,status:401,challenge},
    metadata:()=>({resource, authorization_servers:['https://identity.example.com/'], scopes_supported:['jr_agent:read']}),
  };
  const server=createOAuthReadonlyServer({auth,resource,proxyIp:'127.0.0.1',
    buildToolServer:({subject})=>{
      assert.equal(subject,'owner'); tools++;
      return {async connect(){}, async close(){}};
    },
    transportFor:()=>({async handleRequest(_req,res,msg){res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify(msg));}}),
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const port=server.address().port;
  const raw=(path,{method='POST',headers={},body='',extraRaw}={})=>new Promise((resolve,reject)=>{
    const req=request({hostname:'127.0.0.1',port,path,method,headers:extraRaw || {host,'x-forwarded-proto':'https','content-type':'application/json',...headers}},res=>{
      const parts=[];
      res.on('data',part=>parts.push(part)); res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,body:Buffer.concat(parts).toString('utf8')}));
    });
    req.on('error',reject);req.end(body);
  });
  const bearer={authorization:'Bearer authorized'};
  try {
    let res=await raw(metadataPath,{method:'GET'});
    assert.equal(res.status,200);
    assert.equal(res.headers['cache-control'],'no-store');
    assert.deepEqual(JSON.parse(res.body).scopes_supported,['jr_agent:read']);
    assert.equal((await raw(metadataPath)).status,405);
    assert.equal((await raw('/')).status,404);
    assert.equal((await raw('/mcp?access_token=a')).status,404);
    assert.equal((await raw('/mcp',{headers:{host:'other.example.com'}})).status,403);
    assert.equal((await raw('/mcp',{headers:{'x-forwarded-proto':'http'}})).status,403);
    assert.equal((await raw('/mcp',{headers:{cookie:'private=value'}})).status,403);
    assert.equal((await raw('/mcp',{headers:{origin:'https://site.example'}})).status,403);
    assert.equal((await raw('/mcp',{extraRaw:['Host',host,'X-Forwarded-Proto','https','Authorization','Bearer a','Authorization','Bearer b']})).status,403);
    res=await raw('/mcp',{body:'not JSON'});
    assert.equal(res.status,401);
    assert.equal(res.headers['www-authenticate'],challenge);
    assert.equal((await raw('/mcp',{method:'DELETE',headers:bearer})).status,405);
    assert.equal((await raw('/mcp',{headers:{...bearer,'content-type':'text/plain'}})).status,415);
    assert.equal((await raw('/mcp',{headers:{...bearer,'content-encoding':'gzip'}})).status,415);
    assert.equal((await raw('/mcp',{headers:bearer,body:'x'.repeat(16*1024+1)})).status,413);
    assert.equal((await raw('/mcp',{headers:bearer,body:'[]'})).status,400);
    assert.equal(tools,0);
    res=await raw('/mcp',{headers:bearer,body:'{"jsonrpc":"2.0","method":"tools/list","id":1}'});
    assert.equal(res.status,200);
    assert.equal(JSON.parse(res.body).method,'tools/list');
    assert.equal(tools,1);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve=>server.close(resolve));
  }
});
