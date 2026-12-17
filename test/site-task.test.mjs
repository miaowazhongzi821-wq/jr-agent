import test from 'node:test';
import assert from 'node:assert/strict';
import {siteTaskFixture} from './helpers/site-task-app.mjs';
test('site save rejects mismatched scopes and origins, de-duplicates retries, and retains engine/site identity', async t => {
  const f = await siteTaskFixture();
  t.after(f.close);
  const url = f.origin+'/api/site/task', headers={Origin:f.origin,'Content-Type':'application/json'};
  const payload = {...f.sites[0],title:'手动待办',requestId:'a'.repeat(32)};
  const post=(body=payload,h=headers)=>fetch(url,{method:'POST',headers:h,body:JSON.stringify(body)});
  for (const h of [
    {'Content-Type':'application/json'}, {...headers,Origin:'https://outside.example'},
    {...headers,'Sec-Fetch-Site':'same-site'}, {...headers,'Content-Type':'text/plain'}
  ]) assert.equal((await post(payload,h)).status,403);
  assert.equal((await post({...payload,siteId:'s_second'})).status,404);
  assert.equal((await post({...payload,domain:'bird.example.com'})).status,404);
  assert.equal((await post({...payload,title:''})).status,400);
  const saved = await Promise.all([post(),post()]).then(rs=>Promise.all(rs.map(async r=>{
    assert.equal(r.status,200); return r.json();
  })));
  assert.equal(saved[0].id,saved[1].id);
  assert.equal(saved[0].site.engineId,'eng_a');
  assert.equal((await post({...payload,engineId:'eng_b',siteId:'s_second'})).status,409);
  const b=await (await post({...payload,engineId:'eng_b',siteId:'s_second',requestId:'b'.repeat(32)})).json();
  const a = await (await fetch(f.origin+'/api/task/'+saved[0].id)).json();
  assert.equal(a.executor,'human');
  assert.equal(a.site_ref.siteId,'s_first');
  assert.equal(b.site.siteId,'s_second');
  assert.notEqual(a.id,b.id);
});
