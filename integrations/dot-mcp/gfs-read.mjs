import { publicGfsFetch } from './gfs-portfolio.mjs';
import { effectiveWorkspaceEnv } from './workspace-settings.mjs';
// Read-only IRMAA adapter for a separately authorized GFS Streamable HTTP MCP.
const SITE = 'irmaacalc.xyz';
const METHODS = new Set(['get_site', 'list_versions', 'pvuv_report']);
const EVENT = 'irmaa_calc_interact';
const YEAR_DAY = /^\d{4}-\d{2}-\d{2}$/;
const RELEASE = /^[A-Za-z0-9_-]{1,64}$/;
const REQUEST_TIMEOUT = 8000;

class SourceError extends Error {}
const error = reason => ({ status: 'error', reason });
const notConfigured = reason => ({ status: 'not_configured', reason });
const ready = data => ({ status: 'ready', data });
const safeReason = (err, fallback) => err instanceof SourceError ? err.message : fallback;
const isRecord = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const isCount = v => Number.isSafeInteger(v) && v >= 0;
const liveVersion = v => isCount(v) && v > 0 ? v : null;
const sameDomain = v => v === SITE || v === 'www.' + SITE;
const bool = v => typeof v === 'boolean' ? v : null;

function calendarDay(v) {
  if (typeof v !== 'string' || !YEAR_DAY.test(v)) return null;
  const d = Date.parse(v + 'T00:00:00Z');
  return Number.isFinite(d) && new Date(d).toISOString().slice(0, 10) === v ? d : null;
}

function decode(reply) {
  if (!isRecord(reply) || reply.isError === true) throw new SourceError('upstream_tool_error');
  if ((isRecord(reply.structuredContent) && Object.keys(reply.structuredContent).length > 0) ||
      Array.isArray(reply.structuredContent)) return reply.structuredContent;
  const text = reply.content?.length === 1 && reply.content[0].type === 'text' && reply.content[0].text;
  if (typeof text !== 'string' || text.length > 1_000_000) throw new SourceError('invalid_upstream_payload');
  try { return JSON.parse(text); }
  catch { throw new SourceError('invalid_upstream_payload'); }
}

function releaseInfo(detail, nativeVersions) {
  if (!isRecord(detail?.site) || !sameDomain(detail.site.domain)) throw new SourceError('site_scope_mismatch');
  const row = detail.site;
  const version = liveVersion(row.live_version);
  const head = liveVersion(row.published_version);
  const versions = Array.isArray(nativeVersions) ? nativeVersions : nativeVersions?.versions;
  if (!Array.isArray(versions) || (!version && row.status === 'live') ||
      (row.live_version != null && !isCount(row.live_version))) {
    throw new SourceError('invalid_release_payload');
  }
  // Prefer live_version over published_version or the first history row, including after rollback.
  const live = version && versions.find(item => item?.version === version);
  const published = live?.created_at;
  const timestamp = isCount(published) && published > 0 && published <= 8_640_000_000_000_000
    ? new Date(published).toISOString() : null;
  return {
    source: 'gfs_mcp', site: SITE, state: typeof row.status === 'string' && /^[a-z_]{1,20}$/.test(row.status) ? row.status : null,
    live_version: version, published_version: head, domain_ready: bool(detail.domain?.ready),
    // Older tags can be 'vN' instead of a release hash. No tag guessed for comparison.
    release: typeof live?.release === 'string' && RELEASE.test(live.release) ? live.release : null,
    release_created_at: timestamp, history_row_found: version ? Boolean(live) : null,
  };
}

function funnelInfo(report, startDate, endDate) {
  if (report?.domain_warning) throw new SourceError('pvuv_domain_not_registered');
  if (!isRecord(report) || !isCount(report.entered) || !Array.isArray(report.steps) || report.steps.length !== 2 ||
      report.clean_only !== true || report.options?.mode !== 'ordered' ||
      report.steps[0]?.type !== 'page' || report.steps[0]?.value !== '/*' ||
      report.steps[1]?.type !== 'event' || report.steps[1]?.value !== EVENT ||
      !isCount(report.steps[0].visitors) || report.steps[0].visitors !== report.entered ||
      !isCount(report.steps[1].visitors) || report.steps[1].visitors > report.entered) {
    throw new SourceError('invalid_clean_funnel_payload');
  }
  const rows = report.breakdown?.dim === 'release' && Array.isArray(report.breakdown.rows)
    ? report.breakdown.rows : null;
  if (!rows || rows.some(row => typeof row?.key !== 'string' ||
      (row.key !== '(unknown)' && !RELEASE.test(row.key)) ||
      !Array.isArray(row.counts) || row.counts.length !== 2 ||
      !row.counts.every(isCount) || row.counts[1] > row.counts[0])) {
    throw new SourceError('release_breakdown_unavailable');
  }
  return {
    source: 'gfs_pvuv_mcp', site: SITE,
    period: { start: startDate, end: endDate, basis: 'pvuv_site_timezone' },
    population: 'clean', mode: 'ordered',
    qa_filter: 'utm_source_is_not_dotqa_requested',
    entered: report.entered, interacted: report.steps[1].visitors, event: EVENT,
    low_sample: report.entered < 10 || report.steps.some(step => step.low_sample === true),
    history_quality_notice: Boolean(report.data_note),
    release_rows: rows.slice(0, 50).map(({ key, counts }) => ({
      release: key, entered: counts[0], interacted: counts[1],
    })),
    release_rows_truncated: rows.length > 50,
    // This event means interacted with the calculator, not completed it or paid.
  };
}

