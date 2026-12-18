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
    const seen=[]; let release,started; const hold=new Promise(r=>release=r), didStart=new Promise(r=>started=r);
    await page.route('**/api/projects', route=>route.fulfill({json:{projects:local,hidden:[],loose:[],names:[]}}));
    await page.route('**/api/workspace/settings', route=>route.fulfill({json:{gfs:{endpointConfigured:true,tokenConfigured:true},ops:{sites:selected}}}));
    await page.route('**/api/gfs/portfolio', async route=>{started();await hold;return route.fulfill({json:{status:'ready',engines:[{id:'eng_a',name:'引擎 A'},{id:'eng_b',name:'引擎 B'}],sites:[...remote,paused]}});});
    await page.route('**/api/site/hub?*', route=>{
      const q=new URL(route.request().url()).searchParams,engineId=q.get('engineId'),siteId=q.get('siteId'),domain=q.get('domain');
      seen.push([engineId,siteId,domain]);
      return route.fulfill({json:{domain,gfs:{engineId,siteId,engineLabel:'引擎 B'},gfsRemoteAmbiguous:true}});
    });
    await page.route('**/api/gfs/portfolio/site?*', route=>{
      const q=new URL(route.request().url()).searchParams;
      return route.fulfill({json:{status:'ready',site:{id:q.get('id'),engineId:q.get('engineId')},release:{status:'ready',liveVersion:8,history:[]},pvuv:{status:'ready',pv:0}}});
    });
    await page.goto(origin+'/#/projects');
    const table=page.locator('[data-project-list]');
    await didStart;
    const pending=await page.locator('.pj-page .lede').innerText();
    console.log('PENDING',width,JSON.stringify(pending));
    release();
    await page.waitForFunction(()=>document.querySelectorAll('[data-gfs-project]').length>0);
    const final=await page.locator('.pj-page .lede').innerText();
    const stats=await table.evaluate(t=>{
      const head=t.querySelector('.pj-hd,.pj-head'),row=t.querySelector('[data-gfs-project]');
      const cells=e=>[...e.children].map(c=>({x:Math.round(c.getBoundingClientRect().x),w:Math.round(c.getBoundingClientRect().width),label:c.dataset.l||c.dataset.label||c.getAttribute('aria-label')||c.getAttribute('data-pj-col')||'',text:c.innerText.slice(0,38)}));
      return {headers:head?cells(head):[],row:cells(row),overflow:document.documentElement.scrollWidth>innerWidth+1}
    });
    console.log('FINAL',width,final,'SCHEMA',JSON.stringify(stats));
    assert.ok(/加载|同步|读取|获取|核对|正在/.test(pending)&&!pending.includes('共 1 个'), 'misleading pending count');
    assert.ok(!stats.overflow);
    if(width===1280){
      assert.equal(stats.headers.length,6,'six column headers');assert.equal(stats.row.length,6,'six counterpart cells');
      stats.row.forEach((c,i)=>assert.ok(Math.abs(c.x-stats.headers[i].x)<=2,'misaligned col '+i));
    }else{assert.ok(stats.row.slice(1).every(c=>c.label),'missing mobile column labels')}
    const checkRows=await table.locator('.pj-row:not(.pj-hd)').evaluateAll(rows=>rows.map(row=>[...row.children].map(c=>({key:c.dataset.pjCol,x:Math.round(c.getBoundingClientRect().x),label:getComputedStyle(c,'::before').content}))));
    assert.ok(checkRows.length>=2);
    for(const cells of checkRows){
      assert.deepEqual(cells.map(c=>c.key),['name','status','visitors','tasks','latest','action']);
      if(width===1280) cells.forEach((c,i)=>assert.ok(Math.abs(c.x-stats.headers[i].x)<=2,'alignment: '+c.key));
      else cells.slice(1).forEach(c=>assert.ok(c.label && !['none','normal','""'].includes(c.label), 'no visible label: '+c.key));
    }
    for(const e of ['eng_a','eng_b']){const href=await table.locator('a[href*="same.example"]').evaluateAll(links=>links.map(x=>x.getAttribute('href')));assert.ok(href.some(x=>x.includes(e)),e)}
    if(process.env.INF_QA_SCREENSHOT_DIR) await table.evaluate(t=>t.scrollIntoView({block:'start'}));if(process.env.INF_QA_SCREENSHOT_DIR) await page.screenshot({path:path.join(process.env.INF_QA_SCREENSHOT_DIR,'inf-flywheel-qa-'+width+'.png')});assert.deepEqual(errors,[]);
    await page.close();
  }
} finally {
  await browser?.close();child.kill();await once(child,'exit');fs.rmSync(dir,{recursive:true,force:true});
}
