import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {createServer} from 'node:net';
import {once} from 'node:events';
const {chromium} = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const repo = fileURLToPath(new URL('..', import.meta.url));
import {spawn} from 'node:child_process';
import {mkdtemp,rm} from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';
const fixtureListener=createServer();
fixtureListener.listen(0,'127.0.0.1');
await once(fixtureListener,'listening');
const port=fixtureListener.address().port;
await new Promise(resolve=>fixtureListener.close(resolve));
const jot=await mkdtemp('/tmp/jr-inf-brand-data-'),host='http://127.0.0.1:'+port;
const kid=spawn(process.execPath,['src/server.mjs'],{cwd:repo,env:{...process.env,JOT_DATA:jot,JOT_PORT:String(port),JOT_WORKSPACE_MODE:'gfs',JOT_AI:'none',JOT_CONNECT_SYNC:'0'},stdio:'ignore'});
let browser;
try {
 for(let i=0;i<50;i++){try{if((await fetch(host)).ok)break}catch{} await delay(100)}
 browser=await chromium.launch({headless:true,args:['--no-sandbox'],...(process.env.CHROMIUM_BIN ? {executablePath:process.env.CHROMIUM_BIN}: {})});
 const checks = [
   {width:1440,height:850,rail:false,mobile:false},
   {width:1440,height:850,rail:true,mobile:false},
   {width:390,height:850,rail:false,mobile:true},
 ];
 for (const size of checks) {
   const page=await browser.newPage({
     viewport:{width:size.width,height:size.height}, isMobile:size.mobile, hasTouch:size.mobile
   });
   await page.goto(host+'/#/settings');
   const brand=page.getByRole('link',{name:'inf-agent 首页',exact:true});
   await brand.waitFor();
   if (size.rail) await page.getByRole('button',{name:'收起侧栏',exact:true}).click();
   const emblem=brand.locator('img');
   await emblem.evaluate(img=>img.decode());
   assert.equal(await emblem.getAttribute('alt'),'');
   assert.equal(await brand.locator('.sn-l').isVisible(),!size.rail&&!size.mobile);
   assert.equal(await emblem.evaluate(img=>new URL(img.currentSrc).pathname),'/icons/inf-mark.svg');
   const box=await emblem.boundingBox();
   assert.equal(box.width,24); assert.equal(box.height,24);
   const side=await page.locator('#sideNav').boundingBox();
   assert.ok(box.x>=side.x&&box.x+box.width<=side.x+side.width);
   assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
   const favicon=await page.locator('link[rel="icon"][type="image/svg+xml"]').getAttribute('href');
   assert.equal(favicon,await emblem.getAttribute('src'));
   const svg=await fetch(host+'/'+favicon).then(r=>{assert.match(r.headers.get('content-type'),/^image\/svg\+xml/);return r.text()});
   assert.match(svg,/<path d="M16 16C/); assert.doesNotMatch(svg,/M12 6v20/);
   const manifest=await page.locator('link[rel="manifest"]').getAttribute('href');
   const installed=await fetch(host+'/'+manifest).then(r=>r.json());
   const touchIcon=await page.locator('link[rel="apple-touch-icon"]').getAttribute('href');
   for (const path of [...installed.icons.map(icon=>icon.src),touchIcon]) {
     const response=await fetch(host+'/'+path);
     assert.equal(response.headers.get('content-type'),'image/png');
     assert.ok((await response.arrayBuffer()).byteLength>100);
   }
   await brand.click();
   await page.waitForURL('**/#/');
   await page.close();
   console.log(size.width+'px '+(size.rail?'collapsed':size.mobile?'mobile':'expanded')+': shared logo, access and home navigation passed');
 }
} finally {await browser?.close();kid.kill();await delay(100);await rm(jot,{recursive:true,force:true});}
