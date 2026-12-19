// Read-only Portfolio Pulse aggregator for inf-agent Dashboard (Slice A).
// Reads opsSites(env) and local SQLite archives (archive/{gsc,bing,gfs}.sqlite)
// strictly read-only (readOnly: true, PRAGMA query_only=ON). No network calls.
//
// Core data-integrity rules:
// - Excludes GSC incomplete_date and later days when computing settled windows.
// - Distinguishes null (missing archive / uncovered day) from explicit 0.
// - Never emits a false -100% for missing data.
// - Never sums clicks/metrics across Google, Bing, and PVUV into one total.
// - Marks PVUV daily UV sums explicitly as non-deduplicated.
import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { opsSites } from './ops-ledger.mjs';
import { effectiveWorkspaceEnv } from './workspace-settings.mjs';

const DAY = 86_400_000;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_SPARK_POINTS = 28;

export const ALLOWED_DAYS = Object.freeze([1, 7, 28, 90]);

const ms = (d) => Date.parse(d + 'T00:00:00Z');
const addDays = (d, n) => new Date(ms(d) + n * DAY).toISOString().slice(0, 10);
const goodDate = (d) => typeof d === 'string' && DATE.test(d) && Number.isFinite(ms(d)) && addDays(d, 0) === d;
const round = (v, n = 4) => (v === null || v === undefined || !Number.isFinite(v) ? null : Math.round(v * 10 ** n) / 10 ** n);
const finiteOrNull = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** Clamp timeframe into [1, 7, 28, 90], defaulting to 7. */
export function clampDays(days) {
  const n = Number(days);
  if (!Number.isFinite(n)) return 7;
  if (ALLOWED_DAYS.includes(Math.trunc(n))) return Math.trunc(n);
  if (n <= 1) return 1;
  if (n <= 7) return 7;
  if (n <= 28) return 28;
  return 90;
}

/**
 * Downsample a daily series to at most `maxPoints` entries for compact sparklines.
 * Each entry is `{ date, value }` where `value` is a finite number or `null`.
 */
export function compactSeries(points, maxPoints = MAX_SPARK_POINTS) {
  if (!Array.isArray(points) || points.length === 0) return [];
  const cap = Math.max(2, Math.trunc(maxPoints) || MAX_SPARK_POINTS);
  if (points.length <= cap) {
    return points.map((p) => ({ date: p.date, value: finiteOrNull(p.value) }));
  }
  const out = [];
  const bucketSize = points.length / cap;
  for (let i = 0; i < cap; i++) {
    const start = Math.floor(i * bucketSize);
    const end = Math.min(points.length, Math.floor((i + 1) * bucketSize));
    if (end <= start) continue;
    const slice = points.slice(start, end);
    const vals = slice.map((p) => finiteOrNull(p.value)).filter((v) => v !== null);
    out.push({
      date: slice.at(-1).date,
      value: vals.length ? round(vals.reduce((a, b) => a + b, 0) / vals.length, 2) : null,
    });
  }
  return out;
}

/**
 * Compute delta & percentage change between equal-length windows.
 * Preserves null when either window has no coverage; never emits false -100%.
 */
export function computeWindowDelta({
  current = null,
  previous = null,
  coveredDays = 0,
  previousCoveredDays = 0,
  totalDays = 7,
  unit = 'clicks',
} = {}) {
  const cur = finiteOrNull(current);
  const prev = finiteOrNull(previous);
  if (cur === null || prev === null) {
    return {
      current: cur,
      previous: prev,
      delta: null,
      pct: null,
      coveredDays,
      previousCoveredDays,
      totalDays,
      unit,
    };
  }
  const delta = round(cur - prev, 4);
  const pct = prev > 0 ? round((cur - prev) / prev, 4) : null;
  return {
    current: round(cur, 4),
    previous: round(prev, 4),
    delta,
    pct,
    coveredDays,
    previousCoveredDays,
    totalDays,
    unit,
  };
}

