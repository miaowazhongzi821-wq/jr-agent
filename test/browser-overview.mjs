// Local-only acceptance: real browser + app shell, synthetic overview data (no production).
// 项目列表页已并入总览（#/projects 跳 #/overview），这里验总览的加载态、列对齐和 GFS 行；
// 所有自定义等待都带超时，页面再变样也只会快速失败，不会把 CI 挂住。
import assert from 'node:assert/strict';
import {createServer} from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
const {chromium}=await import(process.env.PLAYWRIGHT_MODULE || 'playwright');

const WAIT_MS=10_000;
const withTimeout=(promise,label,ms=WAIT_MS)=>{
  let timer;
  return Promise.race([
    promise,
    new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error(`timed out after ${ms}ms waiting for ${label}`)),ms);}),
  ]).finally(()=>clearTimeout(timer));
};

const listener=createServer(); listener.listen(0,'127.0.0.1');await once(listener,'listening');
const port=listener.address().port;await new Promise(done=>listener.close(done));
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'inf-overview-browser-'));
const origin='http://127.0.0.1:'+port;
const child=spawn(process.execPath,['src/server.mjs'],{env:{...process.env,JOT_DATA:dir,JOT_PORT:String(port),JOT_WORKSPACE_MODE:'gfs',JOT_CONNECT_SYNC:'0',JOT_AI:'none'},stdio:'ignore'});
// 总看门狗：哪一步再挂住也到点报错退出，不无限等
const watchdog=setTimeout(()=>{console.error('browser overview check exceeded 120s, aborting');child.kill('SIGKILL');process.exit(2);},120_000);

const sites=[
  ...Array.from({length:19},(_,i)=>({
    domain:`site${i}.example`,status:'live',project:null,stats:null,aliases:[],
    type:i%3===0?'wiki':'工具',gfsOnly:true,
    gfs:{engineId:i===4?'eng_b':'eng_a',siteId:'s_'+i,engineLabel:i===4?'引擎 B':'引擎 A',liveVersion:i===4?8:12},
  })),
  {domain:'paused.example',status:'paused',project:null,stats:null,aliases:[],type:'工具',gfsOnly:true,
    gfs:{engineId:'eng_a',siteId:'s_paused',engineLabel:'引擎 A',liveVersion:null}},
];
const rows=(make)=>Object.fromEntries(sites.map((s,i)=>[s.domain,make(i)]));
const partData={
  gfs:{status:'ok',window:'最近 24 小时',rows:rows(i=>({uv:{now:70+i,prev:60},pv:{now:140+i,prev:120}}))},
  gsc:{status:'ok',window:'最近 24 小时',rows:rows(i=>({clicks:{now:5+i,prev:4},impressions:{now:200,prev:180},position:{now:8.5,prev:9},top:'example query'}))},
  bing:{status:'ok',window:'最近 24 小时',rows:rows(i=>({clicks:{now:2+i,prev:2},impressions:{now:90,prev:80},position:{now:7,prev:7.5},top:null}))},
  project:{status:'ok',window:'',rows:rows(i=>({name:`site${i}.example`,open:i%4,overdue:0,sites:1,status:{kind:'active'},next:null,last:null}))},
};

