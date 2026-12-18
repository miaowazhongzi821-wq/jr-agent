import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createWorkspaceAuth,makeVerifier } from '../src/workspace-auth.mjs';

const origin='https://inf.test',user='qa-owner',pass='synthetic-only-pass-for-tests';
async function fixture(){
  let epoch=1000000;const dir=fs.mkdtempSync(path.join(os.tmpdir(),'inf-auth-test-'));
  const owner=path.join(dir,'owner.json');const rotate=async(newPass=pass)=>fs.writeFileSync(owner,JSON.stringify(await makeVerifier(user,newPass)),{mode:0o600});
  await rotate();
  let auth;
  const restart=()=>{auth?.close();auth=createWorkspaceAuth({dir,origin,mode:'form',now:()=>epoch,readJson:async(req,max)=>{
    let b='';for await(const chunk of req){b+=chunk;if(Buffer.byteLength(b)>max)throw Error();}return JSON.parse(b);
  }});};
  restart();
  const srv=http.createServer(async(req,res)=>{if(await auth.handle(req,res,req.url))return;
    res.writeHead(200,{'Cache-Control':'private, max-age=3600'});res.end('workspace fixture');
  });
  await new Promise(resolve=>srv.listen(0,'127.0.0.1',resolve));
  const req=(p,opts={})=>fetch('http://127.0.0.1:'+srv.address().port+p,{redirect:'manual',...opts});
  const post=(path,body={},cookie='',requestOrigin=origin)=>req(path,{method:'POST',headers:{'Content-Type':'application/json','Sec-Fetch-Site':'same-origin',...(requestOrigin?{Origin:requestOrigin}:{}),...(cookie?{Cookie:cookie}:{})},body:JSON.stringify(body)});
  const login=(remember=true,password=pass)=>post('/auth/login',{user,password,remember});
  return {owner,dir,req,post,login,restart,rotate,advance:n=>epoch+=n,close:async()=>{await new Promise(r=>srv.close(r));auth.close();fs.rmSync(dir,{recursive:true,force:true});}};
}
test('form login: public health is a data-free shell and protected surfaces need a session',async t=>{
  const f=await fixture();t.after(()=>f.close());const page=await f.req('/');
  assert.equal(page.status,200);assert.match(await page.text(),/登录无限 Agent/);assert.equal(page.headers.has('WWW-Authenticate'),false);
  for(const p of ['/auth/check','/api/stream','/api/system-update','/assets/x','/app.js','/auth/session']){
    assert.equal((await f.req(p)).status,401,p);
  }
  assert.equal((await f.post('/api/system-update')).status,401);
  assert.equal((await f.post('/auth/login',{user,password:pass,remember:true},'','')).status,403);
  assert.equal((await f.post('/auth/login',{user,password:pass,remember:true},'','https://else.test')).status,403);
});
test('remembered device survives process restarts, not logout, rotation or absolute expiry',async t=>{
  const f=await fixture();t.after(()=>f.close());const first=await f.login();assert.equal(first.status,204);
  const set=first.headers.get('set-cookie');for(const x of ['Secure','HttpOnly','SameSite=Lax','Path=/','Max-Age=2592000'])assert.ok(set.includes(x));
  const c=set.split(';')[0],withCookie=(p,cookie=c)=>f.req(p,{headers:{Cookie:cookie}});
  f.restart();assert.equal((await withCookie('/auth/check')).status,204);
  const page=await withCookie('/');assert.equal(await page.text(),'workspace fixture');assert.match(page.headers.get('Cache-Control'),/no-store/);
  assert.equal((await withCookie('/auth/check',c+'; '+c)).status,401);
  assert.equal((await f.post('/auth/logout',{},c,'https://else.test')).status,403);
  assert.equal((await f.post('/auth/logout',{},c)).status,204);
  assert.equal((await withCookie('/auth/check')).status,401);
  const second=(await f.login(false)).headers.get('set-cookie');assert.doesNotMatch(second,/Max-Age/);
  const c2=second.split(';')[0];f.advance(12*3600000+1);assert.equal((await withCookie('/auth/check',c2)).status,401);
  const c3=(await f.login()).headers.get('set-cookie').split(';')[0];f.advance(30*86400000+1);
  assert.equal((await withCookie('/auth/check',c3)).status,401);
  const c4=(await f.login()).headers.get('set-cookie').split(';')[0];await f.rotate('new-synthetic-only-password');
  assert.equal((await withCookie('/auth/check',c4)).status,401);
  assert.equal((await f.login()).status,401);
});
test('fixed attempt window survives a restart and recovers; config never opens a partially configured form deployment',async t=>{
  const f=await fixture();t.after(()=>f.close());
  for(let i=0;i<8;i++)assert.equal((await f.login(false,'not-correct')).status,401);
  f.restart();assert.equal((await f.login()).status,429);f.advance(600001);assert.equal((await f.login()).status,204);
  fs.unlinkSync(f.owner);assert.throws(()=>createWorkspaceAuth({dir:f.dir,mode:'form',origin}));
  assert.throws(()=>createWorkspaceAuth({dir:f.dir,mode:'FORM',origin}));
  const s=createWorkspaceAuth({dir:f.dir,origin});assert.equal(s.enabled,false);
  let code=null;const res={writeHead:n=>code=n,end(){}};
  assert.equal(await s.handle({method:'GET'},res,'/auth/check'),true);assert.equal(code,404);
});