const METRIC_SPECS = [
  { key: 'googleClicks', source: 'google', field: 'clicks', unit: 'clicks', minPrev: 1 },
  { key: 'googleImpressions', source: 'google', field: 'impressions', unit: 'impressions', minPrev: 10 },
  { key: 'bingClicks', source: 'bing', field: 'clicks', unit: 'clicks', minPrev: 1 },
  { key: 'bingImpressions', source: 'bing', field: 'impressions', unit: 'impressions', minPrev: 10 },
  { key: 'pvuvUvDailySum', source: 'pvuv', field: 'uvDailySum', unit: 'uv_daily_sum', minPrev: 1 },
];

/**
 * Rank gainers and decliners strictly separated by source and unit.
 * Excludes missing (null) rows so missing archives never appear as -100% drops.
 */
export function rankChanges(
  siteRows,
  {
    limit = 10,
    minPrevClicks = 1,
    minPrevImpressions = 10,
    minPrevUv = 1,
    minDelta = 0,
  } = {},
) {
  const cap = Math.max(1, Math.min(50, Math.trunc(limit) || 10));
  const minPrevFor = (spec) => {
    if (spec.unit === 'clicks') return minPrevClicks;
    if (spec.unit === 'impressions') return minPrevImpressions;
    return minPrevUv;
  };
  const gainers = {};
  const decliners = {};
  for (const spec of METRIC_SPECS) {
    const up = [];
    const down = [];
    const floorPrev = minPrevFor(spec);
    for (const row of siteRows || []) {
      const m = row?.[spec.source]?.[spec.field];
      if (!m || m.current === null || m.previous === null || m.delta === null) continue;
      if (m.coveredDays <= 0 || m.previousCoveredDays <= 0) continue;
      if (m.previous < floorPrev && !(m.delta > 0 && m.previous === 0 && m.current >= floorPrev)) continue;
      if (Math.abs(m.delta) < minDelta) continue;
      const entry = {
        engineId: row.engineId,
        siteId: row.siteId,
        domain: row.domain,
        label: row.label,
        source: spec.source,
        metric: spec.key,
        unit: spec.unit,
        current: m.current,
        previous: m.previous,
        delta: m.delta,
        pct: m.pct,
        coveredDays: m.coveredDays,
        previousCoveredDays: m.previousCoveredDays,
        totalDays: m.totalDays,
        series: row.series?.[spec.key] ?? [],
      };
      if (m.delta > 0) up.push(entry);
      else if (m.delta < 0) down.push(entry);
    }
    // Gainers: highest absolute gain first, tie-broken by pct desc then domain
    up.sort((a, b) => b.delta - a.delta || (b.pct ?? -1) - (a.pct ?? -1) || a.domain.localeCompare(b.domain));
    // Decliners: largest absolute drop first (most negative delta), tie-broken by pct asc then domain
    down.sort((a, b) => a.delta - b.delta || (a.pct ?? 1) - (b.pct ?? 1) || a.domain.localeCompare(b.domain));
    gainers[spec.key] = up.slice(0, cap);
    decliners[spec.key] = down.slice(0, cap);
  }
  return { gainers, decliners };
}

// Mirror archive-read.mjs archive path resolution
function archiveFile(env, kind) {
  const override = env[{ gsc: 'JOT_GSC_DB', bing: 'JOT_BING_DB', gfs: 'JOT_GFS_DB' }[kind]];
  if (override) return isAbsolute(override) ? override : null;
  const testMode = Boolean(env.JOT_DATA || env.JOT_AICODING);
  if (!testMode && kind !== 'gfs') {
    const legacy = join(env.HOME || homedir(), '.config', 'jingran', 'archive', kind + '.sqlite');
    if (existsSync(legacy)) return legacy;
  }
  if (typeof env.JOT_DATA !== 'string' || !isAbsolute(env.JOT_DATA)) return null;
  return join(env.JOT_DATA, 'archive', kind + '.sqlite');
}

