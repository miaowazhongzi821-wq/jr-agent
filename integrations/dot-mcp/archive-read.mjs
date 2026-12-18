// Archive-backed reads for the MCP: GSC / Bing / GFS-PVUV daily archives
// (data/archive/{gsc,bing,gfs}.sqlite, written by connectors/*-archive.mjs).
// This replaces the old single-site pilot reads for read_site_snapshot, so a
// site that is readable in the overview (18/19 in GSC+Bing, 19/19 in GFS)
// no longer reports bing/gfs/pvuv as not_configured. Read-only, no network,
// no credentials. Missing archive / site-not-in-archive / no rows in window /
// authentic zero stay distinct, mirroring snapshot.mjs source states.
import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { opsSites } from './ops-ledger.mjs';
import { effectiveWorkspaceEnv } from './workspace-settings.mjs';

const DAY = 86_400_000;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const HOST = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/i;
export const PILOT_SITE = 'irmaacalc.xyz';

const ms = d => Date.parse(d + 'T00:00:00Z');
const addDays = (d, n) => new Date(ms(d) + n * DAY).toISOString().slice(0, 10);
const goodDate = d => typeof d === 'string' && DATE.test(d) && Number.isFinite(ms(d)) && addDays(d, 0) === d;
const daysBetween = (a, b) => Math.round((ms(b) - ms(a)) / DAY);
const num = v => (Number.isFinite(v) ? v : null);
const round = (v, n = 4) => (v === null || v === undefined ? null : Math.round(v * 10 ** n) / 10 ** n);

/** Domains the data tools may read: the ops allowlist plus the historical pilot site. */
export function archiveAllowedSites(env = effectiveWorkspaceEnv()) {
  return [...new Set([...opsSites(env).map(s => s.domain), PILOT_SITE])];
}
function requireSite(site, env) {
  const domain = String(site ?? '').toLowerCase();
  if (!HOST.test(domain) || !archiveAllowedSites(env).includes(domain)) {
    throw new Error('Site is outside the authorized ops allowlist.');
  }
  return domain;
}

// Same resolution as src/connect-files.mjs: env override, then a pre-existing
// legacy archive (only outside test/demo mode), then inf-agent's own archive.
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

function openArchive(env, kind, tables) {
  const file = archiveFile(env, kind);
  if (!file || !existsSync(file)) return { status: 'not_configured', reason: 'archive_missing' };
  let db;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    db.exec('PRAGMA busy_timeout=3000; PRAGMA trusted_schema=OFF');
    const have = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(r => r.name));
    if (!tables.every(t => have.has(t))) { db.close(); return { status: 'error', reason: 'archive_unavailable' }; }
    return { status: 'ready', db, have };
  } catch {
    try { db?.close(); } catch { /* already closed */ }
    return { status: 'error', reason: 'archive_unavailable' };
  }
}
function withArchives(env, fn) {
  const opened = {
    gsc: openArchive(env, 'gsc', ['site_daily']),
    bing: openArchive(env, 'bing', ['site_daily']),
    gfs: openArchive(env, 'gfs', ['site_daily']),
  };
  try { return fn(opened); }
  finally { for (const a of Object.values(opened)) try { a.db?.close(); } catch { /* ignore */ } }
}
const sourceState = a => ({ status: a.status, ...(a.status === 'ready' ? {} : { reason: a.reason }) });

