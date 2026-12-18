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
    const seen=[];
    await page.route('**/api/projects', route=>route.fulfill({json:{projects:local,hidden:[],loose:[],names:[]}}));
    await page.route('**/api/workspace/settings', route=>route.fulfill({json:{gfs:{endpointConfigured:true,tokenConfigured:true},ops:{sites:selected}}}));
    await page.route('**/api/gfs/portfolio', route=>route.fulfill({json:{status:'ready',engines:[{id:'eng_a',name:'引擎 A'},{id:'eng_b',name:'引擎 B'}],sites:[...remote,paused]}}));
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
    await table.getByRole('link',{name:'IRMAA',exact:true}).waitFor();
    assert.equal(await table.locator('.pj-gfs-tag').count(),20);
    assert.equal(await table.locator('[data-gfs-project]').count(),19);
    assert.equal(await table.locator('[data-pj]').count(),2);
    assert.equal(await table.getByText(/已上线/).count(),19);
    assert.equal(await page.getByText(/还没动静或已经停|GFS 站点项目|重复缓存/).count(),0);
    await table.getByText('暂无本地活动记录').first().waitFor();
    await table.getByRole('heading',{name:/已暂停或归档/}).waitFor();
    assert.equal(await table.getByRole('link',{name:/同域乙.*数据和版本/}).getAttribute('href'),'#/site/same.example?gfsEngine=eng_b&gfsSite=s_4');
    assert.equal(await table.getByRole('link',{name:/同域甲.*数据和版本/}).getAttribute('href'),'#/site/same.example?gfsEngine=eng_a&gfsSite=s_3');
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
    assert.deepEqual(seen,[],'No fan-out to site detail on project list');
    await page.evaluate(()=>document.documentElement.classList.add('pv-on'));
    await page.waitForFunction(()=>document.querySelectorAll('[data-gfs-project]').length===0);
    await table.getByRole('link',{name:'有本地动态的站'}).waitFor();
    await page.evaluate(()=>document.documentElement.classList.remove('pv-on'));
    await table.getByRole('link',{name:/同域乙.*数据和版本/}).click();
    await page.locator('[data-hub="gfs-native"]').getByText('v8',{exact:true}).waitFor();
    assert.deepEqual(seen,[['eng_b','s_4','same.example']]);
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
    assert.deepEqual(errors,[]);
    console.log(width+' px: 19 live, paused / no local activity, scoped version navigation, privacy, no duplicates or overflow');
    await page.close();
  }
} finally {
  await browser?.close();child.kill();await once(child,'exit');fs.rmSync(dir,{recursive:true,force:true});
}
