// Local-only Chromium verification; run with PLAYWRIGHT_MODULE and CHROMIUM_BIN where needed.
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';

const {chromium}=await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const assets=fileURLToPath(new URL('../public', import.meta.url));
const dayAgo=n=>new Date(Date.now()-n*864e5).toISOString().slice(0,10);
const checkedAt=new Date(Date.now()-36e5).toISOString();
const requested=[], detailRequests=[];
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
    const search = domain==='ordinary.example' ? {} : {
      gsc:{stage:'authorization_failed',latest_data_date:dayAgo(2),checked_at:checkedAt},
      bing:{stage:'archive_only',latest_data_date:dayAgo(20)},
    };
    const ops=gfs ? {registered:true,latestCollection:{result:'blocked',at:new Date(Date.now()-864e5).toISOString()}} : {};
    return json(res,{domain,parts,search,ops,...(gfs?{gfs,gfsRemoteAmbiguous:domain==='collision.example'}:{})});
  }
  if(url.pathname==='/api/gfs/portfolio/site') {
    const engineId=url.searchParams.get('engineId'),id=url.searchParams.get('id');
    const period=url.searchParams.get('period');
    detailRequests.push([engineId,id,period]);
    const pvuv=period==='30d' ? {status:'ready',pv:null,uv:null,uvClean:null,sessions:null} :
      {status:'ready',pv:0,uv:null,uvClean:3,sessions:null};
    return json(res,{status:'ready',site:{engineId,id},pvuv,
      release:{status:'ready',liveVersion:engineId==='eng_alpha'?null:12,history:[]}});
  }
  if(url.pathname==='/api/workspace/settings') return json(res,{
    gfs:{endpointConfigured:true,tokenConfigured:true},
    ops:{sites:[{engineId:'eng_alpha',siteId:'s_alpha',label:'站点甲'},{engineId:'eng_beta',siteId:'s_beta',label:'未验证站'},{engineId:'eng_gamma',siteId:'s_gamma',label:'站点丙'}]}
  });
  if(url.pathname==='/api/gfs/portfolio') return json(res,{status:'partial',
    engines:[{id:'eng_alpha',name:'Alpha'},{id:'eng_gamma',name:'Gamma'}],sites:[
      {engineId:'eng_alpha',id:'s_alpha',domain:'selected.example'},
      {engineId:'eng_gamma',id:'s_gamma',domain:'collision.example'},
      {engineId:'eng_delta',id:'s_delta',domain:'unselected.example'},
    ]});
  if(url.pathname==='/api/settings') return json(res,{modules:{sources:{
    gfsPVUV:{on:true,selected:3},plausible:{on:false},ga4:{on:false},gsc:{on:false},bing:{on:true}
  }}});
  if(url.pathname==='/api/traffic') return json(res,{days:Number(url.searchParams.get('days')),sites:[]});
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
  await page.getByRole('region',{name:'优先事项'}).getByText(/没有足够证据/).waitFor();

  await page.goto(url('selected.example','eng_alpha','s_alpha'));
  const gfs=page.locator('[data-hub="gfs-native"]');
  await gfs.getByText('未读到发布版本').waitFor();
  assert.match(await gfs.innerText(),/浏览\s+0.*访客\s+—/s);
  await page.getByRole('link',{name:'打开Google 搜索',exact:true}).waitFor();
  const priorities=page.getByRole('region',{name:'优先事项'});
  await priorities.getByText(/最近检查 \d{2}\/\d{2} \d{2}:\d{2}（本地时间）/).waitFor();
  await priorities.getByText(new RegExp('归档截至 '+dayAgo(20))).waitFor();
  assert.equal(await priorities.locator('li').count(),3);
  assert.equal(await priorities.getByRole('link',{name:'检查连接'}).getAttribute('href'),'#/connect?to=gsc');
  assert.equal(await priorities.getByRole('link',{name:'打开此站归档'}).getAttribute('href'),'#/bing/selected.example');
  assert.equal(await priorities.getByRole('link',{name:'打开此站运营记录'}).getAttribute('href'),'#/todos?section=ops&engineId=eng_alpha&siteId=s_alpha');
  assert.equal(await priorities.getByText('检查 GFS 访客统计').count(),0,'genuine zero is not missing');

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
  const phonePriority = phone.getByRole('region',{name:'优先事项'});
  assert.equal(await phonePriority.getByText(/Google|Bing/).count(),0,'no cross-engine search evidence');
  assert.equal(await phonePriority.getByRole('link',{name:'打开此站运营记录'}).getAttribute('href'),'#/todos?section=ops&engineId=eng_beta&siteId=s_beta');
  await phone.getByRole('combobox',{name:'GFS 统计时间范围'}).selectOption('30d');
  await phonePriority.getByText(/没有返回可用指标，不计为 0/).waitFor();
  assert.deepEqual(detailRequests.at(-1),['eng_beta','s_beta','30d']);
  assert.ok(await phone.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));

  await page.goto(url('denied.example','eng_alpha','s_alpha'));
  await page.waitForFunction(()=>document.querySelector('.hub-body')?.textContent.includes('正在看'));
  while(!delayed) await new Promise(resolve=>setTimeout(resolve,20));
  await page.goto(url('ordinary.example'));
  await page.getByRole('link',{name:'打开Google 搜索',exact:true}).waitFor();
  json(delayed,{error:'denied'},403); delayed=null;
  assert.deepEqual(errors,[]);

  const dataBefore=requested.length;
  await page.locator('a[data-tab=traffic]').click();
  const gfsTab = page.getByRole('button',{name:'GFS PVUV',exact:true});
  await gfsTab.waitFor();
  assert.equal(await gfsTab.getAttribute('aria-pressed'),'true','GFS default is selected without browser preference');
  const sideGfs = page.locator('#tabs a[data-src=gfs]');
  await sideGfs.waitFor();
  assert.equal(await sideGfs.getAttribute('aria-current'),'page');
  await sideGfs.click();
  const rows=page.locator('[data-tv-gfs]');
  await rows.getByText('站点甲',{exact:true}).first().waitFor();
  await page.waitForFunction(()=>document.querySelectorAll('[data-tv-gfs] a').length>=2 &&
    [...document.querySelectorAll('[data-tv-gfs] a')].filter(a=>a.textContent.includes('查看访客与版本')).length===2);
  assert.equal(await rows.getByText('未验证站').count(),0);
  await rows.getByText('1 个已选站点暂不可读。').waitFor();
  const sources=page.getByRole('region',{name:'其他流量来源'});
  await sources.getByText('GSC 搜索',{exact:true}).waitFor();
  await sources.getByText('未检测到独立配置',{exact:true}).waitFor();
  await sources.getByText('Bing 搜索',{exact:true}).waitFor();
  await sources.getByText(/已配置 · (最近同步|打开时实时读取)/).first().waitFor();
  assert.equal(requested.length,dataBefore,'GFS source inventory alone must not fetch every site detail');
  await rows.getByRole('link',{name:'查看访客与版本'}).first().click();
  await gfs.getByText('未读到发布版本').waitFor();

  const prior=await browser.newPage();
  await prior.addInitScript(()=>localStorage.setItem('jot.tvSrc2','plausible'));
  await prior.goto(origin+'/#/traffic');
  // 记住的 Plausible 没配置：不露面、退回 GFS，不打开只会报错的页
  await prior.getByRole('button',{name:'GFS PVUV',exact:true}).waitFor();
  assert.equal(await prior.getByRole('button',{name:'Plausible 访客',exact:true}).count(),0);
  assert.equal(await prior.getByRole('button',{name:'GFS PVUV',exact:true}).getAttribute('aria-pressed'),'true');
  await prior.locator('[data-tv-gfs]').getByText('站点甲',{exact:true}).first().waitFor();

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