function siteSpan(db, site) {
  const r = db.prepare('SELECT min(date) AS first, max(date) AS last, count(*) AS days FROM site_daily WHERE site = ?').get(site);
  return r?.days ? { firstDate: r.first, lastDate: r.last, archivedDays: r.days } : null;
}
function metaRow(a, site) {
  if (!a.have.has('site_meta')) return null;
  try { return a.db.prepare('SELECT * FROM site_meta WHERE site = ?').get(site) ?? null; } catch { return null; }
}
// GSC rows after incomplete_date are still being backfilled; comparisons and
// alerts must end the day before it or unfinished data looks like a drop.
function settledEnd(a, site) {
  const latest = a.db.prepare('SELECT max(date) AS d FROM site_daily' + (site ? ' WHERE site = ?' : ''))
    .get(...(site ? [site] : []))?.d ?? null;
  if (!latest || !a.have.has('site_meta')) return latest;
  let incomplete = null;
  try {
    if (site) incomplete = metaRow(a, site)?.incomplete_date ?? null;
    else {
      const rows = a.db.prepare('SELECT incomplete_date AS d, count(*) AS n FROM site_meta WHERE incomplete_date IS NOT NULL GROUP BY d ORDER BY n DESC, d DESC').all();
      incomplete = rows[0]?.d ?? null;
    }
  } catch { incomplete = null; } // Bing/GFS site_meta has no incomplete_date column
  return incomplete && goodDate(incomplete) && incomplete <= latest ? addDays(incomplete, -1) : latest;
}

function searchWindow(a, site, start, end, { position = false } = {}) {
  const rows = a.db.prepare(`SELECT date, clicks, impressions${position ? ', position' : ''} FROM site_daily
    WHERE site = ? AND date BETWEEN ? AND ? ORDER BY date`).all(site, start, end);
  const clicks = rows.reduce((n, r) => n + (r.clicks ?? 0), 0);
  const impressions = rows.reduce((n, r) => n + (r.impressions ?? 0), 0);
  const pw = position ? rows.reduce((n, r) => n + (r.position && r.impressions ? r.position * r.impressions : 0), 0) : null;
  return {
    rows,
    total: rows.length ? {
      clicks, impressions,
      ctr: impressions ? round(clicks / impressions) : null,
      position: position && impressions ? round(pw / impressions, 2) : null,
    } : null,
    coverage: { archivedDays: rows.length, requestedDays: daysBetween(start, end) + 1 },
    measured: rows.length ? { startDate: rows[0].date, endDate: rows.at(-1).date } : null,
  };
}
const topRows = rows => rows.map(r => ({
  key: r.key, clicks: r.clicks ?? 0, impressions: r.impressions ?? 0,
  ctr: r.impressions ? round((r.clicks ?? 0) / r.impressions) : null,
  position: num(r.position) ? round(r.position, 2) : null,
}));

function googleSource(a, site, start, end) {
  if (a.status !== 'ready') return sourceState(a);
  const span = siteSpan(a.db, site);
  const meta = metaRow(a, site);
  if (!span && !meta) return { status: 'not_configured', reason: 'site_not_in_archive' };
  const w = searchWindow(a, site, start, end, { position: true });
  const base = {
    source: 'gsc-archive', latestDate: span?.lastDate ?? null, firstDate: span?.firstDate ?? null,
    incompleteFrom: meta?.incomplete_date ?? null, coverage: w.coverage, measured: w.measured,
  };
  if (!w.total) return { status: 'empty', reason: 'no_data', data: { ...base, total: null, topQueries: [], topPages: [] } };
  const dim = d => a.have.has('dim_daily') ? topRows(a.db.prepare(
    `SELECT key, sum(clicks) AS clicks, sum(impressions) AS impressions,
       CASE WHEN sum(impressions) > 0 THEN sum(position * impressions) / sum(impressions) END AS position
     FROM dim_daily WHERE site = ? AND dim = ? AND date BETWEEN ? AND ?
     GROUP BY key ORDER BY impressions DESC, clicks DESC LIMIT 8`).all(site, d, start, end)) : [];
  return { status: 'ready', data: { ...base, total: w.total, topQueries: dim('query'), topPages: dim('page') } };
}

