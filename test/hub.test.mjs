// 站点总表：各块接没接怎么判。只测纯函数，不读真实档案，不联网。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'jot-hub-'));
Object.assign(process.env, { JOT_DATA: path.join(TMP, 'data'), JOT_AICODING: path.join(TMP, 'aicoding'), JOT_BUTLER: path.join(TMP, 'no-butler'), JOT_SITES: path.join(TMP, 'sites.json') });
fs.mkdirSync(process.env.JOT_DATA, { recursive: true });
after(() => fs.rmSync(TMP, { recursive: true, force: true }));
const { hubParts } = await import('../src/hub.mjs');
const {hubSearchEvidence,remember} = await import('../src/connect.mjs');
const {KEYS} = await import('../src/connect-files.mjs');

const ALL = {
  domain: 'a.com',
  stats: 'a',
  traffic: [{ domain: 'a.com' }],
  ga4: { properties: [{ site: 'x.com', domains: ['a.com'] }] },
  gsc: { available: true, sites: [{ site: 'a.com' }] },
  bing: { available: true, sites: [{ site: 'a.com' }], missing: [] },
};

test('全接上的站：每块都是 true', () => {
  const p = hubParts(ALL);
  for (const k of ['orders', 'data', 'traffic', 'ga4', 'gsc', 'bing', 'works']) assert.deepEqual(p[k], { on: true }, k);
});

test('没写业务库：订单、数据、作品一起不放，写明原因', () => {
  const p = hubParts({ ...ALL, stats: null });
  for (const k of ['orders', 'data', 'works']) {
    assert.equal(p[k].on, false);
    assert.match(p[k].why, /业务库/);
  }
  assert.equal(p.traffic.on, true);
});

test('名单里没有：false；名单读不到或还没读完：null（页面照样放这一块）', () => {
  const p = hubParts({ ...ALL, domain: 'b.com', stats: 'b' });
  assert.equal(p.traffic.on, false);
  assert.equal(p.ga4.on, false);
  assert.equal(p.gsc.on, false);
  assert.equal(p.bing.on, false);
  const q = hubParts({ ...ALL, traffic: null, ga4: undefined, gsc: null, bing: { available: false } });
  for (const k of ['traffic', 'ga4', 'gsc', 'bing']) assert.deepEqual(q[k], { on: null }, k);
  assert.deepEqual(hubParts({ ...ALL, ga4: null }).ga4, { on: null });
});

test('Plausible / GA4 没配置：整块隐藏，不进没接名单', () => {
  const p = hubParts({ ...ALL, trafficConfigured: false, ga4Configured: false });
  assert.deepEqual(p.traffic, { on: false, hidden: true });
  assert.deepEqual(p.ga4, { on: false, hidden: true });
});

test('Bing 接上了还在等第一批数：原因说清楚', () => {
  const p = hubParts({ ...ALL, bing: { available: true, sites: [], missing: [{ site: 'a.com', waiting: true }] } });
  assert.equal(p.bing.on, false);
  assert.match(p.bing.why, /等第一批数/);
});

test('site search evidence keeps actual archive dates separate from provider access and last failure', () => {
  const sample = { sites: [{site:'a.com',latest_data_date:'2026-12-02'}] };
  assert.deepEqual(hubSearchEvidence('bing','a.com',sample), {stage:'not_configured',latest_data_date:'2026-12-02',checked_at:null});
  fs.mkdirSync(path.dirname(KEYS.bing), { recursive:true });
  fs.writeFileSync(KEYS.bing, 'fake_fixture_key_value');
  assert.equal(hubSearchEvidence('bing','a.com',sample).stage,'archive_only');
  remember('bing','sync',{finishedAt:'2026-12-15T12:00:00Z',ok:false,failed:[{site:'a.com'}]});
  assert.deepEqual(hubSearchEvidence('bing','a.com',sample),{stage:'sync_failed',latest_data_date:'2026-12-02',checked_at:'2026-12-15T12:00:00.000Z'});
  assert.equal(hubSearchEvidence('bing','b.com',sample).stage,'unverified');
  remember('bing','sync',{finishedAt:'2026-12-16T12:00:00Z',ok:true,missing:['a.com']});
  assert.equal(hubSearchEvidence('bing','a.com',sample).stage,'unmatched');
  remember('bing','test',{ok:false,stage:'authorization_failed'});
  assert.equal(hubSearchEvidence('bing','a.com',sample).stage,'authorization_failed');
});