function openArchive(env, kind, requiredTables = ['site_daily']) {
  const file = archiveFile(env, kind);
  if (!file || !existsSync(file)) return { status: 'not_configured', reason: 'archive_missing', db: null, have: new Set() };
  let db;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=3000; PRAGMA trusted_schema=OFF');
    const have = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map((r) => r.name));
    if (!requiredTables.every((t) => have.has(t))) {
      db.close();
      return { status: 'error', reason: 'archive_unavailable', db: null, have: new Set() };
    }
    return { status: 'ready', reason: null, db, have };
  } catch {
    try { db?.close(); } catch { /* already closed */ }
    return { status: 'error', reason: 'archive_unavailable', db: null, have: new Set() };
  }
}

function siteSpan(db, site) {
  const r = db.prepare('SELECT min(date) AS first, max(date) AS last, count(*) AS days FROM site_daily WHERE site = ?').get(site);
  return r?.days ? { firstDate: r.first, lastDate: r.last, archivedDays: r.days } : null;
}

function metaRow(archive, site) {
  if (!archive.have.has('site_meta')) return null;
  try { return archive.db.prepare('SELECT * FROM site_meta WHERE site = ?').get(site) ?? null; }
  catch { return null; }
}

/**
 * Resolve latest date, incomplete_date (GSC only), and settledEnd.
 * Exported for unit tests.
 */
export function resolveSettledEnd(db, haveMeta, site = null) {
  const latest = db.prepare('SELECT max(date) AS d FROM site_daily' + (site ? ' WHERE site = ?' : ''))
    .get(...(site ? [site] : []))?.d ?? null;
  if (!latest || !haveMeta) return { latestDate: latest, settledEnd: latest, incompleteDate: null };
  let incomplete = null;
  try {
    if (site) {
      incomplete = db.prepare('SELECT incomplete_date AS d FROM site_meta WHERE site = ?').get(site)?.d ?? null;
    } else {
      const rows = db.prepare(
        'SELECT incomplete_date AS d, count(*) AS n FROM site_meta WHERE incomplete_date IS NOT NULL GROUP BY d ORDER BY n DESC, d DESC',
      ).all();
      incomplete = rows[0]?.d ?? null;
    }
  } catch {
    incomplete = null; // Bing/GFS site_meta lacks incomplete_date
  }
  const validIncomplete = incomplete && goodDate(incomplete) ? incomplete : null;
  const settledEnd = validIncomplete && validIncomplete <= latest ? addDays(validIncomplete, -1) : latest;
  return { latestDate: latest, settledEnd, incompleteDate: validIncomplete };
}

function coveredDatesSet(db, start, end) {
  if (!start || !end || end < start) return new Set();
  return new Set(db.prepare('SELECT DISTINCT date FROM site_daily WHERE date BETWEEN ? AND ?').all(start, end).map((r) => r.date));
}