// Bing query/page stats are whole weeks (week = first day, Fri–Thu). Include
// weeks with >=4 days in the window, else any overlapping week (src/bing.mjs).
function bingWeeks(a, site, start, end) {
  if (!a.have.has('weekly')) return null;
  const pick = (lo, hi) => a.db.prepare(
    'SELECT min(week) AS lo, max(week) AS hi, count(DISTINCT week) AS n FROM weekly WHERE site = ? AND week BETWEEN ? AND ?')
    .get(site, lo, hi);
  for (const [lo, hi] of [[addDays(start, -3), addDays(end, -3)], [addDays(start, -6), end]]) {
    const r = pick(lo, hi);
    if (r?.n) return { lo: r.lo, hi: r.hi, weeks: r.n, keywordWindow: { startDate: r.lo, endDate: addDays(r.hi, 6) } };
  }
  return null;
}
function bingSource(a, site, start, end) {
  if (a.status !== 'ready') return sourceState(a);
  const span = siteSpan(a.db, site);
  const meta = metaRow(a, site);
  if (!span && !meta) return { status: 'not_configured', reason: 'site_not_in_archive' };
  const w = searchWindow(a, site, start, end);
  const weeks = bingWeeks(a, site, start, end);
  const dim = d => weeks ? topRows(a.db.prepare(
    `SELECT key, sum(clicks) AS clicks, sum(impressions) AS impressions,
       CASE WHEN sum(impressions) > 0 THEN sum(position * impressions) / sum(impressions) END AS position
     FROM weekly WHERE site = ? AND dim = ? AND week BETWEEN ? AND ?
     GROUP BY key ORDER BY impressions DESC, clicks DESC LIMIT 8`).all(site, d, weeks.lo, weeks.hi)) : [];
  const base = {
    source: 'bing-archive', latestDate: span?.lastDate ?? null, firstDate: span?.firstDate ?? null,
    coverage: w.coverage, measured: w.measured,
    keywordWindow: weeks?.keywordWindow ?? null, keywordGranularity: 'weekly',
    trafficScope: 'all Bing verticals, not Web-only',
  };
  if (!w.total && !weeks) return { status: 'empty', reason: 'no_data', data: { ...base, total: null, topQueries: [], topPages: [] } };
  return { status: 'ready', data: { ...base, total: w.total, topQueries: dim('query'), topPages: dim('page') } };
}

const PVUV_NOTE = 'pv=page views; uv=filtered visitors; uvClean=clean visitors (bots/QA excluded); ' +
  'uvAll=all visitors incl. bots; sessions=visits. Daily uv values are per-day uniques: do not sum uv across days into a period unique count.';
function gfsSources(a, site, start, end) {
  if (a.status !== 'ready') return { gfs: sourceState(a), pvuv: sourceState(a) };
  const span = siteSpan(a.db, site);
  const meta = metaRow(a, site);
  if (!span && !meta) {
    const missing = { status: 'not_configured', reason: 'site_not_in_archive' };
    return { gfs: missing, pvuv: { ...missing } };
  }
  const gfs = { status: 'ready', data: {
    source: 'gfs-archive', engineId: meta?.engine_id ?? null, gfsSiteId: meta?.gfs_site_id ?? null,
    fetchedAt: meta?.fetched_at ?? null, archiveError: Boolean(meta?.error),
    firstDate: span?.firstDate ?? null, latestDate: span?.lastDate ?? null,
  } };
  const rows = a.db.prepare(`SELECT date, pv, uv, uv_clean, uv_all, sessions FROM site_daily
    WHERE site = ? AND date BETWEEN ? AND ? ORDER BY date`).all(site, start, end);
  const sum = k => rows.reduce((n, r) => n + (r[k] ?? 0), 0);
  const base = {
    source: 'gfs-archive', latestDate: span?.lastDate ?? null,
    coverage: { archivedDays: rows.length, requestedDays: daysBetween(start, end) + 1 },
    measured: rows.length ? { startDate: rows[0].date, endDate: rows.at(-1).date } : null,
    definitions: PVUV_NOTE,
  };
  const pvuv = rows.length
    ? { status: 'ready', data: { ...base, pv: sum('pv'), uv: sum('uv'), uvClean: sum('uv_clean'), uvAll: sum('uv_all'), sessions: sum('sessions') } }
    : { status: 'empty', reason: 'no_data', data: { ...base, pv: null, uv: null, uvClean: null, uvAll: null, sessions: null } };
  return { gfs, pvuv };
}