export async function connectReadOnlyGfs({ url, token, fetch = publicGfsFetch }) {
  const [{ Client }, { StreamableHTTPClientTransport }] = await Promise.all([
    import('@modelcontextprotocol/sdk/client/index.js'),
    import('@modelcontextprotocol/sdk/client/streamableHttp.js'),
  ]);
  const client = new Client({ name: 'jr-agent-irmaa-reader', version: '0.1.0' });
  const transport = new StreamableHTTPClientTransport(url, {
    requestInit: { headers: { Authorization: 'Bearer ' + token }, redirect: 'error' },
    fetch: (input, init = {}) => {
      const target = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
      if (target.href !== url.href) throw new SourceError('cross_origin_denied');
      const timeout = AbortSignal.timeout(REQUEST_TIMEOUT);
      return fetch(target, { ...init, redirect: 'error', signal: init.signal ? AbortSignal.any([init.signal, timeout]) : timeout });
    },
  });
  try { await client.connect(transport); }
  catch (err) { await client.close().catch(() => {}); throw err; }
  return {
    callTool(name, args) {
      if (!METHODS.has(name) || args?.site !== SITE) throw new SourceError('tool_not_allowed');
      return client.callTool({ name, arguments: args }, undefined, { timeout: REQUEST_TIMEOUT });
    },
    async close() {
      // Close the local transport; no write or remote session-termination request.
      await client.close();
    },
  };
}

export async function readGfs({ site, startDate, endDate } = {}, deps = {}) {
  if (site !== SITE) return { gfs: error('site_not_allowed'), pvuv: error('site_not_allowed') };
  const start = calendarDay(startDate), end = calendarDay(endDate);
  const validPeriod = start !== null && end !== null && start <= end && end - start < 31 * 86400000;
  let call = deps.callTool;
  let close;
  if (typeof call !== 'function') {
    const env = deps.env ?? effectiveWorkspaceEnv();
    const endpoint = env.DOT_GFS_MCP_URL;
    const token = env.DOT_GFS_READ_TOKEN;
    if (!endpoint || !token) return {
      gfs: notConfigured('separate_gfs_mcp_read_access_required'),
      pvuv: validPeriod ? notConfigured('requires_configured_gfs_pvuv_read_access') : error('invalid_pvuv_date_range'),
    };
    let url;
    try { url = new URL(endpoint); } catch { /* handled below */ }
    if (!url || url.href !== endpoint || url.protocol !== 'https:' || url.port || url.hostname.startsWith('[') || /^\d+\.\d+\.\d+\.\d+$/.test(url.hostname) || url.username || url.password || url.search || url.hash ||
        !/^[A-Za-z0-9_.~+\/=-]{12,2048}$/.test(token)) {
      return { gfs: error('invalid_gfs_mcp_configuration'),
        pvuv: error(validPeriod ? 'invalid_gfs_mcp_configuration' : 'invalid_pvuv_date_range') };
    }
    try {
      const session = await (deps.connect ?? connectReadOnlyGfs)({ url, token, fetch: deps.fetch ?? publicGfsFetch });
      call = session.callTool.bind(session);
      close = session.close?.bind(session);
    } catch (err) {
      return { gfs: error(safeReason(err, 'gfs_mcp_connection_failed')),
        pvuv: error(validPeriod ? 'gfs_mcp_connection_failed' : 'invalid_pvuv_date_range') };
    }
  }
  const read = async (tool, args = {}) => decode(await call(tool, { ...args, site: SITE }));
  const release = async () => {
    try { return ready(releaseInfo(...await Promise.all([read('get_site'), read('list_versions')]))); }
    catch (err) { return error(safeReason(err, 'gfs_read_failed')); }
  };
  const funnel = async () => {
    if (!validPeriod) return error('invalid_pvuv_date_range');
    try {
      const report = await read('pvuv_report', {
        report: 'funnel',
        params: {
          period: startDate + '..' + endDate,
          steps: [{ type: 'page', value: '/*' }, { type: 'event', value: EVENT }],
          mode: 'ordered', base: 'all', traffic: 'clean', breakdown: 'release',
          filters: [{ dim: 'utm_source', op: 'is_not', value: 'dotqa' }],
        },
      });
      return ready(funnelInfo(report, startDate, endDate));
    } catch (err) { return error(safeReason(err, 'pvuv_read_failed')); }
  };
  try {
    const [gfs, pvuv] = await Promise.all([release(), funnel()]);
    return { gfs, pvuv };
  } finally { if (close) await Promise.resolve().then(close).catch(() => {}); }
}