function buildSearchSourceData(archive, site, days, cols, globalSettled) {
  if (archive.status !== 'ready') {
    return { inArchive: false, status: archive.status, reason: archive.reason, end: null, incompleteDate: null, data: null, series: {} };
  }
  const span = siteSpan(archive.db, site);
  const meta = metaRow(archive, site);
  if (!span && !meta) {
    return { inArchive: false, status: 'not_configured', reason: 'site_not_in_archive', end: null, incompleteDate: null, data: null, series: {} };
  }
  const siteTime = resolveSettledEnd(archive.db, archive.have.has('site_meta'), site);
  const incompleteDate = siteTime.incompleteDate ?? globalSettled.incompleteDate ?? null;
  let end = globalSettled.settledEnd ?? siteTime.settledEnd ?? null;
  if (end && siteTime.incompleteDate && siteTime.incompleteDate <= end) {
    end = addDays(siteTime.incompleteDate, -1);
  }
  if (!end || !span) {
    return {
      inArchive: true,
      status: 'empty',
      reason: 'no_data',
      end,
      incompleteDate,
      data: {
        latestDate: span?.lastDate ?? null,
        settledEnd: end,
        incompleteDate,
        window: null,
        previousWindow: null,
        clicks: computeWindowDelta({ totalDays: days, unit: 'clicks' }),
        impressions: computeWindowDelta({ totalDays: days, unit: 'impressions' }),
      },
      series: { clicks: [], impressions: [] },
    };
  }
  const curStart = addDays(end, -(days - 1));
  const prevEnd = addDays(curStart, -1);
  const prevStart = addDays(prevEnd, -(days - 1));
  const covered = coveredDatesSet(archive.db, prevStart, end);
  const rowsMap = new Map(
    archive.db.prepare(`SELECT date, ${cols.join(', ')} FROM site_daily WHERE site = ? AND date BETWEEN ? AND ?`)
      .all(site, prevStart, end)
      .map((r) => [r.date, r]),
  );

  const dayValue = (date, field) => {
    if (rowsMap.has(date)) return finiteOrNull(rowsMap.get(date)[field]) ?? 0;
    // Covered archive day after site's first archived day = explicit 0 (GSC omits 0-impression rows)
    if (covered.has(date) && date >= span.firstDate) return 0;
    return null;
  };

  const sumWindow = (from, to, field) => {
    let total = 0;
    let known = 0;
    for (let d = from; d <= to; d = addDays(d, 1)) {
      const v = dayValue(d, field);
      if (v !== null) { total += v; known++; }
    }
    return { total: known > 0 ? total : null, known };
  };

  const curClicks = sumWindow(curStart, end, 'clicks');
  const prevClicks = sumWindow(prevStart, prevEnd, 'clicks');
  const curImp = sumWindow(curStart, end, 'impressions');
  const prevImp = sumWindow(prevStart, prevEnd, 'impressions');

  const clicksSeries = [];
  const impSeries = [];
  for (let d = curStart; d <= end; d = addDays(d, 1)) {
    clicksSeries.push({ date: d, value: dayValue(d, 'clicks') });
    impSeries.push({ date: d, value: dayValue(d, 'impressions') });
  }

  return {
    inArchive: true,
    status: curClicks.known > 0 || curImp.known > 0 ? 'ready' : 'empty',
    reason: null,
    end,
    incompleteDate,
    data: {
      latestDate: span.lastDate,
      settledEnd: end,
      incompleteDate,
      window: { startDate: curStart, endDate: end },
      previousWindow: { startDate: prevStart, endDate: prevEnd },
      clicks: computeWindowDelta({
        current: curClicks.total,
        previous: prevClicks.total,
        coveredDays: curClicks.known,
        previousCoveredDays: prevClicks.known,
        totalDays: days,
        unit: 'clicks',
      }),
      impressions: computeWindowDelta({
        current: curImp.total,
        previous: prevImp.total,
        coveredDays: curImp.known,
        previousCoveredDays: prevImp.known,
        totalDays: days,
        unit: 'impressions',
      }),
    },
    series: {
      clicks: compactSeries(clicksSeries),
      impressions: compactSeries(impSeries),
    },
  };
}

