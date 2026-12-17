import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const src = readFileSync(new URL('../public/connect.js', import.meta.url), 'utf8');
const read = (name, next) => src.slice(src.indexOf(`function ${name}(`), src.indexOf(`function ${next}(`));
const context = { esc: String, cnAgo: () => '刚刚', CN: { data: {} }, CN_GSC_STATE: { ok: '能读' } };
vm.runInNewContext(
  read('cnSearchTestHead', 'cnGscResult') + read('cnGscResult', 'cnSync') +
  read('cnSync', 'cnGscCard') + read('cnBingResult', 'cnBingCard'),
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
