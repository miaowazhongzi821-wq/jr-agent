#!/usr/bin/env node
// Opt-in real browser regression; not part of the daemon-free npm test.
// PLAYWRIGHT_MODULE may point to an installed package entry, and CHROMIUM_BIN
// may point to system Chromium instead of the Playwright-managed binary.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { createServer as tcp } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const root = fileURLToPath(new URL('..',import.meta.url));
const {chromium} = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const data = await mkdtemp(join(tmpdir(),'jr-settings-browser-'));
const listen = async server => { server.listen(0,'127.0.0.1'); await once(server,'listening'); return server.address().port; };
const reservation = tcp();
const port = await listen(reservation);
await new Promise(resolve=>reservation.close(resolve));
const upstream = 'http://127.0.0.1:'+port;
const engines = [{id:'eng_alpha',name:'Alpha 引擎',status:'ready'},{id:'eng_beta',name:'Beta 引擎',status:'ready'}];
const sites = [
  {engineId:'eng_alpha',id:'s_same',name:'Alpha Portal',domain:'example.com'},
  {engineId:'eng_beta',id:'s_same',name:'Beta Portal',domain:'example.com'},
  {engineId:'eng_beta',id:'s_third',name:'Beta News',domain:'example.org'},
  {engineId:'eng_beta',id:'s_irmaa',name:'IRMAA Calc',domain:'irmaacalc.xyz',liveVersion:11},
  ...Array.from({length:15},(_,i)=>({engineId:'eng_alpha',id:'s_long_'+i,
    name:'长名称回归验证 '+i+' · A genuinely wide GFS website title with long fragments that must wrap normally',
    domain:'project-with-a-very-long-domain-identifier-'+i+'.example.net'})),
];
const token = 'browser-test-secret-ABCDEF_1234567890';
const endpointPath = '/hidden-endpoint-path';
const env = {...process.env,JOT_DATA:data,JOT_PORT:String(port),JOT_WORKSPACE_MODE:'gfs',JOT_AI:'none',JOT_CONNECT_SYNC:'0',
  DOT_GFS_PORTFOLIO_MCP_URL:'https://gateway.example.com'+endpointPath,DOT_GFS_PORTFOLIO_READ_TOKEN:token};
for (const k of ['JOT_ADMIN_ORIGIN','JOT_DEMO','DOT_OPS_SITES_JSON','DOT_OPS_ALLOW_WRITE','DOT_MCP_TOKEN',
  'DOT_GFS_PORTFOLIO_TOKEN_FILE','DOT_GFS_READ_TOKEN','DOT_GFS_MCP_URL','JOT_OPS_SCHEDULE']) delete env[k];