function buildPvuvSourceData(archive, site, days, globalSettled) {
  if (archive.status !== 'ready') {
    return { inArchive: false, status: archive.status, reason: archive.reason, end: null, data: null, series: {} };
  }
  const span = siteSpan(archive.db, site);
  const meta = metaRow(archive, site);
  if (!span && !meta) {
    return { inArchive: false, status: 'not_configured', reason: 'site_not_in_archive', end: null, data: null, series: {} };
  }
  const end = globalSettled.settledEnd ?? span?.lastDate ?? null;
  if (!end || !span) {
    return {
      inArchive: true,
      status: 'empty',
      reason: 'no_data',
      end,
      data: {
        latestDate: span?.lastDate ?? null,
        settledEnd: end,
        window: null,
        previousWindow: null,
        uvDailySum: computeWindowDelta({ totalDays: days, unit: 'uv_daily_sum' }),
        pv: computeWindowDelta({ totalDays: days, unit: 'pv' }),
        sessions: computeWindowDelta({ totalDays: days, unit: 'sessions' }),
      },
      series: { uvDailySum: [] },
    };
  }
  const curStart = addDays(end, -(days - 1));
  const prevEnd = addDays(curStart, -1);
  const prevStart = addDays(prevEnd, -(days - 1));
  const covered = coveredDatesSet(archive.db, prevStart, end);
  const rowsMap = new Map(
    archive.db.prepare('SELECT date, pv, uv, uv_clean, uv_all, sessions FROM site_daily WHERE site = ? AND date BETWEEN ? AND ?')
      .all(site, prevStart, end)
      .map((r) => [r.date, r]),
  );

  const dayVal = (date, col) => {
    if (rowsMap.has(date)) {
      const r = rowsMap.get(date);
      if (col === 'uvDailySum') return finiteOrNull(r.uv_clean) ?? finiteOrNull(r.uv) ?? 0;
      return finiteOrNull(r[col]) ?? 0;
    }
    if (covered.has(date) && date >= span.firstDate) return 0;
    return null;
  };

  const sumWindow = (from, to, col) => {
    let total = 0;
    let known = 0;
    for (let d = from; d <= to; d = addDays(d, 1)) {
      const v = dayVal(d, col);
      if (v !== null) { total += v; known++; }
    }
    return { total: known > 0 ? total : null, known };
  };

  const curUv = sumWindow(curStart, end, 'uvDailySum');
  const prevUv = sumWindow(prevStart, prevEnd, 'uvDailySum');
  const curPv = sumWindow(curStart, end, 'pv');
  const prevPv = sumWindow(prevStart, prevEnd, 'pv');
  const curSess = sumWindow(curStart, end, 'sessions');
  const prevSess = sumWindow(prevStart, prevEnd, 'sessions');

  const uvSeries = [];
  for (let d = curStart; d <= end; d = addDays(d, 1)) {
    uvSeries.push({ date: d, value: dayVal(d, 'uvDailySum') });
  }

  return {
    inArchive: true,
    status: curUv.known > 0 ? 'ready' : 'empty',
    reason: null,
    end,
    data: {
      latestDate: span.lastDate,
      settledEnd: end,
      window: { startDate: curStart, endDate: end },
      previousWindow: { startDate: prevStart, endDate: prevEnd },
      uvDailySum: computeWindowDelta({
        current: curUv.total,
        previous: prevUv.total,
        coveredDays: curUv.known,
        previousCoveredDays: prevUv.known,
        totalDays: days,
        unit: 'uv_daily_sum',
      }),
      pv: computeWindowDelta({
        current: curPv.total,
        previous: prevPv.total,
        coveredDays: curPv.known,
        previousCoveredDays: prevPv.known,
        totalDays: days,
        unit: 'pv',
      }),
      sessions: computeWindowDelta({
        current: curSess.total,
        previous: prevSess.total,
        coveredDays: curSess.known,
        previousCoveredDays: prevSess.known,
        totalDays: days,
        unit: 'sessions',
      }),
      nonDeduplicatedUv: true,
    },
    series: { uvDailySum: compactSeries(uvSeries) },
  };
}