function opportunityRows(a, sites, start, end, minImpressions) {
  const out = [];
  if (a.gsc.status === 'ready' && a.gsc.have.has('query_page_daily') && sites.length) {
    const marks = sites.map(() => '?').join(',');
    for (const r of a.gsc.db.prepare(
      `SELECT site, query, page, sum(clicks) AS clicks, sum(impressions) AS impressions,
         sum(position * impressions) / sum(impressions) AS position
       FROM query_page_daily WHERE site IN (${marks}) AND date BETWEEN ? AND ?
       GROUP BY site, query, page HAVING impressions >= ? AND position BETWEEN 4 AND 30
       ORDER BY impressions DESC LIMIT 500`).all(...sites, start, end, minImpressions)) {
      out.push({ site: r.site, source: 'google', query: r.query, page: r.page, clicks: r.clicks ?? 0,
        impressions: r.impressions, ctr: round((r.clicks ?? 0) / r.impressions), position: round(r.position, 2) });
    }
  }
  if (a.bing.status === 'ready' && a.bing.have.has('weekly')) {
    for (const site of sites) {
      const weeks = bingWeeks(a.bing, site, start, end);
      if (!weeks) continue;
      for (const r of a.bing.db.prepare(
        `SELECT key AS query, sum(clicks) AS clicks, sum(impressions) AS impressions,
           CASE WHEN sum(impressions) > 0 THEN sum(position * impressions) / sum(impressions) END AS position
         FROM weekly WHERE site = ? AND dim = 'query' AND week BETWEEN ? AND ?
         GROUP BY key HAVING impressions >= ? AND position BETWEEN 4 AND 30
         ORDER BY impressions DESC LIMIT 200`).all(site, weeks.lo, weeks.hi, minImpressions)) {
        out.push({ site, source: 'bing', query: r.query, page: null, clicks: r.clicks ?? 0,
          impressions: r.impressions, ctr: round((r.clicks ?? 0) / r.impressions), position: round(r.position, 2) });
      }
    }
  }
  for (const r of out) r.kind = r.position <= 10 && r.ctr < 0.02 ? 'ctr' : 'rank';
  return out.sort((x, y) => y.impressions - x.impressions || x.position - y.position);
}
const OPP_BASIS = 'position 4–30 and impressions >= min_impressions in window; kind=ctr when position <=10 but CTR <2% ' +
  '(title/snippet fix), else kind=rank (push into top 10). Google rows are query+page; Bing rows are weekly query stats without page.';

/** read_site_snapshot: one allowlisted site, explicit window, all four sources from archives. */
export function readArchiveSnapshot({ site, start_date, end_date } = {}, { env = effectiveWorkspaceEnv() } = {}) {
  const domain = requireSite(site, env);
  if (!goodDate(start_date) || !goodDate(end_date) || end_date < start_date || daysBetween(start_date, end_date) >= 90) {
    throw Object.assign(new Error('填写真实日期，范围为 1 至 90 天。'), { status: 400 });
  }
  return withArchives(env, a => {
    const google = googleSource(a.gsc, domain, start_date, end_date);
    const bing = bingSource(a.bing, domain, start_date, end_date);
    const { gfs, pvuv } = gfsSources(a.gfs, domain, start_date, end_date);
    const opportunities = opportunityRows(a, [domain], start_date, end_date, 8).slice(0, 30);
    return {
      site: domain, window: { startDate: start_date, endDate: end_date },
      sources: { google, bing, gfs, pvuv },
      analysis: { opportunities, basis: OPP_BASIS },
    };
  });
}

