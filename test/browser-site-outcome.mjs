import assert from 'node:assert/strict';
import { siteTaskFixture } from './helpers/site-task-app.mjs';
const { chromium }=await import(process.env.PLAYWRIGHT_MODULE||'playwright');
const f=await siteTaskFixture(),browser=await chromium.launch({headless:true,args:['--no-sandbox'],...(process.env.CHROMIUM_BIN?{executablePath:process.env.CHROMIUM_BIN}:{})});
try{
  for (const [idx,width] of [[0,1280],[1,390]]) {
    const pg=await browser.newPage({viewport:{width,height:850}}); const errors=[]; pg.on('pageerror',e=>errors.push(String(e)));
    pg.setDefaultTimeout(8000);
    const s=f.sites[idx], link='#/site/'+s.domain+'?gfsEngine='+s.engineId+'&gfsSite='+s.siteId;
    await pg.goto(f.origin+link); const name='核对发布效果 '+width;
    await pg.getByLabel('待办内容').fill(name); await pg.getByRole('button',{name:'保存到待办'}).click();
    await pg.getByRole('link',{name:'打开这件待办'}).click(); await pg.locator('.tcard').filter({hasText:name}).getByRole('checkbox').check();
    const card=pg.locator('.sr-row').filter({hasText:name}); await card.getByRole('button',{name:'安排复查'}).click();
    let dialog=pg.getByRole('dialog'); await dialog.getByLabel('复查日期').fill('2027-01-03');await dialog.getByLabel('要核对的指标或动作').fill('首页自然搜索点击');
    await dialog.getByRole('button',{name:'保存复查安排'}).click();await card.getByText('待验证',{exact:false}).waitFor();
    await pg.reload();await card.getByRole('button',{name:'记录核查结果'}).click();dialog=pg.getByRole('dialog');
    await dialog.getByRole('button',{name:'保存证据并核实'}).click();await dialog.getByRole('status').getByText(/没有观察证据/).waitFor();
    await dialog.getByLabel('实际观察到的证据').fill('两段各 1 点击，没有观察到变化。');await dialog.getByRole('button',{name:'保存证据并核实'}).click();
    await card.getByText('已核实（手动记录）',{exact:true}).waitFor();await pg.reload();
    await card.getByRole('button',{name:'看复查证据'}).click(); await pg.getByRole('dialog').getByText('两段各 1 点击，没有观察到变化。').waitFor();
    await pg.getByRole('button',{name:'关闭',exact:true}).last().click();assert.equal(await card.getByRole('link').getAttribute('href'),link);
    await card.getByRole('button',{name:'看复查证据'}).click();
    await pg.evaluate(()=>document.documentElement.classList.add('pv-on'));
    await pg.getByRole('dialog').waitFor({state:'detached'});
    await card.waitFor({state:'hidden'});
    assert.equal(await pg.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true); assert.deepEqual(errors,[]); await pg.close();
    console.log(width+' px: complete → schedule → refresh → require evidence → verify → refresh → exact-site backlink passed.');
  }
}finally{await browser.close();await f.close();}