function aggregateMetric(siteRows, source, field, unit, totalDays) {
  let curSum = 0;
  let prevSum = 0;
  let curSites = 0;
  let prevSites = 0;
  let maxCovered = 0;
  let maxPrevCovered = 0;
  for (const row of siteRows) {
    const m = row?.[source]?.[field];
    if (!m) continue;
    if (m.current !== null && m.previous !== null && m.coveredDays > 0 && m.previousCoveredDays > 0) {
      // Only include sites with comparable coverage on both sides for apples-to-apples aggregate
      curSum += m.current;
      prevSum += m.previous;
      curSites++;
      prevSites++;
    }
    if (m.coveredDays > maxCovered) maxCovered = m.coveredDays;
    if (m.previousCoveredDays > maxPrevCovered) maxPrevCovered = m.previousCoveredDays;
  }
  return computeWindowDelta({
    current: curSites > 0 ? curSum : null,
    previous: prevSites > 0 ? prevSum : null,
    coveredDays: maxCovered,
    previousCoveredDays: maxPrevCovered,
    totalDays,
    unit,
  });
}

function siteAlerts(siteRow, missingSources) {
  const alerts = [];
  if (missingSources.includes('google')) {
    alerts.push({ source: 'google', type: 'missing_archive', severity: 'info', label: '缺 GSC 归档' });
  }
  if (missingSources.includes('bing')) {
    alerts.push({ source: 'bing', type: 'missing_archive', severity: 'info', label: '缺 Bing 归档' });
  }
  for (const [src, field, minPrev, label] of [
    ['google', 'clicks', 5, 'Google 点击'],
    ['google', 'impressions', 100, 'Google 曝光'],
    ['bing', 'clicks', 5, 'Bing 点击'],
    ['bing', 'impressions', 100, 'Bing 曝光'],
    ['pvuv', 'uvDailySum', 10, 'PVUV 每日 UV'],
  ]) {
    const m = siteRow[src]?.[field];
    if (!m || m.pct === null || m.previous < minPrev) continue;
    if (m.pct <= -0.3) {
      alerts.push({
        source: src,
        type: `${field}_drop`,
        severity: m.pct <= -0.5 ? 'high' : 'medium',
        pct: m.pct,
        delta: m.delta,
        label: `${label} ${Math.round(m.pct * 100)}%`,
      });
    }
  }
  return alerts;
}

/**
 * Compute full Portfolio Pulse snapshot across all ops-allowlisted sites.
 * Strictly synchronous and read-only.
 */