let browser;
try {
  let ready=false;
  for(let i=0;i<80 && !ready;i++){
    ready=await fetch(origin,{signal:AbortSignal.timeout(1000)}).then(r=>r.ok).catch(()=>false);
    if(!ready) await new Promise(r=>setTimeout(r,50));
  }
  assert.ok(ready,'app server did not become ready within 4s');
  browser=await withTimeout(chromium.launch({
    channel: process.env.CHROMIUM_BIN ? 'chrome' : 'chromium',
    executablePath:process.env.CHROMIUM_BIN||undefined,
    args:['--no-sandbox'],
    timeout:30_000,
  }),'chromium launch',35_000);
  for(const width of [1280,390]){
    const page=await browser.newPage({viewport:{width,height:844}});
    page.setDefaultTimeout(6000);
    page.setDefaultNavigationTimeout(10_000);
    const errors=[];page.on('pageerror',error=>errors.push(error.message));
    await page.addInitScript(()=>{
      window.__wsCopiedMatch=null;
      try {
        Object.defineProperty(navigator,'clipboard',{
          configurable:true,
          value:{ writeText: async (txt)=>{ window.__wsCopiedMatch=/^https:\/\/sea\.heimaomi\.com\/mcp\?token=inf_dot\.[A-Za-z0-9_-]{43}$/.test(String(txt)); } },
        });
      } catch {}
    });
    const ranges=[];
    let releaseGfs,startedGfs,holdGfs=true;
    const gfsStarted=new Promise(r=>startedGfs=r),gfsGate=new Promise(r=>releaseGfs=r);
    await page.route('**/api/overview/sites',route=>route.fulfill({json:{sites,parts:['gfs','gsc','bing','project'],gfsStatus:'ready'}}));
    await page.route('**/api/overview/part?*',async route=>{
      const q=new URL(route.request().url()).searchParams,src=q.get('src');
      ranges.push([src,q.get('range')]);
      if(src==='gfs'&&holdGfs){holdGfs=false;startedGfs();await gfsGate;}
      return route.fulfill({json:partData[src]||{status:'none',why:'未配置'}});
    });
    await page.route('**/api/traffic/icon?*',route=>route.fulfill({status:404,body:''}));
    // 旧项目页链接应跳到总览，而不是停在已隐藏的页面上等元素
    await page.goto(origin+'/#/projects');
    await withTimeout(gfsStarted,'overview GFS part request');
    await page.waitForFunction(()=>location.hash==='#/overview',{timeout:6000});
    const table=page.locator('.ov-table');
    await table.waitFor({timeout:6000});
    // GFS 还没回来时：表已画出、访客列是加载态、状态行说明还在读
    assert.ok(await table.locator('td.ov-wait').count()>0,'loading cells while GFS part pending');
    assert.match(await page.locator('.ov-state').innerText(),/还在读/);
    releaseGfs();
    await page.waitForFunction(()=>!document.querySelector('.ov-table td.ov-wait'),null,{timeout:6000});
    await page.waitForFunction(()=>document.querySelector('.ov-state')?.textContent==='',null,{timeout:6000});

    const stats=await table.evaluate(t=>{
      const heads=[...t.querySelectorAll('thead tr.ov-h > th')];
      const row=t.querySelector('tbody tr[data-q]');
      const cells=[...row.children];
      return {
        headers:heads.map(c=>({x:Math.round(c.getBoundingClientRect().x),text:c.innerText})),
        row:cells.map(c=>({x:Math.round(c.getBoundingClientRect().x),text:c.innerText.slice(0,40)})),
        rows:t.querySelectorAll('tbody tr[data-q]').length,
        overflow:document.documentElement.scrollWidth>innerWidth+1,
      };
    });
    console.log(width+' px overview',JSON.stringify(stats.headers.map(h=>h.text)),'rows',stats.rows);
    assert.equal(stats.rows,19,'19 live sites, paused folded');
    assert.equal(stats.headers.length,6,'icon + site + GFS/Google/Bing/todo columns');
    assert.equal(stats.row.length,stats.headers.length,'row cells match headers');
    assert.ok(!stats.overflow,'no horizontal page overflow');
    if(width===1280) stats.row.forEach((c,i)=>assert.ok(Math.abs(c.x-stats.headers[i].x)<=2,'misaligned col '+i));
    assert.ok(await table.locator('.ov-type').count()>=19,'type tag on each site');
    // 横滑只钉图标列：域名跟着滑走，图标留在原地
    const slid=await page.evaluate(async()=>{
      const wrap=document.querySelector('.ov-wrap'),row=document.querySelector('.ov-table tbody tr[data-q]');
      const ic=row.querySelector('.ov-ic'),site=row.querySelector('.ov-site');
      const before={ic:ic.getBoundingClientRect().x,site:site.getBoundingClientRect().x};
      wrap.scrollLeft=220;await new Promise(r=>requestAnimationFrame(r));
      return {before,after:{ic:ic.getBoundingClientRect().x,site:site.getBoundingClientRect().x},scrollLeft:wrap.scrollLeft};
    });
    if(slid.scrollLeft>0){
      assert.ok(Math.abs(slid.after.ic-slid.before.ic)<=1,'icon column stays pinned while scrolling: '+JSON.stringify(slid));
      assert.ok(slid.before.site-slid.after.site>100,'domain column slides with the table: '+JSON.stringify(slid));
      await page.evaluate(()=>{document.querySelector('.ov-wrap').scrollLeft=0;});
    }
    assert.match(await table.innerText(),/GFS 引擎 [AB] · v(8|12)/);
    // 时间筛选：默认 24 小时，切 7 天重新按范围拉数
    assert.equal(await page.locator('[data-ov-range="24h"]').getAttribute('aria-pressed'),'true');
    await page.locator('[data-ov-range="7d"]').click();
    await page.waitForFunction(()=>document.querySelector('[data-ov-range="7d"]')?.getAttribute('aria-pressed')==='true',{timeout:6000});
    await withTimeout((async()=>{while(!ranges.some(([src,range])=>src==='gfs'&&range==='7d'))await new Promise(r=>setTimeout(r,50));})(),'7d range refetch');
    // 暂停的站折叠展开
    await table.locator('[data-ov-paused]').click();
    await table.locator('tr[data-q*="paused.example"]').waitFor({timeout:6000});

    // 设置页 MCP 独立授权回归：创建 Dun URL、遮罩/复制/切换清除、编辑权限并刷新持久化（不输出完整密钥）
    await page.goto(origin+'/#/settings?section=workspace');
    await page.locator('#ws-tab-mcp').waitFor({timeout:6000});
    await page.locator('#ws-tab-mcp').click();
    await page.locator('#ws-tok-agent option[value="dun"]').waitFor({state:'attached',timeout:6000});
    assert.equal(await page.locator('#ws-tok-agent').inputValue(),'','agent must not be auto-selected');
    await page.locator('#ws-tok-agent').selectOption('dun');
    await page.locator('#ws-tok-transport-url').check();
    await page.locator('#ws-tok-cap-box details > summary').click();
    await page.locator('#ws-tok-cap-box [data-preset="dun_research"]').click();
    const tokLabel=`Dun URL ${width}`;
    await page.locator('#ws-tok-name').fill(tokLabel);
    await page.locator('#ws-form-mcp-token button[type="submit"]').click();
    await page.locator('#ws-tok-created').waitFor({state:'visible',timeout:6000});
    assert.ok(await page.evaluate(()=>/••••••••/.test(document.querySelector('#ws-tok-plain')?.textContent||'')),'URL should be masked by default');
    assert.equal(await page.locator('#ws-tok-copy-dot-url').isVisible(),true);
    assert.equal(await page.locator('#ws-tok-copy-config').isVisible(),false);
    await page.evaluate(()=>{ window.__wsCopiedMatch=null; });
    await page.locator('#ws-tok-copy-dot-url').click();
    await page.waitForFunction(()=>typeof window.__wsCopiedMatch==='boolean',{timeout:4000});
    assert.equal(await page.evaluate(()=>window.__wsCopiedMatch),true,'copied Dot URL shape');
    await page.locator('#ws-tok-toggle-dot-url').click();
    assert.ok(await page.evaluate(()=>/^https:\/\/sea\.heimaomi\.com\/mcp\?token=inf_dot\.[A-Za-z0-9_-]{43}$/.test((document.querySelector('#ws-tok-plain')?.textContent||'').trim())),'revealed Dot URL shape');
    await page.locator('#ws-tab-gfs').click();
    assert.equal(await page.evaluate(()=>document.querySelector('#ws-tok-plain')?.textContent===''),true,'switching tab clears plaintext');
    await page.locator('#ws-tab-mcp').click();
    assert.equal(await page.locator('#ws-tok-created').isVisible(),false);

    const tokItem=page.locator('#ws-mcp-tokens .ws-tok-item',{hasText:tokLabel});
    await tokItem.waitFor({timeout:6000});
    await tokItem.getByRole('button',{name:'编辑权限'}).click();
    await tokItem.locator('details > summary').click();
    const alertsCb=tokItem.locator('input[data-cap="alerts.read"]');
    assert.equal(await alertsCb.isChecked(),true);
    await alertsCb.uncheck();
    await tokItem.getByRole('button',{name:'保存权限'}).click();
    await page.waitForFunction((lbl)=>{
      const items=[...document.querySelectorAll('#ws-mcp-tokens .ws-tok-item')];
      const hit=items.find(n=>n.textContent.includes(lbl));
      return Boolean(hit && !hit.querySelector('.ws-tok-edit'));
    },tokLabel,{timeout:6000});

    await page.reload();
    await page.locator('#ws-tab-mcp').click();
    const reloadedItem=page.locator('#ws-mcp-tokens .ws-tok-item',{hasText:tokLabel});
    await reloadedItem.waitFor({timeout:6000});
    await reloadedItem.getByRole('button',{name:'编辑权限'}).click();
    await reloadedItem.locator('details > summary').click();
    assert.equal(await reloadedItem.locator('input[data-cap="alerts.read"]').isChecked(),false);
    const wsOverflow=await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth+1);
    assert.ok(!wsOverflow,'no horizontal overflow on workspace settings at '+width);

    assert.deepEqual(errors,[]);
    await page.close();
  }
  console.log('overview browser check ok (desktop + mobile, #/projects redirect, loading state, range switch)');
} finally {
  clearTimeout(watchdog);
  if(browser) await withTimeout(browser.close(),'browser close',10_000).catch(()=>{});
  child.kill();
  await withTimeout(once(child,'exit'),'app server exit',5_000).catch(()=>child.kill('SIGKILL'));
  fs.rmSync(dir,{recursive:true,force:true});
}
