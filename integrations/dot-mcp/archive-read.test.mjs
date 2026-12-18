import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { readArchiveSnapshot, listOpportunities, readSiteSeries, computeAlerts, listAlerts } from './archive-read.mjs';

const DAY = 86_400_000;
const dates = (from, to) => Array.from(
  { length: Math.round((Date.parse(to) - Date.parse(from)) / DAY) + 1 },
  (_, i) => new Date(Date.parse(from) + i * DAY).toISOString().slice(0, 10));

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'jr-archive-read-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'archive'), { recursive: true });
  const mk = (name, schema) => { const db = new DatabaseSync(join(dir, 'archive', name)); db.exec(schema); return db; };
  const gsc = mk('gsc.sqlite', `
    create table site_daily (site text, date text, clicks integer, impressions integer, ctr real, position real, primary key(site,date));
    create table dim_daily (site text, date text, dim text, key text, clicks integer, impressions integer, ctr real, position real, primary key(site,date,dim,key));
    create table query_page_daily (site text, date text, query text, page text, clicks integer, impressions integer, ctr real, position real, primary key(site,date,query,page));
    create table site_meta (site text primary key, incomplete_date text, incomplete_hour text, hourly_at text, hourly_error text);`);
  const bing = mk('bing.sqlite', `
    create table site_daily (site text, date text, clicks integer, impressions integer, primary key(site,date));
    create table weekly (site text, dim text, week text, key text, clicks integer, impressions integer, position real, click_position real, primary key(site,dim,week,key));
    create table site_meta (site text primary key, bing_url text, fetched_at text, error text);`);
  const gfs = mk('gfs.sqlite', `
    create table site_daily (site text, date text, pv integer, uv integer, uv_clean integer, uv_all integer, sessions integer, primary key(site,date));
    create table site_meta (site text primary key, gfs_site_id text, engine_id text, fetched_at text, error text);`);

  const gDaily = gsc.prepare('insert into site_daily values (?,?,?,?,?,?)');
  for (const d of dates('2026-11-18', '2026-12-09')) gDaily.run('longshotgame.net', d, 10, 200, .05, 7);
  for (const d of dates('2026-12-10', '2026-12-16')) gDaily.run('longshotgame.net', d, 5, 150, .033, 7.5);
  gDaily.run('longshotgame.net', '2026-12-17', 1, 20, .05, 8); // incomplete tail
  for (const d of dates('2026-11-18', '2026-12-09')) gDaily.run('robloxcodex.com', d, 5, 200, .025, 20);
  for (const d of dates('2026-12-10', '2026-12-16')) gDaily.run('robloxcodex.com', d, 1, 20, .05, 30);
  for (const d of dates('2026-11-18', '2026-12-16')) gDaily.run('irmaacalc.xyz', d, 1, 30, .033, 40);
  for (const s of ['longshotgame.net', 'robloxcodex.com', 'irmaacalc.xyz'])
    gsc.prepare('insert into site_meta (site, incomplete_date) values (?,?)').run(s, '2026-12-17');
  const qp = gsc.prepare('insert into query_page_daily values (?,?,?,?,?,?,?,?)');
  qp.run('longshotgame.net', '2026-12-01', 'longshot daily game', 'https://longshotgame.net/', 2, 348, .006, 6.4);
  qp.run('irmaacalc.xyz', '2026-12-01', '2027 irmaa brackets', 'https://irmaacalc.xyz/', 1, 100, .01, 6);
  qp.run('irmaacalc.xyz', '2026-12-01', 'irmaa calculator', 'https://irmaacalc.xyz/irmaa-calculator', 0, 40, 0, 15);
  qp.run('irmaacalc.xyz', '2026-12-01', 'deep term', 'https://irmaacalc.xyz/', 0, 500, 0, 45);
  const dim = gsc.prepare('insert into dim_daily values (?,?,?,?,?,?,?,?)');
  dim.run('irmaacalc.xyz', '2026-12-01', 'query', '2027 irmaa brackets', 1, 100, .01, 6);
  dim.run('irmaacalc.xyz', '2026-12-01', 'page', 'https://irmaacalc.xyz/', 1, 100, .01, 6);
  gsc.close();

  const bDaily = bing.prepare('insert into site_daily values (?,?,?,?)');
  for (const d of dates('2026-11-18', '2026-12-09')) bDaily.run('robloxcodex.com', d, 10, 300);
  for (const d of dates('2026-12-10', '2026-12-16')) bDaily.run('robloxcodex.com', d, 0, 0);
  for (const d of dates('2026-11-18', '2026-12-16')) bDaily.run('irmaacalc.xyz', d, 0, 10);
  for (const d of dates('2026-11-18', '2026-12-16')) bDaily.run('longshotgame.net', d, 2, 100);
  const wk = bing.prepare('insert into weekly values (?,?,?,?,?,?,?,?)');
  wk.run('robloxcodex.com', 'query', '2026-12-04', 'nexride codes', 1, 300, 8, 8);
  wk.run('irmaacalc.xyz', 'query', '2026-12-04', 'irmaa brackets', 0, 20, 20, null);
  for (const s of ['robloxcodex.com', 'irmaacalc.xyz', 'longshotgame.net'])
    bing.prepare('insert into site_meta values (?,?,?,null)').run(s, 'https://' + s + '/', '2026-12-17T00:00:00Z');
  bing.close();

  const fDaily = gfs.prepare('insert into site_daily values (?,?,?,?,?,?,?)');
  for (const s of ['longshotgame.net', 'robloxcodex.com', 'irmaacalc.xyz', 'jepa.click']) {
    for (const d of dates('2026-11-18', '2026-12-17')) fDaily.run(s, d, 100, 50, 40, 80, 60);
    gfs.prepare('insert into site_meta values (?,?,?,?,null)').run(s, 's_' + s.split('.')[0], 'eng_test', '2026-12-18T00:00:00Z');
  }
  gfs.close();

  const sites = ['longshotgame.net', 'robloxcodex.com', 'irmaacalc.xyz', 'jepa.click']
    .map((domain, i) => ({ engineId: 'eng_test', siteId: 's_' + i, domain, label: domain }));
  return { JOT_DATA: dir, DOT_OPS_SITES_JSON: JSON.stringify(sites) };
}