/** list_opportunities: cross-site (or one site) opportunity queries from GSC+Bing archives. */
export function listOpportunities({ site, days = 28, limit = 50, min_impressions = 8 } = {}, { env = effectiveWorkspaceEnv() } = {}) {
  if (!Number.isInteger(days) || days < 7 || days > 90) throw new Error('days must be an integer between 7 and 90.');
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new Error('limit must be an integer between 1 and 200.');
  if (!Number.isInteger(min_impressions) || min_impressions < 1 || min_impressions > 10000) throw new Error('min_impressions must be a positive integer.');
  const sites = site ? [requireSite(site, env)] : archiveAllowedSites(env);
  return withArchives(env, a => {
    const ends = [a.gsc.status === 'ready' ? settledEnd(a.gsc) : null,
      a.bing.status === 'ready' ? settledEnd(a.bing) : null].filter(Boolean).sort();
    const end = ends.at(-1) ?? null;
    if (!end) {
      return { status: a.gsc.status === 'not_configured' && a.bing.status === 'not_configured' ? 'not_configured' : 'error',
        window: null, sites, sources: { google: sourceState(a.gsc), bing: sourceState(a.bing) }, opportunities: [], basis: OPP_BASIS };
    }
    const start = addDays(end, -(days - 1));
    const all = opportunityRows(a, sites, start, end, min_impressions);
    return {
      status: 'ready', window: { startDate: start, endDate: end, days }, sites,
      sources: { google: sourceState(a.gsc), bing: sourceState(a.bing) },
      total: all.length, opportunities: all.slice(0, limit), basis: OPP_BASIS,
    };
  });
}

/** read_site_series: daily rows aligned across GSC / Bing / GFS PVUV archives. */
export function readSiteSeries({ site, days = 28, end_date } = {}, { env = effectiveWorkspaceEnv() } = {}) {
  const domain = requireSite(site, env);
  if (!Number.isInteger(days) || days < 1 || days > 90) throw new Error('days must be an integer between 1 and 90.');
  if (end_date !== undefined && !goodDate(end_date)) throw new Error('end_date must be a real YYYY-MM-DD date.');
  return withArchives(env, a => {
    const spans = {
      google: a.gsc.status === 'ready' ? siteSpan(a.gsc.db, domain) : null,
      bing: a.bing.status === 'ready' ? siteSpan(a.bing.db, domain) : null,
      pvuv: a.gfs.status === 'ready' ? siteSpan(a.gfs.db, domain) : null,
    };
    const latest = [spans.google?.lastDate, spans.bing?.lastDate, spans.pvuv?.lastDate].filter(Boolean).sort().at(-1) ?? null;
    const end = end_date ?? latest;
    const sourceInfo = (archive, span) => archive.status !== 'ready' ? sourceState(archive)
      : !span && !metaRow(archive, domain) ? { status: 'not_configured', reason: 'site_not_in_archive' }
      : { status: 'ready', firstDate: span?.firstDate ?? null, latestDate: span?.lastDate ?? null };
    const sources = { google: sourceInfo(a.gsc, spans.google), bing: sourceInfo(a.bing, spans.bing), pvuv: sourceInfo(a.gfs, spans.pvuv) };
    if (!end) return { site: domain, status: 'not_configured', window: null, sources, rows: [], totals: null };
    const start = addDays(end, -(days - 1));
    const byDate = (archive, sql) => archive.status === 'ready'
      ? new Map(archive.db.prepare(sql).all(domain, start, end).map(r => [r.date, r])) : new Map();
    const gsc = byDate(a.gsc, 'SELECT date, clicks, impressions, position FROM site_daily WHERE site = ? AND date BETWEEN ? AND ?');
    const bing = byDate(a.bing, 'SELECT date, clicks, impressions FROM site_daily WHERE site = ? AND date BETWEEN ? AND ?');
    const pvuv = byDate(a.gfs, 'SELECT date, pv, uv, uv_clean, uv_all, sessions FROM site_daily WHERE site = ? AND date BETWEEN ? AND ?');
    const incompleteFrom = a.gsc.status === 'ready' ? metaRow(a.gsc, domain)?.incomplete_date ?? null : null;
    const search = r => r ? { clicks: r.clicks ?? 0, impressions: r.impressions ?? 0,
      ctr: r.impressions ? round((r.clicks ?? 0) / r.impressions) : null,
      position: num(r.position) ? round(r.position, 2) : null } : null;
    const rows = Array.from({ length: days }, (_, i) => {
      const date = addDays(start, i);
      const p = pvuv.get(date);
      return {
        date, google: search(gsc.get(date)), bing: search(bing.get(date)),
        pvuv: p ? { pv: p.pv, uv: p.uv, uvClean: p.uv_clean, uvAll: p.uv_all, sessions: p.sessions } : null,
        ...(incompleteFrom && date >= incompleteFrom ? { googleIncomplete: true } : {}),
      };
    });
    for (const [name, map] of [['google', gsc], ['bing', bing], ['pvuv', pvuv]]) {
      if (sources[name].status === 'ready') sources[name].coverage = { archivedDays: map.size, requestedDays: days };
    }
    const totals = {
      google: a.gsc.status === 'ready' ? searchWindow(a.gsc, domain, start, end, { position: true }).total : null,
      bing: a.bing.status === 'ready' ? searchWindow(a.bing, domain, start, end).total : null,
      pvuv: pvuv.size ? { pv: [...pvuv.values()].reduce((n, r) => n + (r.pv ?? 0), 0),
        uvClean: [...pvuv.values()].reduce((n, r) => n + (r.uv_clean ?? 0), 0),
        sessions: [...pvuv.values()].reduce((n, r) => n + (r.sessions ?? 0), 0) } : null,
    };
    return {
      site: domain, status: 'ready', window: { startDate: start, endDate: end, days }, sources, rows, totals,
      basis: 'null = no archived row that day (outside archive span, not yet synced, or a zero-impression day GSC does not return); ' +
        'explicit zero rows stay zero. googleIncomplete days are still being backfilled by GSC. ' + PVUV_NOTE,
    };
  });
}

