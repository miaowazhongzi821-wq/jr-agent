// Local-only acceptance: real browser + app shell, synthetic GFS (no production).
import assert from 'node:assert/strict';
import {createServer} from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
const {chromium}=await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const listener=createServer(); listener.listen(0,'127.0.0.1');await once(listener,'listening');
const port=listener.address().port;await new Promise(done=>listener.close(done));
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'inf-project-browser-'));
const origin='http://127.0.0.1:'+port;
const child=spawn(process.execPath,['src/server.mjs'],{env:{...process.env,JOT_DATA:dir,JOT_PORT:String(port),JOT_WORKSPACE_MODE:'gfs',JOT_CONNECT_SYNC:'0',JOT_AI:'none'},stdio:'ignore'});
const project=(name,extra={})=>({name,stage:'',quiet:null,acts:{},traffic_sites:[],latest:{week:{n:0}},status:{kind:'idle'},...extra});
const remote=Array.from({length:19},(_,i)=>({id:'s_'+i,engineId:i===4?'eng_b':'eng_a',name:i===0?'IRMAA':i===3?'同域甲':i===4?'同域乙':'站点 '+i,
  domain:i===3||i===4?'same.example':i===1?'merged.example':'site'+i+'.example',status:'live',domainReady:true,liveVersion:i===4?8:12}));