const app = spawn(process.execPath,['src/server.mjs'],{env,cwd:root,stdio:['ignore','ignore','pipe']});
let stderr='', discoveries=0, catalog=sites;
app.stderr.on('data',chunk=>{stderr=(stderr+chunk).slice(-5000);});
const deny = {'x-frame-options':'DENY','content-security-policy':"frame-ancestors 'none'"};
const json = (res,value) => { res.writeHead(200,{...deny,'content-type':'application/json'}); res.end(JSON.stringify(value)); };
const proxy = createServer((req,res)=>{
  if (req.method==='GET' && req.url==='/api/gfs/portfolio') {
    discoveries++;
    res.writeHead(200,{...deny,'content-type':'application/json'});
    res.end(JSON.stringify({status:'ready',engines,sites:catalog})); return;
  }
  if (req.method==='GET' && req.url.startsWith('/api/gfs/portfolio/site?')) {
    const q=new URL(req.url,upstream).searchParams;
    assert.equal(q.get('period'),'7d');
    json(res,{status:'ready',site:{liveVersion:11},release:{status:'ready',liveVersion:11},
      pvuv:{status:'ready',pv:1456,uv:95,uvClean:83,sessions:99}});
    return;
  }
  if (req.method==='GET' && req.url==='/api/system-update') {
    json(res,{enabled:true,canUpgrade:false,state:'current',current:'v1.0.1',latest:{version:'v1.0.1'}});
    return;
  }
  // Normalize the same-origin loopback fixture only; all settings data/API
  // responses and storage are real. Keep the browser's Sec-Fetch-Site.
  const headers={...req.headers,host:'127.0.0.1:'+port};
  if(headers.origin==='http://127.0.0.1:'+proxy.address().port) headers.origin=upstream;
  const client=request(upstream+req.url,{method:req.method,headers},remote=>{
    const csp=[remote.headers['content-security-policy'],deny['content-security-policy']].filter(Boolean).join('; ');
    res.writeHead(remote.statusCode,{...remote.headers,...deny,'content-security-policy':csp}); remote.pipe(res);
  });
  client.on('error',()=>{res.writeHead(502); res.end();});
  req.pipe(client);
});
let browser;
try {
  const address='http://127.0.0.1:'+await listen(proxy);
  let ready=false;
  for(let i=0;i<60;i++){
    try { if((await fetch(upstream+'/',{signal:AbortSignal.timeout(700)})).ok){ready=true;break;} } catch {}
    if(app.exitCode!==null) break;
    await delay(100);
  }
  assert.ok(ready,'fixture server did not start: '+stderr);
  browser=await chromium.launch({headless:true,args:['--no-sandbox'],
    ...(process.env.CHROMIUM_BIN ? {executablePath:process.env.CHROMIUM_BIN}: {})});
  const page=await browser.newPage();
  page.setDefaultTimeout(7000);
  const doc=await page.goto(address+'/#/settings?section=workspace');
  assert.equal(doc.headers()['x-frame-options'],'DENY');
  const branded = '无限♾️Agent';
  assert.equal(await page.title(),branded);
  const corner = page.locator('.brand');
  assert.equal(await corner.getAttribute('aria-label'), branded+' 首页');
  assert.equal(await corner.locator('.sn-l').innerText(),branded);
  assert.equal(await page.locator('meta[name="apple-mobile-web-app-title"]').getAttribute('content'),branded);
  const manifest=await (await page.request.get(address+'/manifest.webmanifest')).json();
  assert.equal(manifest.name,branded);
  assert.equal(manifest.short_name,branded);
  assert.equal(manifest.id,'/');
  await page.getByRole('link',{name:'AI',exact:true}).click();
  await page.getByText(/无限♾️Agent 先在本机把密钥/).waitFor({state:'visible'});
  await page.getByRole('link',{name:'GFS 与自动化',exact:true}).click();
  await page.locator('a[data-tab="settings"]').waitFor({state:'visible'});
  await page.locator('a[data-tab="settings"]').click();
  await page.getByRole('tab',{name:'GFS 连接',exact:true}).waitFor({state:'visible'});
  assert.equal(await page.locator('iframe').count(),0,'settings cannot be in an iframe');
  const saved = await page.request.get(address+'/api/workspace/settings');
  assert.equal(saved.status(),200);
  const serialized = await saved.text();
  assert.ok(!serialized.includes(token) && !serialized.includes(endpointPath));
  assert.equal(JSON.parse(serialized).gfs.tokenConfigured,true);
  assert.equal(await page.locator('#ws-gfs-url').inputValue(),'');
  assert.equal(await page.locator('#ws-gfs-secret').inputValue(),'');
  await page.getByRole('tab',{name:'站点范围',exact:true}).click();
  await page.locator('#ws-discover').click();
  const alpha = page.getByRole('checkbox',{name:/Alpha Portal/});
  const beta = page.getByRole('checkbox',{name:/Beta Portal/});
  const news = page.getByRole('checkbox',{name:/Beta News/});
  await alpha.waitFor({state:'visible'});
  await beta.waitFor({state:'visible'});
  await alpha.check();
  await beta.check();
  assert.ok(await alpha.isChecked() && await beta.isChecked());
  assert.ok(!await news.isChecked());
  const response = page.waitForResponse(r=>r.url().endsWith('/api/workspace/settings') && r.request().method()==='POST');
  await page.locator('#ws-form-scope button[type="submit"]').click();
  assert.equal((await response).status(),200);
  await page.reload();
  await page.getByRole('tab',{name:'站点范围',exact:true}).click();
  await alpha.waitFor({state:'visible'});
  assert.ok(await alpha.isChecked() && await beta.isChecked());
  const persisted=await (await page.request.get(address+'/api/workspace/settings')).json();
  assert.deepEqual(persisted.ops.sites.map(x=>[x.engineId,x.siteId]).sort(),[['eng_alpha','s_same'],['eng_beta','s_same']]);
  await page.locator('#privacyBtn').click();
  await page.getByText('展示模式已开启。关闭展示模式后可查看此模块。',{exact:true}).waitFor({state:'visible'});
  assert.equal(await page.locator('#ws-gfs-url').count(),0,'privacy must unmount the settings form');
  await page.locator('#privacyBtn').click();
  await page.getByRole('tab',{name:'MCP 访问',exact:true}).click();
  await page.locator('#ws-mcp-action').selectOption('replace');
  await page.locator('#ws-generate-token').click();
  const generated=await page.locator('#ws-mcp-secret').inputValue();
  assert.match(generated,/^[A-Za-z0-9_-]{32,128}$/);
  const tokenSaved=page.waitForResponse(r=>r.url().endsWith('/api/workspace/settings') && r.request().method()==='POST');
  await page.locator('#ws-form-mcp button[type="submit"]').click();
  const tokenResponse=await tokenSaved;
  assert.equal(tokenResponse.status(),200);
  const tokenReply=await tokenResponse.text();
  assert.equal(JSON.parse(tokenReply).mcp.tokenConfigured,true);
  assert.ok(!tokenReply.includes(generated));
  await page.reload();
  await page.getByRole('tab',{name:'MCP 访问',exact:true}).click();
  assert.equal(await page.locator('#ws-mcp-secret').inputValue(),'');
  assert.ok(!(await (await page.request.get(address+'/api/workspace/settings')).text()).includes(generated));
  await page.goto(address+'/#/projects');
  await page.getByText('GFS 站点项目',{exact:false}).waitFor({state:'visible'});
  const projection=page.locator('[data-gfs-project]');
  assert.equal(await projection.count(),2);
  assert.match(await projection.nth(0).innerText(),/Alpha Portal/);
  assert.match(await projection.nth(1).innerText(),/Beta Portal/);
  assert.ok(!(await page.locator('[data-pj-gfs]').innerText()).includes('Beta News'));
  catalog=sites.filter(s=>s.engineId!=='eng_alpha');
  await page.reload();
  await page.locator('[data-pj-gfs]').getByText(/1 个已选站点暂不可读/).waitFor({state:'visible'});
  assert.equal(await projection.count(),1);
  assert.match(await projection.first().innerText(),/Beta Portal/);
  assert.ok(discoveries>=1);
  assert.equal(await page.locator('iframe').count(),0);
  const phone = await browser.newPage({ viewport:{width:390,height:844},isMobile:true,deviceScaleFactor:1,hasTouch:true });
  await phone.goto(address+'/#/settings?section=workspace');
  await phone.getByRole('tab',{name:'GFS 连接',exact:true}).waitFor({state:'visible'});
  assert.equal(await phone.locator('iframe').count(),0);
  assert.ok(await phone.getByRole('button',{name:'保存本分类',exact:true}).isVisible());
  await phone.close();

  // Select all authorized sites once in the isolated fixture so both the
  // scope page and the original Projects page carry the full real-world load.
  catalog=sites;
  await page.goto(address+'/#/settings?section=workspace');
  await page.getByRole('tab',{name:'站点范围',exact:true}).click();
  await page.locator('#ws-discover').click();
  const checks=page.locator('#ws-site-picker input[type=checkbox]');
  await checks.last().waitFor({state:'visible'});
  await page.waitForFunction(()=>document.querySelectorAll('#ws-site-picker input').length===19);
  for (const checkbox of await checks.all()) await checkbox.check();
  const scopeSaved=page.waitForResponse(r=>r.url().endsWith('/api/workspace/settings') && r.request().method()==='POST');
  await page.locator('#ws-form-scope button[type=submit]').click();
  assert.equal((await scopeSaved).status(),200);

  for (const width of [1440,390]) for (const theme of ['light','dark']) {
    const layout=await browser.newPage({viewport:{width,height:860},isMobile:width===390,hasTouch:width===390});
    await layout.addInitScript(t=>localStorage.setItem('jot-theme-v3',t),theme);
    await layout.goto(address+'/#/settings?section=workspace');
    await layout.getByRole('tab',{name:'站点范围',exact:true}).click();
    assert.equal(await layout.locator('html').getAttribute('data-theme'),theme);
    const geometry=await layout.locator('#ws-site-picker label').evaluateAll(rows=>rows.map(row=>{
      const r=row.getBoundingClientRect(), t=row.querySelector('span').getBoundingClientRect();
      const cb=row.querySelector('input'), c=cb.getBoundingClientRect();
      return {labelTop:r.top,labelBottom:r.bottom,right:r.right,textWidth:t.width,textLeft:t.left,
        textRight:t.right,textBottom:t.bottom,controlRight:c.right,checked:cb.checked,
        native: getComputedStyle(row,'::after').content==='none' && getComputedStyle(cb).appearance==='auto'};
    }));
    assert.equal(geometry.length,19,`site row count ${width}/${theme}`);
    const collisions=geometry.filter((row,i)=>row.textWidth<130 || row.textLeft<row.controlRight ||
      row.textRight>row.right+1 || row.textBottom>row.labelBottom+1 ||
      (i>0 && geometry[i-1].textBottom>row.labelTop+1) || !row.native || !row.checked);
    assert.deepEqual(collisions,[],`site layout overlap ${width}/${theme}`);
    await layout.getByRole('tab',{name:'运营计划',exact:true}).click();
    assert.ok(await layout.locator('#ws-ops-time').isVisible());
    await layout.getByRole('tab',{name:'MCP 访问',exact:true}).click();
    assert.ok(await layout.locator('#ws-mcp-action').isVisible());
    const mcp=await layout.locator('#ws-ops-writes').evaluate(input=>{
      const label=input.closest('label'), box=label.getBoundingClientRect();
      const text=label.querySelector('span').getBoundingClientRect();
      const later=['ws-mcp-token-status','ws-mcp-action','ws-mcp-notice','ws-status-mcp'].map(id=>document.getElementById(id).getBoundingClientRect());
      return {width:text.width, overlap:Math.max(...later.map(rect=>box.bottom-rect.top)),
        contained:text.bottom<=box.bottom+1 && text.left>=input.getBoundingClientRect().right,
        native:getComputedStyle(label,'::after').content==='none' && getComputedStyle(input).appearance==='auto'};
    });
    assert.ok(mcp.width>130 && mcp.overlap<=1 && mcp.contained && mcp.native,`MCP layout ${width}/${theme}: ${JSON.stringify(mcp)}`);
    assert.equal(await layout.getByRole('tab',{name:'IRMAA',exact:true}).count(),0);
    assert.equal(await layout.locator('iframe').count(),0);
    assert.ok(await layout.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth+1));

    await layout.goto(address+'/#/overview?source=gfs');
    await layout.getByRole('button',{name:'查看 IRMAA Calc 的详情',exact:true}).waitFor({state:'visible'});
    assert.equal(await layout.locator('#gfp-groups article').count(),19);
    await layout.getByRole('button',{name:'查看 IRMAA Calc 的详情',exact:true}).click();
    const detail=layout.getByRole('dialog',{name:'IRMAA Calc',exact:true});
    await detail.getByText('1,456',{exact:true}).waitFor({state:'visible'});
    const dialog=await detail.boundingBox();
    assert.ok(dialog.x>=0 && dialog.y>=0 && dialog.x+dialog.width<=width+1 && dialog.y+dialog.height<=861);
    await detail.getByRole('button',{name:'关闭',exact:true}).click();
    await layout.locator('#gfp-query').fill('IRMAA');
    assert.equal(await layout.locator('#gfp-groups article').count(),1);
    await layout.locator('#gfp-engine').selectOption('eng_alpha');
    assert.match(await layout.locator('#gfp-notice').innerText(),/没有符合/);
    assert.equal(await layout.locator('iframe').count(),0);

    await layout.goto(address+'/#/todos?section=ops');
    await layout.getByText('任务计划',{exact:true}).waitFor({state:'visible'});
    assert.equal(await layout.locator('#opsv-site option').count(),20);
    await layout.locator('#opsv-site').selectOption(JSON.stringify(['eng_beta','s_irmaa']));
    await layout.getByText('优化与发布记录',{exact:true}).waitFor({state:'visible'});
    assert.equal(await layout.locator('iframe').count(),0);

    await layout.goto(address+'/#/traffic?section=irmaa');
    await layout.getByRole('heading',{name:'流量',exact:true}).waitFor({state:'visible'});
    assert.equal(new URL(layout.url()).hash,'#/traffic');
    assert.equal(await layout.getByRole('link',{name:/IRMAA 漏斗/}).count(),0);
    assert.equal(await layout.locator('iframe[src*="dot-ir-analytics"]').count(),0);

    await layout.goto(address+'/#/projects');
    const group=layout.locator('[data-pj-gfs]');
    await group.getByText('IRMAA Calc',{exact:true}).waitFor({state:'visible'});
    assert.equal(await group.locator('[data-gfs-project]').count(),19);

    await layout.goto(address+'/#/settings?section=system');
    await layout.getByRole('heading',{name:'系统更新',exact:true}).waitFor({state:'visible'});
    await layout.getByText('这里显示服务器最近一次检查的结果。新版本发布后可能稍晚出现。',{exact:true}).waitFor({state:'visible'});
    assert.equal(await layout.title(),branded);
    await layout.getByText('当前已是最新版本。',{exact:true}).waitFor({state:'visible'});
    await layout.getByRole('button',{name:'检查更新',exact:true}).click();
    await layout.getByText('当前已是最新版本。',{exact:true}).waitFor({state:'visible'});
    assert.equal(await layout.getByRole('button',{name:'申请更新',exact:true}).count(),0);
    assert.equal(await layout.locator('#sideNav').count(),1);
    for(const tab of ['overview','todos','traffic','projects','settings'])
      assert.equal(await layout.locator(`#sideNav a[data-tab="${tab}"]`).count(),1);
    await layout.close();
  }
  await page.goto(address+'/offline.html');
  assert.equal(await page.title(),branded+' 没在运行');
  await page.getByRole('heading',{name:branded+' 没在运行',exact:true}).waitFor({state:'visible'});
  console.log('Passed branding/PWA, native settings (four modules), 19-site geometry, GFS detail/filter, operations, ordinary traffic, projects and system update at 1440/390 light/dark under DENY.');
} finally {
  await browser?.close();
  if(proxy.listening) await new Promise(resolve=>proxy.close(resolve));
  if(app.exitCode===null && app.signalCode===null){const exit=once(app,'exit'); app.kill(); await exit;}
  await rm(data,{recursive:true,force:true});
}