export function portfolioPulse({ days = 7, env = effectiveWorkspaceEnv() } = {}) {
  const windowDays = clampDays(days);
  const generatedAt = new Date().toISOString();
  const configuredSites = opsSites(env);

  const revenue = { status: 'not_connected', label: '待接入' };
  const basis =
    '所有指标按各自数据源的最近已结算日期（settled end）截断：Google GSC 自动剔除 incomplete_date 及之后的未完成尾日；' +
    'Bing 与 PVUV 独立按各自最新归档日对齐。缺归档或未覆盖日期保留为 null，不计作 0、不生成虚假 -100%。' +
    'Google、Bing、PVUV 单位独立展示，不跨源相加；PVUV 的 uvDailySum 为每日 UV 累加值，非跨天去重人数。收益数据源待接入。';

  if (!configuredSites.length) {
    return {
      status: 'not_configured',
      days: windowDays,
      generatedAt,
      sources: {
        google: { status: 'not_configured', archivedSites: 0, totalSites: 0, latestDate: null, settledEnd: null, incompleteDate: null },
        bing: { status: 'not_configured', archivedSites: 0, totalSites: 0, latestDate: null, settledEnd: null, incompleteDate: null },
        pvuv: { status: 'not_configured', archivedSites: 0, totalSites: 0, latestDate: null, settledEnd: null, incompleteDate: null },
      },
      summary: {
        totalSites: 0,
        activeAlertSites: 0,
        googleClicks: computeWindowDelta({ totalDays: windowDays, unit: 'clicks' }),
        googleImpressions: computeWindowDelta({ totalDays: windowDays, unit: 'impressions' }),
        bingClicks: computeWindowDelta({ totalDays: windowDays, unit: 'clicks' }),
        bingImpressions: computeWindowDelta({ totalDays: windowDays, unit: 'impressions' }),
        pvuvUvDailySum: computeWindowDelta({ totalDays: windowDays, unit: 'uv_daily_sum' }),
        revenue,
      },
      sites: [],
      gainers: { googleClicks: [], googleImpressions: [], bingClicks: [], bingImpressions: [], pvuvUvDailySum: [] },
      decliners: { googleClicks: [], googleImpressions: [], bingClicks: [], bingImpressions: [], pvuvUvDailySum: [] },
      missing: [],
      basis,
    };
  }

  const gsc = openArchive(env, 'gsc', ['site_daily']);
  const bing = openArchive(env, 'bing', ['site_daily']);
  const gfs = openArchive(env, 'gfs', ['site_daily']);

  try {
    const anyReady = gsc.status === 'ready' || bing.status === 'ready' || gfs.status === 'ready';
    if (!anyReady) {
      return {
        status: 'not_configured',
        days: windowDays,
        generatedAt,
        sources: {
          google: { status: gsc.status, reason: gsc.reason, archivedSites: 0, totalSites: configuredSites.length, latestDate: null, settledEnd: null, incompleteDate: null },
          bing: { status: bing.status, reason: bing.reason, archivedSites: 0, totalSites: configuredSites.length, latestDate: null, settledEnd: null, incompleteDate: null },
          pvuv: { status: gfs.status, reason: gfs.reason, archivedSites: 0, totalSites: configuredSites.length, latestDate: null, settledEnd: null, incompleteDate: null },
        },
        summary: {
          totalSites: configuredSites.length,
          activeAlertSites: 0,
          googleClicks: computeWindowDelta({ totalDays: windowDays, unit: 'clicks' }),
          googleImpressions: computeWindowDelta({ totalDays: windowDays, unit: 'impressions' }),
          bingClicks: computeWindowDelta({ totalDays: windowDays, unit: 'clicks' }),
          bingImpressions: computeWindowDelta({ totalDays: windowDays, unit: 'impressions' }),
          pvuvUvDailySum: computeWindowDelta({ totalDays: windowDays, unit: 'uv_daily_sum' }),
          revenue,
        },
        sites: configuredSites.map((s) => ({
          engineId: s.engineId,
          siteId: s.siteId,
          domain: s.domain,
          label: s.label,
          google: null,
          bing: null,
          pvuv: null,
          missingSources: ['google', 'bing', 'pvuv'],
          alerts: [],
          series: { googleClicks: [], googleImpressions: [], bingClicks: [], bingImpressions: [], pvuvUvDailySum: [] },
        })),
        gainers: { googleClicks: [], googleImpressions: [], bingClicks: [], bingImpressions: [], pvuvUvDailySum: [] },
        decliners: { googleClicks: [], googleImpressions: [], bingClicks: [], bingImpressions: [], pvuvUvDailySum: [] },
        missing: configuredSites.map((s) => ({
          engineId: s.engineId,
          siteId: s.siteId,
          domain: s.domain,
          label: s.label,
          missingSources: ['google', 'bing'],
          note: '缺归档 ≠ 零曝光',
        })),
        basis,
      };
    }

    const gscGlobal = gsc.status === 'ready' ? resolveSettledEnd(gsc.db, gsc.have.has('site_meta')) : { latestDate: null, settledEnd: null, incompleteDate: null };
    const bingGlobal = bing.status === 'ready' ? resolveSettledEnd(bing.db, bing.have.has('site_meta')) : { latestDate: null, settledEnd: null, incompleteDate: null };
    const gfsGlobal = gfs.status === 'ready' ? resolveSettledEnd(gfs.db, gfs.have.has('site_meta')) : { latestDate: null, settledEnd: null, incompleteDate: null };

    let gscCount = 0;
    let bingCount = 0;
    let gfsCount = 0;
    let anyData = false;
    const missing = [];

    const sites = configuredSites.map((s) => {
      const g = buildSearchSourceData(gsc, s.domain, windowDays, ['clicks', 'impressions'], gscGlobal);
      const b = buildSearchSourceData(bing, s.domain, windowDays, ['clicks', 'impressions'], bingGlobal);
      const p = buildPvuvSourceData(gfs, s.domain, windowDays, gfsGlobal);

      if (g.inArchive) gscCount++;
      if (b.inArchive) bingCount++;
      if (p.inArchive) gfsCount++;
      if (g.status === 'ready' || b.status === 'ready' || p.status === 'ready') anyData = true;

      const missingSources = [];
      if (!g.inArchive) missingSources.push('google');
      if (!b.inArchive) missingSources.push('bing');
      if (!p.inArchive) missingSources.push('pvuv');

      const searchMissing = missingSources.filter((src) => src === 'google' || src === 'bing');
      if (searchMissing.length) {
        missing.push({
          engineId: s.engineId,
          siteId: s.siteId,
          domain: s.domain,
          label: s.label,
          missingSources: searchMissing,
          note: '缺归档 ≠ 零曝光',
        });
      }

      const row = {
        engineId: s.engineId,
        siteId: s.siteId,
        domain: s.domain,
        label: s.label,
        google: g.data,
        bing: b.data,
        pvuv: p.data,
        missingSources,
        series: {
          googleClicks: g.series.clicks ?? [],
          googleImpressions: g.series.impressions ?? [],
          bingClicks: b.series.clicks ?? [],
          bingImpressions: b.series.impressions ?? [],
          pvuvUvDailySum: p.series.uvDailySum ?? [],
        },
      };
      row.alerts = siteAlerts(row, missingSources);
      return row;
    });

    const activeAlertSites = sites.filter((s) => s.alerts.some((a) => a.severity === 'high' || a.severity === 'medium')).length;
    const { gainers, decliners } = rankChanges(sites, { limit: 10 });

    return {
      status: anyData ? 'ready' : 'empty',
      days: windowDays,
      generatedAt,
      sources: {
        google: {
          status: gsc.status,
          ...(gsc.reason ? { reason: gsc.reason } : {}),
          archivedSites: gscCount,
          totalSites: configuredSites.length,
          latestDate: gscGlobal.latestDate,
          settledEnd: gscGlobal.settledEnd,
          incompleteDate: gscGlobal.incompleteDate,
        },
        bing: {
          status: bing.status,
          ...(bing.reason ? { reason: bing.reason } : {}),
          archivedSites: bingCount,
          totalSites: configuredSites.length,
          latestDate: bingGlobal.latestDate,
          settledEnd: bingGlobal.settledEnd,
          incompleteDate: null,
        },
        pvuv: {
          status: gfs.status,
          ...(gfs.reason ? { reason: gfs.reason } : {}),
          archivedSites: gfsCount,
          totalSites: configuredSites.length,
          latestDate: gfsGlobal.latestDate,
          settledEnd: gfsGlobal.settledEnd,
          incompleteDate: null,
        },
      },
      summary: {
        totalSites: configuredSites.length,
        activeAlertSites,
        googleClicks: aggregateMetric(sites, 'google', 'clicks', 'clicks', windowDays),
        googleImpressions: aggregateMetric(sites, 'google', 'impressions', 'impressions', windowDays),
        bingClicks: aggregateMetric(sites, 'bing', 'clicks', 'clicks', windowDays),
        bingImpressions: aggregateMetric(sites, 'bing', 'impressions', 'impressions', windowDays),
        pvuvUvDailySum: aggregateMetric(sites, 'pvuv', 'uvDailySum', 'uv_daily_sum', windowDays),
        revenue,
      },
      sites,
      gainers,
      decliners,
      missing,
      basis,
    };
  } finally {
    try { gsc.db?.close(); } catch { /* ignore */ }
    try { bing.db?.close(); } catch { /* ignore */ }
    try { gfs.db?.close(); } catch { /* ignore */ }
  }
}
