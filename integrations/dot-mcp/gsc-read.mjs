// The live, read-only pilot uses inf-agent's native OAuth client, not its archive writer.
import { apiBase, createClient, readKey, tokenUrl } from '../../connectors/gsc-archive.mjs';

export const GSC_PROPERTIES = Object.freeze(['sc-domain:irmaacalc.xyz', 'https://irmaacalc.xyz/']);
const GOOGLE_APIS = new Set(['https://searchconsole.googleapis.com/webmasters/v3', 'https://www.googleapis.com/webmasters/v3']);
const PAGE_SIZE = 1000;
const MAX_PAGES = 4;
const MAX_DAYS = 93;

export class GscReadError extends Error {
  constructor(kind, message) {
    super(message);
    this.name = 'GscReadError';
    this.kind = kind;
  }
}
const error = (kind, message) => new GscReadError(kind, message);
const badResponse = () => error('response', 'Search Console returned an unexpected format. No metrics were inferred.');
function day(value) {
  const d = new Date(Date.parse(String(value) + 'T00:00:00.000Z'));
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
      !Number.isFinite(+d) || d.toISOString().slice(0, 10) !== value) {
    throw error('input', 'Use valid Search Console dates in YYYY-MM-DD.');
  }
  return +d;
}
function officialClient() {
  // Do not forward a private key assertion/token to a test endpoint in the live integration.
  if (!GOOGLE_APIS.has(apiBase()) || tokenUrl() !== 'https://oauth2.googleapis.com/token') {
    throw error('config', 'This integration requires official Search Console and OAuth endpoints.');
  }
  try {
    return createClient(readKey(), { tries: 1, signal: AbortSignal.timeout(25_000) }); // webmasters.readonly
  } catch {
    throw error('config', 'Connect a valid read-only Google Search Console service account in jr-agent.');
  }
}
function sanitize(cause) {
  const message = typeof cause?.message === 'string' ? cause.message.slice(0, 1200) : '';
  const status = Number(cause?.status ?? cause?.statusCode);
  if (/还没启用|accessNotConfigured|SERVICE_DISABLED|not been used|is disabled/i.test(message)) {
    return error('api_disabled', 'Enable Search Console API in the service account’s Google Cloud project.');
  }
  if (status === 401 || /\b401\b|invalid.grant|invalid jwt|invalid credentials|密钥被拒|Google 不认/i.test(message)) {
    return error('auth', 'Google rejected the Search Console credential. Verify the configured service account.');
  }
  if (status === 429 || /\b429\b|quotaExceeded|rate.?limit|配额|限流/i.test(message)) {
    return error('quota', 'Search Console limited the query. Try again later.');
  }
  if (status === 403 || status === 404 || /\b40[34]\b|forbidden|没有权限/i.test(message)) {
    return error('property_access', 'The service account cannot read the property. Check its ID and Restricted user access.');
  }
  if (status >= 500 || /\b5\d\d\b|timed?.?out|timeout|连不上|network/i.test(message)) {
    return error('unavailable', 'Search Console is temporarily unavailable. Try again later.');
  }
  return error('provider', 'Search Console could not complete the read. Check the server configuration.');
}
function responseRows(raw, limit, aggregation) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || 'error' in raw ||
      (raw.responseAggregationType != null && raw.responseAggregationType !== aggregation &&
       !(aggregation === 'byPage' && raw.responseAggregationType === 'auto')) ||
      ('rows' in raw && (!Array.isArray(raw.rows) || raw.rows.length > limit))) {
    throw badResponse();
  }
  return raw.rows ?? [];
}
function metrics(row) {
  if (!row || !Number.isSafeInteger(row.clicks) || row.clicks < 0 ||
      !Number.isSafeInteger(row.impressions) || row.impressions < 0 ||
      (row.impressions > 0 && (!Number.isFinite(row.position) || row.position < 1))) {
    throw badResponse();
  }
  return { clicks: row.clicks, impressions: row.impressions,
    position: row.impressions > 0 ? row.position : null };
}
function checkPage(value) {
  let u;
  try { u = new URL(value); } catch { throw badResponse(); }
  if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password ||
      (u.hostname !== 'irmaacalc.xyz' && !u.hostname.endsWith('.irmaacalc.xyz'))) throw badResponse();
}

/** Bounded Search Analytics read. deps are injection points for tests, not MCP inputs. */
export async function readGsc({ property, startDate, endDate } = {}, deps = {}) {
  if (!GSC_PROPERTIES.includes(property)) throw error('property', 'This pilot can only read the IRMAA Calc Search Console property.');
  const rangeDays = (day(endDate) - day(startDate)) / 86_400_000 + 1;
  if (rangeDays < 1 || rangeDays > MAX_DAYS) throw error('input', 'Use an inclusive date range of 1–93 days.');
  const { pageSize = PAGE_SIZE, maxPages = MAX_PAGES } = deps;
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > PAGE_SIZE ||
      !Number.isInteger(maxPages) || maxPages < 1 || maxPages > MAX_PAGES) throw error('config', 'Invalid GSC pagination bounds.');

  const client = deps.client ?? officialClient();
  const pathname = '/sites/' + encodeURIComponent(property) + '/searchAnalytics/query';
  async function api(extra, aggregation) {
    let raw;
    try {
      raw = await client.api(pathname, { startDate, endDate, type: 'web', dataState: 'final', ...extra });
    } catch (cause) {
      throw sanitize(cause); // Never include provider messages or identifiers in MCP errors.
    }
    return responseRows(raw, extra.rowLimit, aggregation);
  }

  const totals = await api({ aggregationType: 'byProperty', rowLimit: 1 }, 'byProperty');
  const m = totals.length ? metrics(totals[0]) : null;
  const total = m ? { ...m, ctr: m.impressions ? m.clicks / m.impressions : null } : null;
  const queries = [];
  const seen = new Set();
  let queryRowsScanned = 0;
  let truncated = false;
  if (total?.impressions > 0) {
    const breakdown = { dimensions: ['query', 'page'], aggregationType: 'auto' };
    for (let i = 0; i < maxPages; i++) {
      const rows = await api({ ...breakdown, rowLimit: pageSize, startRow: i * pageSize }, 'byPage');
      queryRowsScanned += rows.length;
      for (const row of rows) {
        if (!Array.isArray(row?.keys) || row.keys.length !== 2 || row.keys.some(k => typeof k !== 'string' || !k)) throw badResponse();
        const [query, page] = row.keys;
        checkPage(page);
        const values = metrics(row);
        const identity = JSON.stringify(row.keys);
        // Google does not promise stable order among tied rows across pages.
        if (seen.has(identity)) continue;
        seen.add(identity);
        queries.push({ query, page, ...values });
      }
      if (rows.length < pageSize) break;
      if (i === maxPages - 1) {
        const probe = await api({ ...breakdown, rowLimit: 1, startRow: maxPages * pageSize }, 'byPage');
        truncated = probe.length > 0;
      }
    }
  }
  return {
    property, startDate, endDate, type: 'web', dataState: 'final', timeZone: 'America/Los_Angeles',
    total, queries, queryRowsScanned, truncated,
    coverage: total === null ? 'no_final_rows' : 'final_rows_only',
    queryCoverage: 'Google can omit anonymized and low-volume query rows and serves only top rows. Do not sum query rows into property totals.',
  };
}
