import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { run, summary, targetDates } from '../connectors/gfs-archive.mjs';

const NOW = Date.parse('2026-12-18T12:00:00Z');
const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'gfs-archive-')), 'gfs.sqlite');
const inventory = {
  status: 'ready',
  sites: [
    { id: 's_a', engineId: 'eng_a', domain: 'a.example.com' },
    { id: 's_b', engineId: 'eng_a', domain: 'b.example.com' },
    { id: 's_c', engineId: 'eng_a', domain: null },
  ],
};
// 假的按日读：a 站每天 pv=日号、uv=1；b 站 12-17 读不到（不填零）
const readDaily = async ({ sites, dates }) => ({
  status: 'ready',
  rows: sites.flatMap((s) => dates.map((date) => (s.id === 's_b' && date === '2026-12-17'
    ? { id: s.id, engineId: s.engineId, date, status: 'error', reason: 'pvuv_read_failed' }
    : { id: s.id, engineId: s.engineId, date, status: 'ready', pv: Number(date.slice(8)), uv: 1, uvClean: 1, uvAll: 2, sessions: 1 }))),
});
const deps = { readInventory: async () => inventory, readDaily };

test('targetDates 是昨天往前，不含今天', () => {
  assert.deepEqual(targetDates(NOW, 3), ['2026-12-17', '2026-12-16', '2026-12-15']);
});

test('日采落库：补缺、失败不填零、重复跑不重复写', async () => {
  const db = tmp();
  const r1 = await run({ db, now: NOW, days: 3, deps });
  assert.equal(r1.sites, 2);
  assert.equal(r1.rows, 5); // 2 站 × 3 天 - b 站失败 1 天
  assert.deepEqual(r1.failed, [{ site: 'b.example.com', error: 'pvuv_read_failed' }]);
  assert.equal(r1.pending, 0);
  const s = await summary(db);
  const a = s.find((x) => x.site === 'a.example.com');
  assert.deepEqual([a.first, a.last, a.days, a.pv], ['2026-12-15', '2026-12-17', 3, 48]);
  // 再跑：只重试失败那天，其余已存不重拉
  let calls = 0;
  const r2 = await run({ db, now: NOW, days: 3, deps: { ...deps, readDaily: async (x) => { calls += x.sites.length * x.dates.length; return readDaily(x); } } });
  assert.equal(calls, 1);
  assert.equal(r2.rows, 0);
});

test('回补分轮：maxCalls 截断，pending 报剩余，新的先补', async () => {
  const db = tmp();
  const r = await run({ db, now: NOW, days: 90, maxCalls: 10, deps });
  assert.equal(r.rows, 9); // 10 个站·天里 b 站 12-17 失败
  assert.equal(r.pending, 2 * 90 - 10);
  const s = await summary(db);
  assert.equal(s.find((x) => x.site === 'a.example.com').last, '2026-12-17');
});

test('归档读取：近 7 天合计与按日序列，缺日无行', async () => {
  const db = tmp();
  await run({ db, now: NOW, days: 3, deps });
  process.env.JOT_GFS_DB = db;
  try {
    const { gfsArchiveSums, gfsArchiveDaily } = await import('../src/gfs-archive.mjs');
    const sums = await gfsArchiveSums({ days: 7, now: NOW });
    assert.equal(sums.rows['a.example.com'].uv, 3);
    assert.equal(sums.rows['a.example.com'].covered, 3);
    assert.equal(sums.rows['b.example.com'].covered, 2);
    const daily = await gfsArchiveDaily('b.example.com', { days: 7, now: NOW });
    assert.deepEqual(daily.rows.map((r) => r.date), ['2026-12-15', '2026-12-16']);
  } finally {
    delete process.env.JOT_GFS_DB;
  }
});
