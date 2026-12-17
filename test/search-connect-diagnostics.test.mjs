import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const src = readFileSync(new URL('../public/connect.js', import.meta.url), 'utf8');
const read = (name, next) => src.slice(src.indexOf(`function ${name}(`), src.indexOf(`function ${next}(`));
const context = { esc: String, cnAgo: () => '刚刚', CN: { data: {} }, CN_GSC_STATE: { ok: '能读' } };
vm.runInNewContext(
  read('cnSearchTestHead', 'cnGscResult') + read('cnGscResult', 'cnSync') +
  read('cnSync', 'cnGscCard') + read('cnBingResult', 'cnBingCard') + read('cnGfsCard', 'renderConnect').replace(/async\s*$/, ''),
  context,
);

test('both source tests distinguish authorization, matches and readable archive', () => {
  for (const f of [context.cnGscResult, context.cnBingResult]) {
    assert.match(f({ ok: true, sites: [] }), /凭证可读，未匹配运营站点/);
    assert.match(f({ ok: true, sites: [{ state: 'ok' }] }), /匹配到 1 个站.*尚未验证归档数据/);
    assert.match(f({ ok: true, archive: { sites: 1 } }), /归档可读/);
    assert.match(f({ ok: false, error: '授权拒绝' }), /没通.*授权拒绝/);
  }
});

test('sync skips and missing/unknown target counts never imply zero search traffic', () => {
  for (const source of ['gsc', 'bing']) {
    const render = (sync) => context.cnSync(source, {
      from: 'own', configured: true, can_sync: true,
      sync: { finishedAt: 'date', ok: true, ...sync },
    }, { sqlite: true });
    assert.match(render({ sites: 0 }), /未匹配可同步的运营站点，不代表搜索流量是 0/);
    assert.match(render({ sites: null }), /未返回站点统计/);
    assert.doesNotMatch(render({ sites: 0, skipped: true }), /未匹配/);
    assert.match(render({ sites: 2 }), /处理了 2 个站.*核对实际归档日期/);
    assert.match(render({ ok: false, error: '失败' }), /出错了/);
  }
});


test('search archive evidence is a stored date; GFS links only after verifiable sites', () => {
  assert.match(context.cnSearchCoverage('gsc', {archive:{available:true}}), /未入库不等于零流量/);
  assert.match(context.cnSearchCoverage('bing', {configured:false,from:'own',archive:{
    latest_data_date:'2026-12-10',coverage:[{site:'alpha.example',latest_data_date:'2026-12-10'}],
  }}), /历史归档.*#\/bing\/alpha.example/s);
  assert.doesNotMatch(context.cnGfsCard({status:'unselected',selected:0}), /#\/traffic\?src=gfs/);
  const html = context.cnGfsCard({status:'partial',usable:2,unavailable:1});
  assert.match(html, /已核对 2 个可用站点，1 个待核对/);
  assert.match(html, /#\/traffic\?src=gfs/);
  assert.match(html, /站点匹配不是流量验证/);
});