// ---- alerts ---------------------------------------------------------------
// Computed fresh from the archives on every read (no stored alert rows to go
// stale). Windows end at each source's settled latest day, so GSC's
// incomplete tail never reads as a drop.
function alertForSource(a, source, site) {
  if (a.status !== 'ready') return [];
  const span = siteSpan(a.db, site);
  const meta = metaRow(a, site);
  if (!span && !meta) {
    return [{ site, source, type: 'source_not_in_archive', severity: 'high',
      detail: `${site} is not in the ${source} archive (not added/verified there, or never synced).` }];
  }
  const end = settledEnd(a, site) ?? span?.lastDate;
  if (!end || !span) {
    return [{ site, source, type: 'no_impressions_in_archive', severity: 'medium',
      detail: `${site} is registered in the ${source} archive but has no daily rows yet.` }];
  }
  const alerts = [];
  // Days the archive as a whole covers: a missing site row on a covered day is
  // a zero day (GSC omits zero-impression days), on an uncovered day unknown.
  const covered = new Set(a.db.prepare('SELECT DISTINCT date FROM site_daily WHERE date BETWEEN ? AND ?')
    .all(addDays(end, -41), end).map(r => r.date));
  const rows = new Map(a.db.prepare('SELECT date, clicks, impressions FROM site_daily WHERE site = ? AND date BETWEEN ? AND ?')
    .all(site, addDays(end, -41), end).map(r => [r.date, r]));
  const value = (date, key) => rows.has(date) ? (rows.get(date)[key] ?? 0)
    : covered.has(date) && date >= span.firstDate ? 0 : null;
  const sumWindow = (from, to, key) => {
    let total = 0, known = 0;
    for (let d = from; d <= to; d = addDays(d, 1)) {
      const v = value(d, key);
      if (v !== null) { total += v; known++; }
    }
    return { total, known, days: daysBetween(from, to) + 1 };
  };
  // Click / impression drop: last 7 settled days vs the 7 before.
  const cur = { from: addDays(end, -6), to: end }, prev = { from: addDays(end, -13), to: addDays(end, -7) };
  for (const [key, type, minPrev] of [['clicks', 'clicks_drop_7d', 5], ['impressions', 'impressions_drop_7d', 100]]) {
    const c = sumWindow(cur.from, cur.to, key), p = sumWindow(prev.from, prev.to, key);
    if (p.total >= minPrev && c.known >= 5 && p.known >= 5 && c.total <= p.total * 0.7) {
      alerts.push({ site, source, type, severity: c.total <= p.total * 0.5 ? 'high' : 'medium',
        window: cur, previousWindow: prev, current: c.total, previous: p.total,
        changePct: round((c.total - p.total) / p.total),
        detail: `${source} ${key} fell ${Math.round((1 - c.total / p.total) * 100)}% week over week (${p.total} -> ${c.total}, settled through ${end}).` });
    }
  }
  // Trailing zero-impression streak after having impressions (e.g. a site
  // dropping out of Bing). Unknown days break the streak.
  let streak = 0;
  for (let d = end; ; d = addDays(d, -1)) {
    if (value(d, 'impressions') !== 0) break;
    streak++;
    if (streak > 60) break;
  }
  if (streak >= 3) {
    const since = addDays(end, -(streak - 1));
    const prior = sumWindow(addDays(since, -14), addDays(since, -1), 'impressions');
    if (prior.total > 0) {
      alerts.push({ site, source, type: 'zero_impressions', severity: streak >= 7 ? 'high' : 'medium',
        streakDays: streak, since, through: end, priorImpressions14d: prior.total,
        detail: `${source} impressions have been 0 for ${streak} settled days since ${since} (prior 14d had ${prior.total}); check indexing/sitemap in ${source}.` });
    } else if (daysBetween(span.firstDate, end) >= 27) {
      alerts.push({ site, source, type: 'no_impressions_in_archive', severity: 'medium',
        streakDays: streak, since, through: end,
        detail: `${source} has recorded no impressions for ${site} in the archived span through ${end}; check whether it is indexed there.` });
    }
  }
  return alerts;
}

