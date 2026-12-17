// Read-only Bing Webmaster search reports for the Dot adapter. Never starts the
// archive job or writes a key. Bing's site series is daily and all-vertical;
// query statistics describe whole weeks, not an exact daily query/page join.
import { bingSite, bingTable } from '../../src/bing.mjs';
import { apiBase, createClient, readKey, dayOf, pickSites } from '../../connectors/bing-archive.mjs';
import { registrySite } from '../../src/registry.mjs';

const DAY = 86400000;
const Q_LIMIT = 500;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const DOMAIN = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const ms = d => Date.parse(d + 'T00:00:00Z');
const add = (d, n) => new Date(ms(d) + n * DAY).toISOString().slice(0, 10);
const numeric = v => Number.isFinite(v) && v >= 0 ? v : null;
const cleanPos = v => Number.isFinite(v) && v > 0 ? v : null;
const goodDate = d => typeof d === 'string' && DATE.test(d) && Number.isFinite(ms(d)) && add(d, 0) === d;
function exportDate(d) {
  if (goodDate(d)) return d;
  try { const date = dayOf(d); return goodDate(date) ? date : null; } catch (_) { return null; }
}
function countTotal(rows) {
  if (!rows.length) return null;
  const clicks = rows.reduce((n, a) => n + a.clicks, 0);
  const impressions = rows.reduce((n, a) => n + a.impressions, 0);
  return { clicks, impressions, ctr: impressions > 0 ? clicks / impressions : null, position: null };
}
const validDaily = ({ clicks, impressions }) => numeric(clicks) !== null && numeric(impressions) !== null;
const span = (startDate, endDate) => ({ startDate, endDate });
function result(base, impl = {}) {
  return {
    ...base, total: null, queries: [], source: null, status: 'unavailable', reason: null,
    measured: null, dailyRows: 0, keywordWindow: null, visibleQueries: 0, queriesTruncated: false,
    provider: 'Bing Webmaster Tools',
    trafficScope: 'all Bing verticals, not Web-only',
    queryGranularity: 'weekly',
    ...impl,
  };
}
function withRows(base, source, daily, keywordWindow, queries, queryCount, latest, reason = null) {
  const sorted = daily.slice().sort((a,b) => a.date.localeCompare(b.date));
  const measured = sorted.length ? span(sorted[0].date, sorted.at(-1).date) : null;
  const status = reason === 'bing_endpoint_failed' ? (measured || queries.length ? 'partial' : 'unavailable') : !measured ? (queries.length ? 'partial' : 'no_data') :
    measured.startDate === base.requested.startDate && measured.endDate === base.requested.endDate &&
    sorted.length === (ms(measured.endDate) - ms(measured.startDate)) / DAY + 1 ? 'ok' : 'partial';
  return result(base, { source, status, reason, latest, measured, dailyRows: sorted.length, total: countTotal(sorted),
    keywordWindow, queries, visibleQueries: queryCount, queriesTruncated: queryCount > queries.length });
}

function nativeReport(base, report, table) {
  const daily = (report.series || []).filter(r => r.t >= base.requested.startDate &&
    r.t <= base.requested.endDate && r.t >= report.first_date && r.t <= report.last_date && validDaily(r))
    .map(r => ({ date: r.t, clicks: r.clicks, impressions: r.impressions }));
  const queries = (table?.rows || []).filter(r => typeof r.key === 'string' && r.key && validDaily(r))
    .map(r => ({ query: r.key, page: null, clicks: r.clicks, impressions: r.impressions, position: cleanPos(r.position) }));
  const weeks = table?.weeks;
  const info = weeks && queries.length ? { ...span(weeks.from, weeks.to), weeks: weeks.n, wholeWeeks: true } : null;
  return withRows(base, 'bing-archive', daily, info, queries, table?.total ?? queries.length, report.last_date,
    report.error ? 'archive_refresh_reported_error' : null);
}

