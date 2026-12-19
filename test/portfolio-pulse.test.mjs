import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ALLOWED_DAYS,
  clampDays,
  compactSeries,
  computeWindowDelta,
  rankChanges,
  resolveSettledEnd,
  portfolioPulse,
} from '../integrations/dot-mcp/portfolio-pulse.mjs';

function makeTempWorkspace(sites, buildFn) {
  const dir = mkdtempSync(join(tmpdir(), 'jr-pulse-test-'));
  const archiveDir = join(dir, 'archive');
  mkdirSync(archiveDir, { recursive: true });
  if (buildFn) buildFn(archiveDir);
  const env = {
    JOT_DATA: dir,
    DOT_OPS_SITES_JSON: JSON.stringify(sites),
  };
  return { dir, archiveDir, env, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function addDays(iso, n) {
  const d = new Date(Date.parse(iso + 'T00:00:00Z') + n * 86_400_000);
  return d.toISOString().slice(0, 10);
}

describe('portfolio-pulse pure helpers', () => {
  it('clampDays validates and clamps into [1, 7, 28, 90]', () => {
    assert.deepEqual(ALLOWED_DAYS, [1, 7, 28, 90]);
    assert.equal(clampDays(undefined), 7);
    assert.equal(clampDays('abc'), 7);
    assert.equal(clampDays(0), 1);
    assert.equal(clampDays(1), 1);
    assert.equal(clampDays(5), 7);
    assert.equal(clampDays(7), 7);
    assert.equal(clampDays(14), 28);
    assert.equal(clampDays(28), 28);
    assert.equal(clampDays(60), 90);
    assert.equal(clampDays(120), 90);
  });

  it('compactSeries downsamples long series to at most maxPoints', () => {
    const raw = Array.from({ length: 90 }, (_, i) => ({ date: addDays('2026-09-01', i), value: i + 1 }));
    const compact = compactSeries(raw, 28);
    assert.ok(compact.length <= 28);
    assert.ok(compact.length >= 20);
    assert.equal(compact.at(-1).date, raw.at(-1).date);
    assert.ok(compact[0].value < compact.at(-1).value);

    const nulls = Array.from({ length: 40 }, (_, i) => ({ date: addDays('2026-09-01', i), value: null }));
    assert.ok(compactSeries(nulls, 14).every((p) => p.value === null));
  });

  it('computeWindowDelta preserves null and never emits false -100%', () => {
    const missingCur = computeWindowDelta({ current: null, previous: 50, unit: 'clicks' });
    assert.equal(missingCur.current, null);
    assert.equal(missingCur.delta, null);
    assert.equal(missingCur.pct, null);

    const missingPrev = computeWindowDelta({ current: 20, previous: null, unit: 'clicks' });
    assert.equal(missingPrev.delta, null);
    assert.equal(missingPrev.pct, null);

    const bothZero = computeWindowDelta({ current: 0, previous: 0, coveredDays: 7, previousCoveredDays: 7, unit: 'clicks' });
    assert.equal(bothZero.delta, 0);
    assert.equal(bothZero.pct, null);

    const zeroToPos = computeWindowDelta({ current: 12, previous: 0, coveredDays: 7, previousCoveredDays: 7, unit: 'clicks' });
    assert.equal(zeroToPos.delta, 12);
    assert.equal(zeroToPos.pct, null);

    const posToZero = computeWindowDelta({ current: 0, previous: 10, coveredDays: 7, previousCoveredDays: 7, unit: 'clicks' });
    assert.equal(posToZero.delta, -10);
    assert.equal(posToZero.pct, -1);

    const normal = computeWindowDelta({ current: 150, previous: 100, coveredDays: 7, previousCoveredDays: 7, unit: 'impressions' });
    assert.equal(normal.delta, 50);
    assert.equal(normal.pct, 0.5);
  });

  it('rankChanges separates units and excludes missing/noise rows', () => {
    const rows = [
      {
        engineId: 'eng_1', siteId: 's_1', domain: 'up.example.org', label: 'Up',
        google: {
          clicks: computeWindowDelta({ current: 30, previous: 10, coveredDays: 7, previousCoveredDays: 7, unit: 'clicks' }),
          impressions: computeWindowDelta({ current: 500, previous: 200, coveredDays: 7, previousCoveredDays: 7, unit: 'impressions' }),
        },
        bing: { clicks: null, impressions: null },
        pvuv: { uvDailySum: computeWindowDelta({ current: 80, previous: 40, coveredDays: 7, previousCoveredDays: 7, unit: 'uv_daily_sum' }) },
        series: { googleClicks: [], googleImpressions: [], pvuvUvDailySum: [] },
      },
      {
        engineId: 'eng_1', siteId: 's_2', domain: 'down.example.org', label: 'Down',
        google: {
          clicks: computeWindowDelta({ current: 4, previous: 20, coveredDays: 7, previousCoveredDays: 7, unit: 'clicks' }),
          impressions: computeWindowDelta({ current: 100, previous: 300, coveredDays: 7, previousCoveredDays: 7, unit: 'impressions' }),
        },
        bing: { clicks: null, impressions: null },
        pvuv: null,
        series: { googleClicks: [], googleImpressions: [] },
      },
      {
        engineId: 'eng_1', siteId: 's_3', domain: 'missing.example.org', label: 'Missing',
        google: {
          clicks: computeWindowDelta({ current: null, previous: 100, coveredDays: 0, previousCoveredDays: 7, unit: 'clicks' }),
          impressions: computeWindowDelta({ current: null, previous: 500, coveredDays: 0, previousCoveredDays: 7, unit: 'impressions' }),
        },
        bing: null,
        pvuv: null,
        series: {},
      },
      {
        engineId: 'eng_1', siteId: 's_4', domain: 'noise.example.org', label: 'Noise',
        google: {
          clicks: computeWindowDelta({ current: 1, previous: 0, coveredDays: 7, previousCoveredDays: 7, unit: 'clicks' }),
          impressions: computeWindowDelta({ current: 5, previous: 2, coveredDays: 7, previousCoveredDays: 7, unit: 'impressions' }),
        },
        bing: null,
        pvuv: null,
        series: {},
      },
    ];

    const { gainers, decliners } = rankChanges(rows, { minPrevClicks: 2, minPrevImpressions: 50 });
    assert.deepEqual(gainers.googleClicks.map((x) => x.domain), ['up.example.org']);
    assert.equal(gainers.googleClicks[0].unit, 'clicks');
    assert.deepEqual(decliners.googleClicks.map((x) => x.domain), ['down.example.org']);
    assert.equal(gainers.googleImpressions[0].unit, 'impressions');
    assert.equal(gainers.pvuvUvDailySum[0].unit, 'uv_daily_sum');
    // missing site must never appear in decliners
    assert.equal(decliners.googleClicks.some((x) => x.domain === 'missing.example.org'), false);
    // tiny impression noise excluded
    assert.equal(gainers.googleImpressions.some((x) => x.domain === 'noise.example.org'), false);
  });
});

describe('portfolioPulse SQLite archive integration', () => {
  const sites = [
    { engineId: 'eng_main', siteId: 's_alpha', domain: 'alpha.org', label: 'Alpha' },
    { engineId: 'eng_main', siteId: 's_beta', domain: 'beta.org', label: 'Beta' },
    { engineId: 'eng_main', siteId: 's_gamma', domain: 'gamma.org', label: 'Gamma' },
  ];

  it('returns not_configured when no sites or archives exist', () => {
    const resNoSites = portfolioPulse({ env: { JOT_DATA: tmpdir(), DOT_OPS_SITES_JSON: '[]' } });
    assert.equal(resNoSites.status, 'not_configured');
    assert.equal(resNoSites.summary.revenue.status, 'not_connected');

    const ws = makeTempWorkspace(sites);
    try {
      const resNoDb = portfolioPulse({ days: 7, env: ws.env });
      assert.equal(resNoDb.status, 'not_configured');
      assert.equal(resNoDb.sites.length, 3);
      assert.equal(resNoDb.missing[0].note, '缺归档 ≠ 零曝光');
    } finally {
      ws.cleanup();
    }
  });

  it('returns empty when archives exist with schema but no site rows', () => {
    const ws = makeTempWorkspace(sites, (dir) => {
      const db = new DatabaseSync(join(dir, 'gsc.sqlite'));
      db.exec('CREATE TABLE site_daily(site TEXT, date TEXT, clicks INTEGER, impressions INTEGER, position REAL)');
      db.close();
    });
    try {
      const res = portfolioPulse({ days: 7, env: ws.env });
      assert.equal(res.status, 'empty');
      assert.equal(res.summary.googleClicks.current, null);
    } finally {
      ws.cleanup();
    }
  });

  it('excludes GSC incomplete_date tail, handles missing vs zero, and keeps units separate', () => {
    const ws = makeTempWorkspace(sites, (dir) => {
      // GSC: 14 settled days (2026-12-01..2026-12-14) + 2 incomplete tail days (12-15, 12-16)
      const gsc = new DatabaseSync(join(dir, 'gsc.sqlite'));
      gsc.exec(`
        CREATE TABLE site_daily(site TEXT, date TEXT, clicks INTEGER, impressions INTEGER, position REAL);
        CREATE TABLE site_meta(site TEXT PRIMARY KEY, incomplete_date TEXT);
      `);
      gsc.prepare('INSERT INTO site_meta(site, incomplete_date) VALUES(?, ?)').run('alpha.org', '2026-12-15');
      gsc.prepare('INSERT INTO site_meta(site, incomplete_date) VALUES(?, ?)').run('beta.org', '2026-12-15');
      const insGsc = gsc.prepare('INSERT INTO site_daily VALUES(?,?,?,?,?)');
      for (let i = 0; i < 14; i++) {
        const d = addDays('2026-12-01', i);
        const isCur = i >= 7;
        // alpha grows: prev 7*10=70 clicks -> cur 7*20=140 clicks
        insGsc.run('alpha.org', d, isCur ? 20 : 10, isCur ? 400 : 200, 8.5);
        // beta drops: prev 7*10=70 clicks -> only 3 days recorded in cur (others covered = 0)
        if (!isCur) insGsc.run('beta.org', d, 10, 300, 12.0);
        else if (i < 10) insGsc.run('beta.org', d, 2, 100, 15.0);
      }
      // Incomplete tail rows with huge drops — MUST be excluded!
      insGsc.run('alpha.org', '2026-12-15', 0, 0, null);
      insGsc.run('alpha.org', '2026-12-16', 0, 0, null);
      gsc.close();

      // Bing: alpha only
      const bing = new DatabaseSync(join(dir, 'bing.sqlite'));
      bing.exec('CREATE TABLE site_daily(site TEXT, date TEXT, clicks INTEGER, impressions INTEGER)');
      const insBing = bing.prepare('INSERT INTO site_daily VALUES(?,?,?,?)');
      for (let i = 0; i < 14; i++) {
        const d = addDays('2026-12-01', i);
        insBing.run('alpha.org', d, i >= 7 ? 6 : 3, i >= 7 ? 120 : 60);
      }
      bing.close();

      // GFS / PVUV: alpha only
      const gfs = new DatabaseSync(join(dir, 'gfs.sqlite'));
      gfs.exec('CREATE TABLE site_daily(site TEXT, date TEXT, pv INTEGER, uv INTEGER, uv_clean INTEGER, uv_all INTEGER, sessions INTEGER)');
      const insGfs = gfs.prepare('INSERT INTO site_daily VALUES(?,?,?,?,?,?,?)');
      for (let i = 0; i < 14; i++) {
        const d = addDays('2026-12-01', i);
        insGfs.run('alpha.org', d, 100, 50, i >= 7 ? 45 : 30, 55, 60);
      }
      gfs.close();
    });

    try {
      const res = portfolioPulse({ days: 7, env: ws.env });
      assert.equal(res.status, 'ready');
      assert.equal(res.days, 7);
      assert.equal(res.sources.google.incompleteDate, '2026-12-15');
      assert.equal(res.sources.google.settledEnd, '2026-12-14');
      assert.equal(res.sources.google.latestDate, '2026-12-16');
      assert.equal(res.sources.google.archivedSites, 2);
      assert.equal(res.sources.bing.archivedSites, 1);
      assert.equal(res.sources.pvuv.archivedSites, 1);

      const alpha = res.sites.find((s) => s.domain === 'alpha.org');
      assert.equal(alpha.google.clicks.previous, 70);
      assert.equal(alpha.google.clicks.current, 140);
      assert.equal(alpha.google.clicks.pct, 1);
      assert.equal(alpha.bing.clicks.previous, 21);
      assert.equal(alpha.bing.clicks.current, 42);
      assert.equal(alpha.pvuv.uvDailySum.unit, 'uv_daily_sum');
      assert.equal(alpha.pvuv.nonDeduplicatedUv, true);
      assert.equal(alpha.pvuv.uvDailySum.previous, 210);
      assert.equal(alpha.pvuv.uvDailySum.current, 315);

      // beta: 4 missing days in current window are covered by alpha -> explicit 0
      const beta = res.sites.find((s) => s.domain === 'beta.org');
      assert.equal(beta.google.clicks.previous, 70);
      assert.equal(beta.google.clicks.current, 6);
      assert.equal(beta.google.clicks.coveredDays, 7);

      // gamma: missing from all archives -> null, NOT 0, NOT -100%
      const gamma = res.sites.find((s) => s.domain === 'gamma.org');
      assert.equal(gamma.google, null);
      assert.equal(gamma.bing, null);
      assert.equal(gamma.pvuv, null);
      assert.deepEqual(gamma.missingSources, ['google', 'bing', 'pvuv']);
      assert.ok(res.missing.some((m) => m.domain === 'gamma.org' && m.note === '缺归档 ≠ 零曝光'));

      // Rankings
      assert.equal(res.gainers.googleClicks[0].domain, 'alpha.org');
      assert.equal(res.decliners.googleClicks[0].domain, 'beta.org');
      assert.equal(res.decliners.googleClicks.some((x) => x.domain === 'gamma.org'), false);

      // Revenue not connected
      assert.deepEqual(res.summary.revenue, { status: 'not_connected', label: '待接入' });
      // No cross-unit sum: summary exposes separate metrics
      assert.equal(res.summary.googleClicks.unit, 'clicks');
      assert.equal(res.summary.bingClicks.unit, 'clicks');
      assert.equal(res.summary.pvuvUvDailySum.unit, 'uv_daily_sum');
    } finally {
      ws.cleanup();
    }
  });

  it('compacts sparkline series for 90d window', () => {
    const ws = makeTempWorkspace([sites[0]], (dir) => {
      const gsc = new DatabaseSync(join(dir, 'gsc.sqlite'));
      gsc.exec('CREATE TABLE site_daily(site TEXT, date TEXT, clicks INTEGER, impressions INTEGER, position REAL)');
      const ins = gsc.prepare('INSERT INTO site_daily VALUES(?,?,?,?,?)');
      for (let i = 0; i < 90; i++) {
        ins.run('alpha.org', addDays('2026-09-01', i), i % 7, 100 + i, 10);
      }
      gsc.close();
    });
    try {
      const res = portfolioPulse({ days: 90, env: ws.env });
      const alpha = res.sites[0];
      assert.ok(alpha.series.googleClicks.length <= 28);
      assert.ok(alpha.series.googleImpressions.length <= 28);
    } finally {
      ws.cleanup();
    }
  });

  it('resolveSettledEnd falls back gracefully without site_meta', () => {
    const db = new DatabaseSync(':memory:');
    db.exec('CREATE TABLE site_daily(site TEXT, date TEXT)');
    db.prepare('INSERT INTO site_daily VALUES(?, ?)').run('alpha.org', '2026-12-10');
    assert.deepEqual(resolveSettledEnd(db, false, 'alpha.org'), {
      latestDate: '2026-12-10',
      settledEnd: '2026-12-10',
      incompleteDate: null,
    });
    db.close();
  });
});
