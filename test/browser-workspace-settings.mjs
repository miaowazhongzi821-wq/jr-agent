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
const proxy = createServer((req,res)=>{
  if (req.method==='GET' && req.url==='/api/gfs/portfolio') {
    discoveries++;
    res.writeHead(200,{...deny,'content-type':'application/json'});
    res.end(JSON.stringify({status:'ready',engines,sites:catalog})); return;
  }
  // Normalize the same-origin loopback fixture only; all settings data/API
  // responses and storage are real. Keep the browser's Sec-Fetch-Site.
  const headers={...req.headers,host:'127.0.0.1:'+port};
  if(headers.origin==='http://127.0.0.1:'+proxy.address().port) headers.origin=upstream;
  const client=request(upstream+req.url,{method:req.method,headers},remote=>{
    res.writeHead(remote.statusCode,{...remote.headers,...deny}); remote.pipe(res);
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
  console.log('Native settings, selected Projects, credentials, and mobile validated under DENY.');
} finally {
  await browser?.close();
  if(proxy.listening) await new Promise(resolve=>proxy.close(resolve));
  if(app.exitCode===null && app.signalCode===null){const exit=once(app,'exit'); app.kill(); await exit;}
  await rm(data,{recursive:true,force:true});
}
