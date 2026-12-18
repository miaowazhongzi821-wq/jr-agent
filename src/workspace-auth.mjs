// Single-owner form auth. Only opaque cookies leave the server. Does not authenticate the MCP sidecar.
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, createHash, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';
const derive=promisify(scrypt);
const digest=s=>createHash('sha256').update(s).digest('hex');
const COOKIE='__Host-inf_session';
const cookieFlags='; Path=/; Secure; HttpOnly; SameSite=Lax';
const safeMethod=m=>m==='GET'||m==='HEAD'||m==='OPTIONS';
const KDF={N:65536,r:8,p:1,maxmem:100*1024*1024};
export async function makeVerifier(user,password){
  if(typeof user!=='string'||!user||Buffer.byteLength(user)>128||/[\u0000-\u001f]/.test(user)||
     typeof password!=='string'||password.length<14||Buffer.byteLength(password)>1024) throw Error('用户名或口令不合要求；口令至少 14 个字符。');
  const salt=randomBytes(16);
  const hash=await derive(password,salt,32,KDF);
  return {v:1,user,salt:salt.toString('hex'),hash:hash.toString('hex')};
}
export function protectedDir(dir){
  fs.mkdirSync(dir,{mode:0o700,recursive:true});
  const st=fs.lstatSync(dir);
  if(!st.isDirectory()||st.isSymbolicLink()||(st.mode&0o077)) throw Error('登录数据目录须为私有目录（0700）。');
}
function readVerifier(file){
  const st=fs.lstatSync(file);
  if(!st.isFile()||st.size>4096||(st.mode&0o077)) throw Error('账户校验文件不可用。');
  const v=JSON.parse(fs.readFileSync(file,'utf8'));
  if(v?.v!==1||!v.user||typeof v.user!=='string'||Buffer.byteLength(v.user)>128||
    !/^[0-9a-f]{32}$/.test(v.salt)||!/^[0-9a-f]{64}$/.test(v.hash)) throw Error('账户校验文件不可用。');
  return {...v,epoch:digest(JSON.stringify([v.v,v.user,v.salt,v.hash]))};
}
function reply(res,code,body,headers={}){
  res.writeHead(code,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff',
    'Referrer-Policy':'no-referrer','X-Frame-Options':'DENY',...headers});res.end(body);
}
const loginShell=`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>登录 · 无限 Agent</title><style>
:root{color-scheme:light;font:16px/1.5 system-ui,sans-serif;color:#172d31;background:#f0f4f0}*{box-sizing:border-box}body{margin:0;min-height:100svh;display:grid;place-items:center;padding:20px}main{width:min(100%,400px);background:#fff;border:1px solid #dae3dc;border-radius:20px;padding:clamp(22px,5vw,40px);box-shadow:0 18px 55px #0e352014}
small{color:#476359}h1{font-size:1.65rem;margin:12px 0 4px}p{color:#465c55;margin:0 0 20px}label:not(.choice){display:block;font-weight:600;margin-top:14px}input:not([type=checkbox]),button{display:block;width:100%;min-height:44px;border:1px solid #a4b6ab;border-radius:9px;padding:9px 12px;font:inherit}input:focus-visible,button:focus-visible{outline:3px solid #31805f;outline-offset:2px}.choice{display:flex;align-items:center;gap:8px;font-size:.92rem;margin:18px 0}.choice input{width:18px;height:18px}button{background:#185a43;color:#fff;font-weight:650;border-color:#185a43;cursor:pointer}button:disabled{opacity:.65}#message{margin:8px 0;color:#842e29;min-height:1.4em;font-size:.9rem}</style>
<main><small>∞ &nbsp; INF-AGENT</small><h1>登录无限 Agent</h1><p>登录后继续管理你的站点。</p><form id="login" method="post" action="/auth/login">
<label for="user">用户名</label><input id="user" name="username" required maxlength="128" autocomplete="username" autocapitalize="none" spellcheck="false">
<label for="password">密码</label><input id="password" name="password" type="password" required autocomplete="current-password" maxlength="1024">
<label class="choice"><input name="remember" type="checkbox">在此设备保持登录 30 天</label><button>登录工作台</button><div id="message" role="status" aria-live="polite"></div><noscript>请启用 JavaScript 后登录。</noscript></form></main><script src="/auth/login.js" defer></script></html>`;
const loginJs=`'use strict';const f=document.querySelector('#login'),msg=document.querySelector('#message'),submit=f.querySelector('button');f.addEventListener('submit',async e=>{e.preventDefault();if(submit.disabled)return;submit.disabled=true;msg.textContent='正在登录…';try{const r=await fetch('/auth/login',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json'},body:JSON.stringify({user:f.elements.username.value,password:f.elements.password.value,remember:f.elements.remember.checked})});if(r.status===204){f.elements.password.value='';if(location.pathname==='/auth/login')location.replace('/'+(location.hash.startsWith('#/')?location.hash:''));else location.reload();return;}msg.textContent=r.status===429?'尝试次数过多，请稍后再试。':r.status===401?'用户名或密码不正确。':'登录服务暂不可用，请稍后再试。';}catch{msg.textContent='无法连接工作台，请重试。';}finally{submit.disabled=false;}});`;
const shellHeaders={'Content-Type':'text/html; charset=utf-8','Content-Security-Policy':"default-src 'none'; style-src 'unsafe-inline'; script-src 'self'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'"};
function readToken(req){
  const list=(req.headers.cookie||'').split(';').map(x=>x.trim()).filter(x=>x.startsWith(COOKIE+'='));
  if(list.length!==1)return null;
  const v=list[0].slice(COOKIE.length+1);
  return /^[a-zA-Z0-9_-]{43}$/.test(v)?digest(v):null;
}
export function createWorkspaceAuth({dir,origin,mode,now=Date.now,readJson}){
  const file=path.join(dir,'owner.json');
  if(mode!==undefined&&mode!==''&&mode!=='form')throw Error('未知的工作台认证模式。');
  // A pre-provisioned verifier keeps the app locked even if the optional Compose flag is omitted.
  let available=false;try{fs.lstatSync(file);available=true;}catch(e){if(e.code!=='ENOENT')throw e;}
  if(mode!=='form'&&!available)return {enabled:false,valid:()=>true,handle:async(req,res,p)=>{
    if(p==='/auth/session'){reply(res,200,'{"enabled":false}');return true;}
    if(p.startsWith('/auth/')){reply(res,404,'{}');return true;}return false;}};
  protectedDir(dir);
  if(!origin||new URL(origin).origin!==origin||new URL(origin).protocol!=='https:')throw Error('网页登录需要配置唯一 HTTPS 公开域名。');
  readVerifier(file); // Never start an unprotected or unconfigured form deployment.
  const dbFile=path.join(dir,'sessions.sqlite');
  // Older local-only installations without SQLite keep their existing behavior.
  const {DatabaseSync}=createRequire(import.meta.url)('node:sqlite');
  const db=new DatabaseSync(dbFile);fs.chmodSync(dbFile,0o600);
  db.exec('CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY,epoch TEXT NOT NULL,until INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS attempts(at INTEGER NOT NULL);');
  const lookup=db.prepare('SELECT until,epoch FROM sessions WHERE id=?');
  const valid=req=>{const id=readToken(req);if(!id)return false;const row=lookup.get(id);return !!row&&row.until>now()&&row.epoch===readVerifier(file).epoch;};
  let working=false;
  const forbidden=(res)=>reply(res,403,'{"error":"same_origin_required"}');
  const deny=(res)=>reply(res,401,'{"error":"sign_in_required"}');
  return {enabled:true,valid,close:()=>db.close(),handle:async(req,res,p)=>{
    try {
      if(!safeMethod(req.method)&&(req.headers.origin!==origin||!['same-origin',undefined].includes(req.headers['sec-fetch-site']))){forbidden(res);return true;}
      if(p==='/auth/login.js'&&req.method==='GET'){reply(res,200,loginJs,{'Content-Type':'application/javascript; charset=utf-8'});return true;}
      if(p==='/auth/login'&&req.method==='POST'){
        if(!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type']||'')){reply(res,415,'{}');return true;}
        const input=await readJson(req,8192);
        if(typeof input?.user!=='string'||!input.user||Buffer.byteLength(input.user)>128||typeof input.password!=='string'||
          !input.password||Buffer.byteLength(input.password)>1024||typeof input.remember!=='boolean'){reply(res,400,'{}');return true;}
        // Single owner and a trusted reverse proxy: do not trust X-Forwarded-For. Single-flight also bounds scrypt memory.
        const t=now();db.prepare('DELETE FROM attempts WHERE at<=?').run(t-600_000);
        if(working||db.prepare('SELECT count(*) n FROM attempts').get().n>=8){reply(res,429,'{}',{'Retry-After':'600'});return true;}
        working=true;try{
          db.prepare('INSERT INTO attempts VALUES (?)').run(t);
          const v=readVerifier(file),got=await derive(input.password,Buffer.from(v.salt,'hex'),32,KDF);
          if(!timingSafeEqual(got,Buffer.from(v.hash,'hex'))||input.user!==v.user||readVerifier(file).epoch!==v.epoch){deny(res);return true;}
          const lifetime=input.remember?30*86400:12*3600,token=randomBytes(32).toString('base64url');
          db.exec('DELETE FROM attempts');
          db.prepare('DELETE FROM sessions WHERE until<=? OR epoch<>?').run(t,v.epoch);
          const old=readToken(req);if(old)db.prepare('DELETE FROM sessions WHERE id=?').run(old);
          db.prepare('DELETE FROM sessions WHERE id IN (SELECT id FROM sessions ORDER BY until DESC LIMIT -1 OFFSET 31)').run();
          db.prepare('INSERT INTO sessions VALUES (?,?,?)').run(digest(token),v.epoch,t+lifetime*1000);
          reply(res,204,'',{'Set-Cookie':COOKIE+'='+token+cookieFlags+(input.remember?'; Max-Age='+lifetime:'')});return true;
        }finally{working=false;}
      }
      const ok=valid(req);
      if(p==='/auth/check'){reply(res,req.method!=='GET'?405:ok?204:401,'');return true;}
      if(p==='/auth/login'&&req.method==='GET'){if(ok){reply(res,303,'',{Location:'/'});}else reply(res,200,loginShell,shellHeaders);return true;}
      if(p==='/auth/logout'&&req.method==='POST'){
        const id=readToken(req);if(id)db.prepare('DELETE FROM sessions WHERE id=?').run(id);
        reply(res,204,'',{'Set-Cookie':COOKIE+'='+cookieFlags+'; Max-Age=0','Clear-Site-Data':'"cache"'});return true;
      }
      if(!ok){
        if(req.method==='GET'&&(p==='/'||p==='/index.html'))reply(res,200,loginShell,shellHeaders);
        else if(req.method==='GET'&&p.endsWith('.html')&&(req.headers.accept||'').includes('text/html'))reply(res,303,'',{Location:'/auth/login'});
        else deny(res);
        return true;
      }
      if(p==='/auth/session'){reply(res,200,'{"enabled":true}');return true;}
      if(p.startsWith('/auth/')){reply(res,404,'{}');return true;}
      // Do not allow personalized protected resources to be reused by shared intermediary caches.
      res.setHeader('Vary','Cookie');
      // Some legacy handlers explicitly cache assets/icons. Never cache an authenticated response in form mode.
      const original=res.writeHead;
      res.writeHead=function(status,...args) {
        const given=args.at(-1);if(given&&typeof given==='object'&&!Array.isArray(given)){
          const headers={...given};for(const key of Object.keys(headers))if(key.toLowerCase()==='cache-control')delete headers[key];
          headers['Cache-Control']='private, no-store';args[args.length-1]=headers;
        }else this.setHeader('Cache-Control','private, no-store');
        return original.call(this,status,...args);
      };return false;
    }catch{if(!res.headersSent)reply(res,503,'{"error":"auth_unavailable"}');else res.end();return true;}
  }};
}
