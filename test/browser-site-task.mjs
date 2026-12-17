import assert from 'node:assert/strict';
import {siteTaskFixture} from './helpers/site-task-app.mjs';
const {chromium}=await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const fixture=await siteTaskFixture();
const browser=await chromium.launch({headless:true,args:['--no-sandbox'],...(process.env.CHROMIUM_BIN?{executablePath:process.env.CHROMIUM_BIN}:{})});
try {
  for(const width of [1280,390]) {
    const page=await browser.newPage({viewport:{width,height:850},isMobile:width===390,hasTouch:width===390});
    page.setDefaultTimeout(7000);
    const errors=[]; page.on('pageerror',e=>errors.push(e.message));
    const idx=width===1280?0:1, selected=fixture.sites[idx];
    const expected=`#/site/${selected.domain}?gfsEngine=${selected.engineId}&gfsSite=${selected.siteId}`;
    await page.goto(fixture.origin+expected);
    const title=page.getByLabel('待办内容');
    await title.waitFor();
    const release = page.getByRole('region',{name:'数据和发版状态'});
    await release.getByText(width===1280?'v7':'v9',{exact:true}).waitFor();
    await release.getByText('同域有多个站，不混用归档').first().waitFor();
    await release.getByRole('button',{name:'GFS 上线版本'}).click();
    await release.getByText(width===1280?/最近采集：完成/:/最近采集：受阻/).waitFor();
    await release.getByRole('link',{name:'运营记录'}).click();
    await page.locator('#opsv-history').getByText('合成采集记录 '+idx).waitFor();
    assert.equal(await page.locator('#opsv-history').getByText('合成采集记录 '+(1-idx)).count(),0);
    await page.goto(fixture.origin+expected);
    await title.waitFor();
    let posts=0;
    await page.route('**/api/site/task',async route=>{
      posts++;
      if(posts===1) {
        const r=await route.fetch();
        assert.equal(r.status(),200);
        await new Promise(resolve=>setTimeout(resolve,170));
        return route.abort('failed');
      }
      await route.continue();
    });
    const value=`验收待办 ${width}`;
    await title.fill(value);
    const save=page.getByRole('button',{name:'保存到待办'});
    await save.evaluate(b=>{b.click(); b.click();});
    await page.getByText('未确认保存。内容已保留，可以重试。').waitFor();
    assert.equal(posts,1);
    assert.equal(await title.inputValue(),value);
    await save.click();
    const link=page.getByRole('link',{name:'打开这件待办'});
    await link.waitFor();
    await link.click();
    await page.locator('.tcard').filter({hasText:value}).waitFor();
    await page.reload();
    const card=page.locator('.tcard').filter({hasText:value});
    await card.waitFor();
    assert.equal(await card.count(),1);
    const back=card.getByRole('link',{name:/same\.example\.com/});
    assert.equal(await back.getAttribute('href'),expected);
    await back.click();
    await title.waitFor();
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true);
    assert.deepEqual(errors,[]);
    await page.close();
    console.log(`${width}px: Chromium path, request-failure replay, persisted todo and exact engine/site backlink passed`);
  }
} finally { await browser.close(); await fixture.close(); }