/** Alerts for the given domains (default: ops allowlist). Never throws on a missing archive. */
export function computeAlerts(domains, { env = effectiveWorkspaceEnv() } = {}) {
  const sites = (domains?.length ? domains : archiveAllowedSites(env))
    .map(d => String(d).toLowerCase()).filter(d => HOST.test(d));
  try {
    return withArchives(env, a => {
      const alerts = sites.flatMap(site => [
        ...alertForSource(a.gsc, 'google', site),
        ...alertForSource(a.bing, 'bing', site),
      ]);
      const order = { high: 0, medium: 1 };
      alerts.sort((x, y) => order[x.severity] - order[y.severity] || x.site.localeCompare(y.site) || x.type.localeCompare(y.type));
      return {
        alerts,
        alertSources: { google: sourceState(a.gsc), bing: sourceState(a.bing) },
        alertBasis: 'last 7 settled days vs previous 7 (clicks drop >=30% with previous >=5; impressions drop >=30% with previous >=100); ' +
          'zero impressions >=3 settled days after having impressions; site missing from a source archive. ' +
          'GSC incomplete tail excluded. Computed from archives at read time, not stored.',
      };
    });
  } catch {
    return { alerts: [], alertSources: { google: { status: 'error', reason: 'archive_unavailable' }, bing: { status: 'error', reason: 'archive_unavailable' } }, alertBasis: null };
  }
}

/** list_alerts tool payload. */
export function listAlerts({ site } = {}, { env = effectiveWorkspaceEnv() } = {}) {
  const domains = site ? [requireSite(site, env)] : archiveAllowedSites(env);
  const { alerts, alertSources, alertBasis } = computeAlerts(domains, { env });
  return { status: 'ready', sites: domains, alerts, sources: alertSources, basis: alertBasis };
}