const paused={id:'s_paused',engineId:'eng_a',name:'明确暂停的站',domain:'paused.example',status:'paused',domainReady:false,liveVersion:null};
const references=(r)=>({engineId:r.engineId,siteId:r.id,domain:r.domain});
const selected=[...remote,paused].map(r=>({...references(r),label:r.name}));
const local=[
  ...remote.filter((_,i)=>i!==1).map(r=>project('重复缓存 '+r.name,{gfs_projection_only:true,gfs_refs:[references(r)]})),
  project('有本地动态的站',{quiet:0,gfs_refs:[references(remote[1])]}),
  project('还没有活动的本地项目'),
];
let browser;
try {
  for(let i=0;i<80;i++){if(await fetch(origin).then(r=>r.ok).catch(()=>false))break;await new Promise(r=>setTimeout(r,50));}
  browser=await chromium.launch({executablePath:process.env.CHROMIUM_BIN||undefined,args:['--no-sandbox']});
  for(const width of [1280,390]){
    const page=await browser.newPage({viewport:{width,height:844}});page.setDefaultTimeout(6000);
    const errors=[];page.on('pageerror',error=>errors.push(error.message));
    const seen=[]; let releaseInventory,startedInventory; const start=new Promise(r=>startedInventory=r),gate=new Promise(r=>releaseInventory=r);
    await page.route('**/api/projects', route=>route.fulfill({json:{projects:local,hidden:[],loose:[],names:[]}}));
    await page.route('**/api/workspace/settings', route=>route.fulfill({json:{gfs:{endpointConfigured:true,tokenConfigured:true},ops:{sites:selected}}}));
    await page.route('**/api/gfs/portfolio', async route=>{startedInventory();await gate;return route.fulfill({json:{status:'ready',engines:[{id:'eng_a',name:'引擎 A'},{id:'eng_b',name:'引擎 B'}],sites:[...remote,paused]}});});
    await page.route('**/api/overview/part?*', route=>{
      const src=new URL(route.request().url()).searchParams.get('src');
      return route.fulfill({json:src==='gfs'
        ? {status:'ok',rows:{'merged.example':{uv:{now:70},pv:{now:140}},'same.example':{uv:{now:14},pv:{now:28}}}}
        : {status:'ok',rows:{}}});
    });
    await page.route('**/api/ops/dashboard', route=>route.fulfill({json:{sites:[],entries:[]}}));
    await page.route('**/api/site/hub?*', route=>{
      const q=new URL(route.request().url()).searchParams,engineId=q.get('engineId'),siteId=q.get('siteId'),domain=q.get('domain');
      seen.push([engineId,siteId,domain]);
      return route.fulfill({json:{domain,gfs:{engineId,siteId,engineLabel:'引擎 B'},gfsRemoteAmbiguous:true}});
    });
    await page.route('**/api/gfs/portfolio/site?*', route=>{
      const q=new URL(route.request().url()).searchParams;
      return route.fulfill({json:{status:'ready',site:{id:q.get('id'),engineId:q.get('engineId')},release:{status:'ready',liveVersion:q.get('engineId')==='eng_a'?12:8,history:[]},pvuv:{status:'ready',pv:0}}});
    });
    await page.goto(origin+'/#/projects');
    const table=page.locator('[data-project-list]');
    await start;
    assert.match(await page.locator('.pj-page .lede').innerText(),/正在读取 GFS/);
    releaseInventory();
    await table.getByRole('link',{name:'IRMAA',exact:true}).waitFor();
    const schema=['name','status','visitors','tasks','latest','action'];
    for(const row of await table.locator('.pj-hd,[data-pj],[data-gfs-project]').all()) {
      assert.deepEqual(await row.locator(':scope > [data-pj-col]').evaluateAll(els=>els.map(e=>e.dataset.pjCol)),schema);
    }
    assert.match(await page.locator('.pj-page .lede').innerText(),/共 20 个 GFS 站点/);
    assert.equal(await table.locator('.pj-gfs-tag').count(),20);
    assert.equal(await table.locator('[data-gfs-project]').count(),19);
    assert.equal(await table.locator('[data-pj]').count(),1);
    assert.equal(await table.getByText(/已上线/).count(),19);
    assert.equal(await page.getByText(/还没动静或已经停|GFS 站点项目|重复缓存/).count(),0);
    await table.getByText('暂无本地活动记录').first().waitFor();
    await table.getByRole('heading',{name:/已暂停或归档/}).waitFor();
    assert.equal(await table.getByRole('link',{name:/同域乙.*数据和版本/}).getAttribute('href'),'#/site/same.example?gfsEngine=eng_b&gfsSite=s_4');
    assert.equal(await table.getByRole('link',{name:/同域甲.*数据和版本/}).getAttribute('href'),'#/site/same.example?gfsEngine=eng_a&gfsSite=s_3');
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
    const linked=table.locator('[data-pj="有本地动态的站"]');
    await linked.locator('[data-pj-col="visitors"]').getByText(/7天 UV 70 \/ PV 140/).waitFor();
    assert.equal(await linked.getByRole('link',{name:'查看 GFS 访客'}).count(),0);
    const siteB=table.locator('[data-gfs-project]').filter({has:table.page().getByRole('link',{name:'同域乙',exact:true})});
    await siteB.locator('[data-pj-col="visitors"]').getByText(/7天 UV 14 \/ PV 28/).waitFor();
    assert.equal(await siteB.getByRole('link',{name:'查看发布记录'}).getAttribute('href'),'#/site/same.example?gfsEngine=eng_b&gfsSite=s_4');
    assert.deepEqual(seen,[],'No fan-out to site detail on project list');
    await page.evaluate(()=>document.documentElement.classList.add('pv-on'));
    await page.waitForFunction(()=>document.querySelectorAll('[data-gfs-project]').length===0);
    assert.equal(await table.locator('[data-pj]').count(),0);
    await page.evaluate(()=>document.documentElement.classList.remove('pv-on'));
    await table.getByRole('link',{name:/同域乙.*数据和版本/}).click();
    await page.locator('[data-hub="gfs-native"]').getByText('v8',{exact:true}).waitFor();
    assert.deepEqual(seen,[['eng_b','s_4','same.example']]);
    await page.getByTitle('换一个站').click();
    const menu=page.locator('[data-hub-menu]'),first=menu.getByRole('link',{name:/同域甲/}), second=menu.getByRole('link',{name:/同域乙/});
    await first.waitFor();
    assert.equal(await menu.locator('[aria-current="page"]').count(),1);
    assert.equal(await second.getAttribute('aria-current'),'page');
    assert.equal(await first.getAttribute('href'),'#/site/same.example?gfsEngine=eng_a&gfsSite=s_3');
    await first.click();
    await page.waitForFunction(()=>location.hash.endsWith('gfsEngine=eng_a&gfsSite=s_3'));
    await page.locator('[data-hub="gfs-native"]').getByText('v12',{exact:true}).waitFor();
    assert.deepEqual(seen.at(-1),['eng_a','s_3','same.example']);
    await page.getByTitle('换一个站').click();
    await menu.getByRole('link',{name:/同域甲/}).waitFor();
    await page.evaluate(()=>document.documentElement.classList.add('pv-on'));
    await page.waitForFunction(()=>!document.querySelector('[data-hub-menu]').children.length);
    assert.equal(await menu.isVisible(),false);
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
    assert.deepEqual(errors,[]);
    console.log(width+' px: 19 live, paused / no local activity, scoped version navigation, privacy, no duplicates or overflow');
    await page.close();
  }
} finally {
  await browser?.close();child.kill();await once(child,'exit');fs.rmSync(dir,{recursive:true,force:true});
}
