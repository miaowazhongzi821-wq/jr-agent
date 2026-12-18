// Local Chromium acceptance. Run in an isolated checkout, never a deployed container.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { writeFile, unlink } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { fixture, fetcher, fakeDocker } from './helpers/system-update-fixture.mjs';

const {chromium}=await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const cleanup=[];
const f=await fixture({after(fn){cleanup.push(fn)}},{pending:false});
const marker=new URL('../.image-version',import.meta.url);
let child,browser,createdMarker=false;
try {
  await writeFile(marker,'v1.0.0\n',{flag:'wx'});
  createdMarker=true;
  const listener=createServer().listen(0,'127.0.0.1');
  await once(listener,'listening');
  const port=listener.address().port;
  const origin='http://127.0.0.1:'+port;
  await new Promise(r=>listener.close(r));
  child=spawn(process.execPath,['src/server.mjs'],{env:{
    PATH:process.env.PATH,HOME:f.root,JOT_DATA:join(f.root,'web'),JOT_PORT:String(port),
    JOT_WORKSPACE_MODE:'gfs',JOT_CONNECT_SYNC:'0',JOT_AI:'none',JOT_SYSTEM_UPDATE_DIR:f.queue
  }});
  const {hostUpdate}=await import('../scripts/jr-update-host.mjs');
  await hostUpdate({env:f.env,run:fakeDocker({}).run,fetcher});
  let live;
  for(let i=0;i<60 && !live;i++) {
    live=await fetch(origin+'/api/system-update').then(r=>r.ok?r.json():null).catch(()=>null);
    if(!live) await new Promise(r=>setTimeout(r,60));
  }
  assert.equal(live?.runningVersion,'v1.0.0');
  assert.equal(live.latest.version,'v1.1.0');
  browser=await chromium.launch({headless:true,args:['--no-sandbox'],...(process.env.CHROMIUM_BIN?{executablePath:process.env.CHROMIUM_BIN}:{})});
  for(const width of [1280,390]) {
    const page=await browser.newPage({viewport:{width,height:850},isMobile:width===390,hasTouch:width===390});
    const errors=[];page.on('pageerror',e=>errors.push(e.message));
    await page.goto(origin+'/#/settings?section=system');
    const card=page.locator('[data-st-system-update]');
    const cells=card.locator('dd');
    await cells.nth(4).getByText(/ UTC/).waitFor({timeout:7000});
    assert.deepEqual((await cells.allTextContents()).slice(0,4), ['v1.0.0','v1.0.0','v1.1.0','未报告排队或执行']);
    const posts = [], nativeDialogs = [];
    page.on('request',r=>{ if(r.method()==='POST' && r.url().endsWith('/api/system-update'))posts.push(r); });
    page.on('dialog',async d=>{ nativeDialogs.push(d.type()); await d.dismiss(); });
    const trigger=card.getByRole('button',{name:'申请更新',exact:true});
    const confirm=page.getByRole('dialog',{name:'申请系统更新'});
    const cancel=confirm.getByRole('button',{name:'暂不更新'});
    await trigger.click();
    await confirm.waitFor();
    assert.equal(await cancel.evaluate(el=>document.activeElement===el),true);
    assert.match(await confirm.innerText(),/目标版本：v1\.1\.0/);
    assert.match(await confirm.innerText(),/重启服务/);
    const box=await confirm.boundingBox();
    assert.ok(box.x>=0&&box.x+box.width<=width+1);
    await page.keyboard.press('Escape');
    await confirm.waitFor({state:'hidden'});
    assert.equal(await trigger.evaluate(el=>document.activeElement===el),true);
    await trigger.click();
    await cancel.click();
    assert.equal(posts.length,0);
    await trigger.click();
    await confirm.getByRole('button',{name:'确认申请更新'}).click();
    await card.getByText('已排队，尚未确认开始',{exact:true}).waitFor();
    assert.equal(await cells.nth(0).textContent(),'v1.0.0');
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true);
    assert.equal(posts.length,1);
    assert.deepEqual(nativeDialogs,[]);
    assert.deepEqual(errors,[]);
    await page.close();
    await unlink(join(f.queue,'requests','request.json'));
    console.log(width+'px: version source, separate latest release, in-page dialog, Escape, cancel, focus, confirmed queue with exactly one POST passed');
  }
} finally {
  await browser?.close();
  if(child && child.exitCode===null){const done=once(child,'exit');child.kill();await done;}
  if(createdMarker) await unlink(marker);
  for(const fn of cleanup) await fn();
}
