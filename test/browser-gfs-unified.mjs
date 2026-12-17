// Local-only Chromium verification; run with PLAYWRIGHT_MODULE and CHROMIUM_BIN where needed.
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';

const {chromium}=await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const assets=fileURLToPath(new URL('../public', import.meta.url));
const requested=[];
const disabled={on:false,why:'测试未连接'};
const parts={orders:disabled,data:disabled,works:disabled,traffic:disabled,ga4:disabled,gsc:{on:true},bing:disabled};
let delayed;
const json=(res,data,status=200)=>{res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(data));};
const server=createServer(async(req,res)=>{
  const url=new URL(req.url,'http://127.0.0.1');
  res.setHeader('X-Frame-Options','DENY');
  res.setHeader('Content-Security-Policy',"frame-ancestors 'none'");
  if(url.pathname==='/api/site/hub') {
    const domain=url.searchParams.get('domain'),engineId=url.searchParams.get('engineId'),siteId=url.searchParams.get('siteId');
    requested.push([domain,engineId,siteId]);
    if(domain==='denied.example') { delayed=res; return; }
    const gfs=engineId ? {engineId,siteId,engineLabel:engineId==='eng_alpha'?'Alpha':'Beta'} : null;
    return json(res,{domain,parts,...(gfs?{gfs,gfsRemoteAmbiguous:domain==='collision.example'}:{})});
  }
  if(url.pathname==='/api/gfs/portfolio/site') {
    const engineId=url.searchParams.get('engineId'),id=url.searchParams.get('id');
    return json(res,{status:'ready',site:{engineId,id},pvuv:{status:'ready',pv:0,uv:null,uvClean:3,sessions:null},
      release:{status:'ready',liveVersion:engineId==='eng_alpha'?null:12,history:[]}});
  }
  if(url.pathname==='/api/privacy') return json(res,{terms:[]});
  if(url.pathname.startsWith('/api/')) return json(res,{});
  try {
    const file=url.pathname==='/'?'index.html':url.pathname.slice(1);
    if (!/^[\w.-]+$/.test(file)) throw Error();
    const suffix=file.split('.').pop();
    res.setHeader('content-type',({html:'text/html',js:'application/javascript',css:'text/css',json:'application/json',svg:'image/svg+xml'})[suffix]||'application/octet-stream');
    res.end(await readFile(join(assets,file)));
  }catch{res.writeHead(404);res.end();}
});
server.listen(0,'127.0.0.1');
await once(server,'listening');
const origin='http://127.0.0.1:'+server.address().port;
const url=(domain,engine,site)=>origin+'/#/site/'+domain+(engine?'?gfsEngine='+engine+'&gfsSite='+site:'');
let browser;
try {
  browser=await chromium.launch({headless:true,args:['--no-sandbox'],...(process.env.CHROMIUM_BIN?{executablePath:process.env.CHROMIUM_BIN}:{})});
  const page=await browser.newPage();
  page.setDefaultTimeout(6000);
  const errors=[]; page.on('pageerror',e=>errors.push(e.message));
  const response=await page.goto(url('ordinary.example'));
  assert.equal(response.headers()['x-frame-options'],'DENY');
  await page.getByRole('link',{name:'打开Google 搜索',exact:true}).waitFor();
  assert.equal(await page.getByRole('link',{name:'打开Google 搜索',exact:true}).getAttribute('href'),'#/gsc/ordinary.example');
  assert.equal(await page.locator('.hub iframe').count(),0);
  assert.equal(await page.locator('[data-hub="gsc"]').count(),1);

  await page.goto(url('selected.example','eng_alpha','s_alpha'));
  const gfs=page.locator('[data-hub="gfs-native"]');
  await gfs.getByText('未读到发布版本').waitFor();
  assert.match(await gfs.innerText(),/浏览\s+0.*访客\s+—/s);
  await page.getByRole('link',{name:'打开Google 搜索',exact:true}).waitFor();

  const phone=await browser.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true});
  await phone.goto(url('collision.example','eng_alpha','s_alpha'));
  const mobile=phone.locator('[data-hub="gfs-native"]');
  await mobile.getByText('未读到发布版本').waitFor();
  assert.equal(await phone.getByRole('link',{name:'打开Google 搜索',exact:true}).count(),0);
  assert.equal(await phone.locator('.hub iframe').count(),0);
  assert.ok(await phone.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
  await phone.goto(url('collision.example','eng_beta','s_beta'));
  await mobile.getByText('v12',{exact:true}).waitFor();
  assert.equal(await mobile.count(),1);

  await page.goto(url('denied.example','eng_alpha','s_alpha'));
  await page.waitForFunction(()=>document.querySelector('.hub-body')?.textContent.includes('正在看'));
  while(!delayed) await new Promise(resolve=>setTimeout(resolve,20));
  await page.goto(url('ordinary.example'));
  await page.getByRole('link',{name:'打开Google 搜索',exact:true}).waitFor();
  json(delayed,{error:'denied'},403); delayed=null;
  assert.deepEqual(errors,[]);

  const privatePage=await browser.newPage();
  const before=requested.length;
  await privatePage.addInitScript(()=>localStorage.setItem('jot.privacy','1'));
  await privatePage.goto(url('selected.example','eng_alpha','s_alpha'));
  await privatePage.getByText('展示模式已开启。关闭后可查看这个 GFS 站点。').waitFor();
  assert.equal(requested.length,before);
  console.log('unified GFS: Chromium DENY, ordinary links, mobile exact tuples, zeros/nulls, auth race and privacy pass');
} finally {
  delayed?.end();
  await browser?.close();
  server.closeAllConnections();
  await new Promise(resolve=>server.close(resolve));
}
