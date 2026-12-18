import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

// 流量页 GFS 单站：近 28 天 PVUV+GSC 点击同图、CTR 机会词（public/app.js 里的纯函数）
const source = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const src = source.slice(source.indexOf('function tvDailyMerge('), source.indexOf('function tvPaintGfs('));
const esc = (s) => String(s).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;');
const pjNum = (n) => Number(n ?? 0).toLocaleString('en-US');
const tvN = (s) => `<span class="tv-n"><span class="tv-v">${s}</span></span>`;
const { tvDailyMerge, tvTrendChart, tvCtrOpportunities } =
  runInNewContext(`${src}; ({ tvDailyMerge, tvTrendChart, tvCtrOpportunities })`, { esc, pjNum, tvN });
const plain = (v) => JSON.parse(JSON.stringify(v));

test('按日对齐：同日拼一起，缺的日子留 null 不填零，窗口以最新日期结尾', () => {
  const rows = tvDailyMerge(
    [{ date: '2026-12-15', pv: 100, uv: 60 }, { date: '2026-12-17', pv: 120, uv: 70 }],
    [{ t: '2026-12-15', clicks: 9 }, { t: '2026-12-16', clicks: null }, { t: '2026-12-14', clicks: 7 }],
    4,
  );
  assert.deepEqual(plain(rows), [
    { date: '2026-12-14', pv: null, uv: null, clicks: 7 },
    { date: '2026-12-15', pv: 100, uv: 60, clicks: 9 },
    { date: '2026-12-16', pv: null, uv: null, clicks: null },
    { date: '2026-12-17', pv: 120, uv: 70, clicks: null },
  ]);
  assert.deepEqual(plain(tvDailyMerge([], [])), []);
  assert.deepEqual(plain(tvDailyMerge(null, null)), []);
});

test('同图：三条线都在，缺数据断线并说明，不编造', () => {
  const rows = tvDailyMerge(
    [{ date: '2026-12-16', pv: 10, uv: 6 }, { date: '2026-12-17', pv: 20, uv: 9 }],
    [{ t: '2026-12-17', clicks: 3 }],
    3,
  );
  const html = tvTrendChart(rows);
  assert.match(html, /tv-line-pv/);
  assert.match(html, /tv-line-uv/);
  assert.match(html, /tv-line-clicks/);
  assert.match(html, /GSC 点击/);
  assert.match(html, /12-15 PV – · UV – · GSC 点击 –/);
  // 只有 GSC、没有 PVUV 归档时明说
  const gscOnly = tvTrendChart(tvDailyMerge([], [{ t: '2026-12-17', clicks: 3 }], 2));
  assert.match(gscOnly, /PVUV 还没有按日归档/);
  assert.doesNotMatch(gscOnly, /tv-line-pv/);
  // 全空不画图
  assert.match(tvTrendChart([]), /还没有按日归档/);
});

test('CTR 机会词：曝光够、排名前两页、点击率明显低于期望才算，按潜在点击排', () => {
  const opps = tvCtrOpportunities([
    { key: '机会大', clicks: 2, impressions: 1000, ctr: 0.002, position: 5 }, // 期望 6%
    { key: '机会小', clicks: 1, impressions: 200, ctr: 0.005, position: 8 }, // 期望 3.5%
    { key: '点击率正常', clicks: 60, impressions: 1000, ctr: 0.06, position: 5 },
    { key: '曝光太少', clicks: 0, impressions: 10, ctr: 0, position: 3 },
    { key: '排名太靠后', clicks: 0, impressions: 5000, ctr: 0, position: 35 },
    { key: '没数据', clicks: null, impressions: null, ctr: null, position: null },
  ]);
  assert.deepEqual(plain(opps.map((r) => [r.key, r.potential])), [['机会大', 58], ['机会小', 6]]);
  assert.deepEqual(plain(tvCtrOpportunities(null)), []);
});