test('snapshot reads bing/gfs/pvuv from archives for any allowlisted site, not just IRMAA', t => {
  const env = fixture(t);
  const r = readArchiveSnapshot({ site: 'robloxcodex.com', start_date: '2026-11-20', end_date: '2026-12-17' }, { env });
  assert.equal(r.sources.google.status, 'ready');
  assert.equal(r.sources.bing.status, 'ready');
  assert.equal(r.sources.bing.data.total.impressions, 20 * 300); // 11-20..12-09, then explicit zeros
  assert.equal(r.sources.bing.data.topQueries[0].key, 'nexride codes');
  assert.equal(r.sources.gfs.status, 'ready');
  assert.equal(r.sources.gfs.data.gfsSiteId, 's_robloxcodex');
  assert.equal(r.sources.pvuv.status, 'ready');
  assert.equal(r.sources.pvuv.data.pv, 28 * 100);
  assert.equal(r.sources.pvuv.data.uvClean, 28 * 40);
  assert.match(r.sources.pvuv.data.definitions, /do not sum uv/);
  assert.equal(r.sources.google.data.incompleteFrom, '2026-12-17');
  // A site in GFS but absent from GSC/Bing archives: distinct from zero.
  const jepa = readArchiveSnapshot({ site: 'jepa.click', start_date: '2026-11-20', end_date: '2026-12-17' }, { env });
  assert.deepEqual(jepa.sources.google, { status: 'not_configured', reason: 'site_not_in_archive' });
  assert.deepEqual(jepa.sources.bing, { status: 'not_configured', reason: 'site_not_in_archive' });
  assert.equal(jepa.sources.pvuv.status, 'ready');
  assert.throws(() => readArchiveSnapshot({ site: 'different.site', start_date: '2026-11-20', end_date: '2026-12-17' }, { env }), /allowlist/);
});