// The same week inclusion rule as src/bing.mjs: prefer >=4 overlapping
// days, otherwise any overlapping week. Query date labels close the prior week.
function weeklyQueries(rows, start, end) {
  const keyed = new Map();
  for (const row of rows || []) {
    const date = exportDate(row.Date);
    const query = typeof row.Query === 'string' ? row.Query : '';
    if (!date || !query || numeric(row.Clicks) === null || numeric(row.Impressions) === null) continue;
    const week = add(date, -7);
    if (!keyed.has(week)) keyed.set(week, new Map());
    // Mirror weekly archive's primary-key semantics if the API repeats a row.
    keyed.get(week).set(query, row);
  }
  const all = [...keyed.keys()].sort();
  const weeks = all.filter(d => d >= add(start,-3) && d <= add(end,-3));
  const included = weeks.length ? weeks : all.filter(d => d >= add(start,-6) && d <= end);
  const byQuery = new Map();
  for (const w of included) for (const [q, row] of keyed.get(w)) {
    if (!byQuery.has(q)) byQuery.set(q, { query: q, page: null, clicks: 0, impressions: 0, weight: 0, weighted: 0 });
    const t = byQuery.get(q);
    t.clicks += row.Clicks;
    t.impressions += row.Impressions;
    const p = cleanPos(row.AvgImpressionPosition);
    if (p !== null) { t.weight += row.Impressions; t.weighted += p * row.Impressions; }
  }
  const queries = [...byQuery.values()].sort((a,b) => b.impressions - a.impressions || b.clicks - a.clicks || a.query.localeCompare(b.query))
    .slice(0,Q_LIMIT).map(({weight, weighted, ...r}) => ({ ...r, position: weight ? weighted / weight : null }));
  const keywordWindow = included.length ?
    { ...span(included[0], add(included.at(-1),6)), weeks: included.length, wholeWeeks: true } : null;
  return { queries, keywordWindow, queryCount: byQuery.size };
}
export async function readBing({ site, startDate, endDate } = {}, deps = {}) {
  if (typeof site !== 'string' || site.length > 253 || !DOMAIN.test(site)) throw new Error('Provide a site domain.');
  if (!goodDate(startDate) || !goodDate(endDate) || startDate > endDate || ms(endDate) - ms(startDate) > 800 * DAY) {
    throw new Error('Provide an existing calendar date range of at most 801 days.');
  }
  const found = (deps.registrySite || registrySite)(site);
  const base = { site: found?.domain || site.toLowerCase(), requested: span(startDate,endDate) };
  if (!found || found.status !== 'live') return result(base, { reason: 'site_not_registered_or_paused' });

  const opts = { site: base.site, range: 'custom', from: startDate, to: endDate };
  try {
    const sum = await (deps.bingSite || bingSite)(opts);
    if (sum.available === true) {
      // Native range logic clips to the newest archived date. The explicit
      // measured range below avoids substituting that day in a future window.
      const table = await (deps.bingTable || bingTable)({ ...opts, dim: 'query', limit: Q_LIMIT });
      const report = nativeReport(base, sum, table);
      if (report.total !== null || report.queries.length) return report;
    }
  } catch (_) {
    // A stale/absent archive must not block a read-only fetch. Do not expose
    // storage paths or backend errors as provider data.
  }

  if (!deps.createClient && apiBase() !== 'https://ssl.bing.com/webmaster/api.svc/json') {
    return result(base, { reason: 'bing_credentials_unavailable' });
  }
  let client;
  try { client = (deps.createClient || createClient)((deps.readKey || readKey)(), { tries: 1 }); }
  catch (_) { return result(base, { reason: 'bing_credentials_unavailable' }); }

  try {
    const selected = pickSites(await client.userSites())[base.site];
    if (!selected?.verified) return result(base, { source: 'bing-api', reason: 'bing_site_unverified_or_missing' });
    const args = { siteUrl: selected.url };
    const responses = await Promise.allSettled([
      client.api('GetRankAndTrafficStats', args),
      client.api('GetQueryStats', args),
    ]);
    if (responses.every(r => r.status === 'rejected')) {
      return result(base, { source: 'bing-api', reason: 'bing_read_failed' });
    }
    const days = new Map();
    for (const row of responses[0].value || []) {
      const date = exportDate(row.Date);
      if (date && numeric(row.Clicks) !== null && numeric(row.Impressions) !== null) {
        days.set(date, { date, clicks: row.Clicks, impressions: row.Impressions });
      }
    }
    const daily = [...days.values()].filter(r => r.date >= startDate && r.date <= endDate);
    const { keywordWindow, queries, queryCount } = weeklyQueries(responses[1].value, startDate, endDate);
    const latest = [...days.keys()].sort().at(-1) || null;
    return withRows(base, 'bing-api', daily, keywordWindow, queries, queryCount, latest,
      responses[0].status === 'rejected' || responses[1].status === 'rejected' ? 'bing_endpoint_failed' : null);
  } catch (_) {
    return result(base, { source: 'bing-api', reason: 'bing_read_failed' });
  }
}