test('snapshot without any archive stays not_configured, never zero', t => {
  const dir = mkdtempSync(join(tmpdir(), 'jr-archive-empty-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const r = readArchiveSnapshot({ site: 'irmaacalc.xyz', start_date: '2026-11-20', end_date: '2026-12-17' }, { env: { JOT_DATA: dir } });
  assert.deepEqual(Object.values(r.sources).map(s => s.status), Array(4).fill('not_configured'));
  assert.deepEqual(r.analysis.opportunities, []);
});

test('list_opportunities merges Google query+page and Bing weekly queries, settled window', t => {
  const env = fixture(t);
  const r = listOpportunities({ days: 28, limit: 50 }, { env });
  assert.equal(r.status, 'ready');
  assert.deepEqual(r.window, { startDate: '2026-11-19', endDate: '2026-12-16', days: 28 }); // incomplete 12-17 excluded
  const byQuery = Object.fromEntries(r.opportunities.map(o => [o.query, o]));
  assert.equal(byQuery['longshot daily game'].kind, 'ctr');
  assert.equal(byQuery['longshot daily game'].page, 'https://longshotgame.net/');
  assert.equal(byQuery['irmaa calculator'].kind, 'rank');
  assert.equal(byQuery['nexride codes'].source, 'bing');
  assert.equal(byQuery['nexride codes'].page, null);
  assert.equal(byQuery['deep term'], undefined); // position 45 outside 4-30
  assert.equal(r.opportunities[0].query, 'longshot daily game'); // sorted by impressions
  const one = listOpportunities({ site: 'irmaacalc.xyz' }, { env });
  assert.ok(one.opportunities.every(o => o.site === 'irmaacalc.xyz'));
});

test('read_site_series aligns GSC/Bing/PVUV by day and flags the incomplete tail', t => {
  const env = fixture(t);
  const r = readSiteSeries({ site: 'robloxcodex.com', days: 10 }, { env });
  assert.equal(r.window.endDate, '2026-12-17'); // PVUV latest
  assert.equal(r.rows.length, 10);
  const zero = r.rows.find(x => x.date === '2026-12-16');
  assert.deepEqual(zero.bing, { clicks: 0, impressions: 0, ctr: null, position: null }); // explicit zero stays zero
  const tail = r.rows.find(x => x.date === '2026-12-17');
  assert.equal(tail.google, null); // no GSC row that day
  assert.equal(tail.pvuv.pv, 100);
  const longshot = readSiteSeries({ site: 'longshotgame.net', days: 3 }, { env });
  assert.equal(longshot.rows.at(-1).googleIncomplete, true);
  assert.equal(longshot.rows.at(-1).google.clicks, 1);
  assert.equal(longshot.sources.google.coverage.archivedDays, 3);
});

test('alerts: clicks drop >=30%, Bing zero-impression streak, missing source; incomplete tail excluded', t => {
  const env = fixture(t);
  const { alerts, alertSources } = computeAlerts(null, { env });
  assert.equal(alertSources.google.status, 'ready');
  const find = (site, source, type) => alerts.find(a => a.site === site && a.source === source && a.type === type);
  const drop = find('longshotgame.net', 'google', 'clicks_drop_7d');
  assert.ok(drop, JSON.stringify(alerts));
  assert.equal(drop.previous, 70);
  assert.equal(drop.current, 35); // settled through 12-16, incomplete 12-17 not counted
  assert.equal(drop.changePct, -0.5);
  const zero = find('robloxcodex.com', 'bing', 'zero_impressions');
  assert.ok(zero);
  assert.equal(zero.streakDays, 7);
  assert.equal(zero.since, '2026-12-10');
  assert.equal(zero.severity, 'high');
  assert.ok(find('robloxcodex.com', 'google', 'impressions_drop_7d'));
  assert.ok(find('jepa.click', 'google', 'source_not_in_archive'));
  assert.ok(find('jepa.click', 'bing', 'source_not_in_archive'));
  assert.equal(alerts.some(a => a.site === 'irmaacalc.xyz'), false); // healthy site stays quiet
  const scoped = listAlerts({ site: 'robloxcodex.com' }, { env });
  assert.ok(scoped.alerts.length > 0 && scoped.alerts.every(a => a.site === 'robloxcodex.com'));
});
