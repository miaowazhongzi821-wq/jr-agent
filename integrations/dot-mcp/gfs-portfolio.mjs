import { open } from 'node:fs/promises';
import { constants } from 'node:fs';
import { lookup } from 'node:dns/promises';
import { request } from 'node:https';
import { isIP } from 'node:net';
import { Readable } from 'node:stream';
import { effectiveWorkspaceEnv } from './workspace-settings.mjs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const LIMIT = 8000;
const siteKey = /^s_[A-Za-z0-9_-]{1,100}$/;
const engineKey = /^eng_[A-Za-z0-9_-]{1,100}$/;
const hostname = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const goodName = x => typeof x === 'string' && x.length <= 120 && !/[\x00-\x1f\x7f]/.test(x) ? x : null;
const count = x => Number.isSafeInteger(x) && x >= 0 ? x : null;
const version = x => count(x) > 0 ? x : null;
class GfsAuthorizationError extends Error {}
const err = reason => ({ status: 'error', reason });
const timestamp = x => {
  const t = typeof x === 'number' ? x : typeof x === 'string' && /^\d{4}-\d\d-\d\dT/.test(x) ? Date.parse(x) : NaN;
  return Number.isFinite(t) && t > 0 && t <= 8.64e15 ? new Date(t).toISOString() : null;
};
const rows = (data, key, max) => {
  const list = Array.isArray(data) ? data : data?.[key];
  if (!Array.isArray(list) || list.length > max) throw Error();
  return list;
};
function decode(reply) {
  if (!reply || reply.isError) throw Error();
  if (reply.structuredContent && Object.keys(reply.structuredContent).length) return reply.structuredContent;
  const item = reply.content?.length === 1 && reply.content[0];
  if (item?.type !== 'text' || typeof item.text !== 'string' || item.text.length > 1e6) throw Error();
  return JSON.parse(item.text);
}
function publicIPv4(ip) {
  if (isIP(ip) !== 4) return false;
  const [a,b,c] = ip.split('.').map(Number);
  return !(a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99))) ||
    (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
    (a === 203 && b === 0 && c === 113));
}
export async function publicGfsFetch(url, init) {
  // Resolve once and pin the checked address; preserve the configured hostname for TLS.
  const signal = init.signal;
  signal.throwIfAborted();
  const { address } = await new Promise((resolve, reject) => {
    const cancel = () => reject(Error());
    signal.addEventListener('abort', cancel, { once: true });
    lookup(url.hostname, { family: 4 }).then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', cancel));
  });
  if (!publicIPv4(address) || signal.aborted) throw Error();
  return new Promise((resolve, reject) => {
    const req = request(url, {
      method: init.method, headers: Object.fromEntries(new Headers(init.headers)),
      agent: false, family: 4, autoSelectFamily: false, signal: init.signal, lookup: (_host, _options, cb) => cb(null, address, 4),
    }, res => {
      if (res.statusCode >= 300 && res.statusCode < 400) {
        res.destroy(); reject(Error()); return;
      }
      res.on('error', reject);
      let bytes = 0;
      const stream = async function* () {
        for await (const part of res) {
          bytes += part.length;
          if (bytes > 2_000_000) { res.destroy(); throw Error(); }
          yield part;
        }
      };
      const noBody = [204, 205, 304].includes(res.statusCode) || init.method === 'HEAD';
      if (noBody) res.resume();
      resolve(new Response(noBody ? null : Readable.toWeb(Readable.from(stream())), {
        status: res.statusCode, headers: res.headers,
      }));
    });
    req.on('error', reject);
    req.end(init.body);
  });
}
async function session(url, token, fetcher, operation, limit = LIMIT) {
  let denied = false;
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), limit);
  const client = new Client({ name: 'jr-agent-gfs-portfolio-reader', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(url, {
    requestInit: { headers: { Authorization: 'Bearer ' + token }, redirect: 'error' },
    fetch: async (input, init = {}) => {
      const target = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
      if (target.href !== url.href) throw Error();
      const signal = init.signal ? AbortSignal.any([abort.signal, init.signal]) : abort.signal;
      const result = await fetcher(target, { ...init, redirect: 'error', signal });
      if (result.status === 401 || result.status === 403) {
        denied = true;
        throw new GfsAuthorizationError();
      }
      if (result.redirected || (result.status >= 300 && result.status < 400)) throw Error();
      return result;
    },
  });
  try {
    await client.connect(transport, { signal: abort.signal, timeout: Math.min(limit, LIMIT) });
    const output = await operation(async (name, args) => decode(await client.callTool(
      { name, arguments: args }, undefined, { signal: abort.signal, timeout: Math.min(limit, LIMIT) })));
    if (denied) throw new GfsAuthorizationError();
    return output;
  } catch (e) {
    if (denied) throw new GfsAuthorizationError();
    throw e;
  } finally {
    clearTimeout(timer);
    abort.abort();
    await client.close().catch(() => {});
  }
}
async function readInventory(call, inst = { id: 'main', label: '主引擎' }) {
  const known = new Set();
  const selectors = new Set();
  const catalog = rows(await call('list_engines', {}), 'engines', 100).map(row => {
    const id = row?.engine_id ?? row?.id;
    const selector = row?.engine_id ? (row.id ?? id) : id;
    if (typeof id !== 'string' || !engineKey.test(id) || known.has(id) ||
        typeof selector !== 'string' || !/^[A-Za-z0-9_-]{1,108}$/.test(selector) || selectors.has(selector)) throw Error();
    known.add(id);
    selectors.add(selector);
    return { id, selector, name: goodName(row.name ?? row.engine_name) || id };
  });
  // The GFS gateway accepts an explicit engine selector, but scoped list_sites
  // can omit membership on its rows. Never infer membership from a domain.
  const ns = id => inst.id === 'main' ? id : `eng_${inst.id}__${id.slice(4)}`;
  const engines = catalog.map(({ id, name }) => ({ id: ns(id), name: inst.id === 'main' ? name : `${inst.label} · ${name}`,
    instanceId: inst.id, instanceLabel: inst.label, status: 'unavailable' }));
  const sitesByEngine = catalog.map(() => []);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(2, catalog.length) }, async () => {
    while (cursor < catalog.length) {
      const i = cursor++;
      const { id: engineId, selector } = catalog[i];
      try {
        const seen = new Set();
        const output = rows(await call('list_sites', { engine: selector }), 'sites', 5000).map(row => {
          const id = row?.site_id ?? row?.id;
          if (typeof id !== 'string' || !siteKey.test(id) || seen.has(id) ||
              (row.engine_id != null && row.engine_id !== engineId)) throw Error();
          seen.add(id);
          const rawDomain = row.domain;
          return { id, engineId: ns(engineId), instanceId: inst.id, instanceLabel: inst.label, name: goodName(row.name ?? row.title) || id,
            domain: typeof rawDomain === 'string' && rawDomain.length <= 253 && hostname.test(rawDomain) ? rawDomain.toLowerCase() : null,
            status: typeof row.status === 'string' && /^[a-z_]{1,24}$/.test(row.status) ? row.status : null,
            liveVersion: version(row.live_version), firstPublishedAt: timestamp(row.first_published_at),
            domainReady: typeof row.domain_ready === 'boolean' ? row.domain_ready : null };
        });
        sitesByEngine[i] = output;
        engines[i].status = 'ready';
      } catch { /* Do not collapse an unavailable engine into zero sites. */ }
    }
  });
  await Promise.all(workers);
  const failed = engines.filter(e => e.status !== 'ready').length;
  return { status: !failed ? 'ready' : failed === engines.length ? 'error' : 'partial', engines, sites: sitesByEngine.flat() };
}
async function configuredOne(inst, deps, operation) {
  const endpoint = inst.url;
  let token = inst.token;
  const tokenFile = inst.tokenFile;
  if (!endpoint || (!token && !tokenFile)) return { status: 'not_configured', reason: 'portfolio_read_access_required' };
  try {
    if (!token) {
      const file = await open(tokenFile, constants.O_RDONLY | constants.O_NONBLOCK);
      try {
        const stat = await file.stat();
        if (!stat.isFile() || stat.size > 8192) return err('invalid_gfs_mcp_configuration');
        const buf = Buffer.alloc(8193);
        const { bytesRead } = await file.read(buf, 0, buf.length, 0);
        if (bytesRead === buf.length) return err('invalid_gfs_mcp_configuration');
        token = buf.subarray(0, bytesRead).toString('utf8').trim();
      } finally { await file.close(); }
    }
    const url = new URL(endpoint);
    if (typeof endpoint !== 'string' || url.href !== endpoint || url.protocol !== 'https:' ||
        url.username || url.password || url.hash || url.search || !hostname.test(url.hostname) ||
        /\.(?:localhost|local|internal|invalid|test|onion|lan|home|example)$/i.test(url.hostname) ||
        typeof token !== 'string' || !/^[A-Za-z0-9_.~+\/=-]{12,2048}$/.test(token)) {
      return err('invalid_gfs_mcp_configuration');
    }
    return await session(url, token, deps.fetch ?? publicGfsFetch, operation, deps.timeoutMs);
  } catch (e) { return err(e instanceof GfsAuthorizationError ? 'gfs_authorization_failed' : 'gfs_portfolio_read_failed'); }
}
/** 全部 GFS 实例：旧单引擎配置 = main（向后兼容），DOT_GFS_INSTANCES_JSON 里是额外引擎（如游戏 wiki）。 */
export function gfsInstances(env) {
  const list = [];
  if (env.DOT_GFS_PORTFOLIO_MCP_URL && (env.DOT_GFS_PORTFOLIO_READ_TOKEN || env.DOT_GFS_PORTFOLIO_TOKEN_FILE)) {
    list.push({ id: 'main', label: '主引擎', url: env.DOT_GFS_PORTFOLIO_MCP_URL,
      token: env.DOT_GFS_PORTFOLIO_READ_TOKEN, tokenFile: env.DOT_GFS_PORTFOLIO_TOKEN_FILE });
  }
  try {
    for (const x of JSON.parse(env.DOT_GFS_INSTANCES_JSON || '[]')) {
      if (x && /^[a-z][a-z0-9_-]{0,31}$/.test(x.id) && x.id !== 'main' && x.url && x.token &&
          !list.some(y => y.id === x.id)) {
        list.push({ id: x.id, label: typeof x.label === 'string' && x.label ? x.label.slice(0, 60) : x.id, url: x.url, token: x.token });
      }
    }
  } catch { /* 配置坏了只用 main，不猜 */ }
  return list;
}
const instanceOfEngine = (engineId, instances) => {
  const m = /^eng_([a-z][a-z0-9_-]{0,31})__/.exec(engineId || '');
  return instances.find(x => x.id === (m ? m[1] : 'main')) || null;
};
async function configured(env, deps, operation, onlyInstance = null) {
  const instances = gfsInstances(env).filter(x => !onlyInstance || x.id === onlyInstance);
  if (!instances.length) return { status: 'not_configured', reason: 'portfolio_read_access_required' };
  if (instances.length === 1) return configuredOne(instances[0], deps, call => operation(call, instances[0]));
  const parts = await Promise.all(instances.map(inst =>
    configuredOne(inst, deps, call => operation(call, inst)).then(r => ({ inst, r }))));
  return { status: 'multi', parts };
}
export async function readGfsPortfolio({ env = effectiveWorkspaceEnv() } = {}, deps = {}) {
  const result = await configured(env, deps, (call, inst) => readInventory(call, inst));
  if (result.status !== 'multi') return { engines: [], sites: [], ...result };
  const engines = [], sites = [];
  let ready = 0, partial = 0;
  for (const { inst, r } of result.parts) {
    if (r.status === 'ready' || r.status === 'partial') {
      engines.push(...(r.engines || [])); sites.push(...(r.sites || []));
      if (r.status === 'ready') ready++; else partial++;
    } else {
      engines.push({ id: `eng_${inst.id}__unavailable`, name: inst.label, instanceId: inst.id, instanceLabel: inst.label, status: 'unavailable' });
    }
  }
  const status = ready === result.parts.length ? 'ready' : (ready || partial) ? 'partial' : 'error';
  return { status, engines, sites, ...(status === 'error' ? { reason: 'gfs_portfolio_read_failed' } : {}) };
}
const allowedPeriod = p => typeof p === 'string' && ['24h','today','yesterday','7d','30d'].includes(p);
function releases(data, site) {
  const history = rows(data, 'versions', 5000);
  const explicit = data?.live_version ?? history.find(x => x?.live === true || x?.is_live === true)?.version;
  const liveVersion = version(explicit ?? site.liveVersion);
  const entry = liveVersion ? history.find(x => x?.version === liveVersion) : null;
  const timeline = [...new Map(history.filter((r) => version(r?.version)).map((r) => [r.version, {
    version: r.version, createdAt: timestamp(r.created_at),
  }])).values()].sort((a, b) => b.version - a.version).slice(0, 12);
  return { status: 'ready', liveVersion, releaseCreatedAt: timestamp(entry?.created_at), history: timeline };
}
function overview(data, period) {
  if (data?.domain_warning) return err('pvuv_domain_not_registered');
  const totals = data?.totals ?? data?.overview ?? data?.summary ?? data;
  const pv = count(totals?.pv), uv = count(totals?.uv), uvClean = count(totals?.uv_clean), sessions = count(totals?.sessions), uvAll = count(totals?.uv_all);
  if (pv === null && uv === null && uvClean === null && sessions === null) return err('pvuv_metrics_unavailable');
  return { status: 'ready', period, pv, uv, uvClean, uvAll, sessions, historyQualityNotice: Boolean(data?.data_note) };
}
export async function readGfsPortfolioSite({ id, engineId, env = effectiveWorkspaceEnv(), period = '7d' } = {}, deps = {}) {
  if (typeof id !== 'string' || !siteKey.test(id) || typeof engineId !== 'string' || !engineKey.test(engineId)) {
    return err('invalid_site_identity');
  }
  if (!allowedPeriod(period)) return err('invalid_pvuv_period');
  return configured(env, deps, async (call, inst) => {
    const { status, sites } = await readInventory(call, inst);
    const site = sites.find(x => x.id === id && x.engineId === engineId);
    if (!site) return err('site_not_in_gfs_inventory');
    // The current site-detail methods accept a site ID, not an engine selector.
    // If we cannot prove it unique in this gateway, don't fetch another engine's data.
    if (status !== 'ready' || sites.filter(x => x.id === id).length !== 1) {
      return { status: 'partial', site, release: err('gfs_site_scope_unconfirmed'), pvuv: err('gfs_site_scope_unconfirmed') };
    }
    const [release, pvuv] = await Promise.all([
      call('list_versions', { site: id }).then(data => releases(data, site)).catch(() => err('gfs_release_read_failed')),
      call('pvuv_report', { site: id, report: 'overview', params: { period } })
        .then(data => overview(data, period)).catch(() => err('pvuv_read_failed')),
    ]);
    return { status: 'ready', site, release, pvuv };
  }, instanceOfEngine(engineId, gfsInstances(env))?.id ?? '__none__');
}

const audioSteps = [
  {type:'page',value:'/mp3-to-midi'}, {type:'event',value:'audio_upload'},
  {type:'event',value:'midi_convert_success'}, {type:'event',value:'mp3_clip60_download_started'},
  {type:'event',value:'full_export_gate_open',side:true},
];
function audioDay(d) { return d.toISOString().slice(0,10); }
export function audioOpsWindow(now = new Date()) {
  const utc = Date.UTC(now.getUTCFullYear(),now.getUTCMonth(),now.getUTCDate());
  return {start:audioDay(new Date(utc-7*86400000)),end:audioDay(new Date(utc-86400000))};
}
const validCounts = v => Array.isArray(v) && v.length === 4 &&
  v.every((n,i) => count(n) !== null && (!i || n <= v[i-1]));

/** 批量读多个站的 PVUV 汇总：一次会话、清单只核对一遍，总览聚合用。
 *  sites: [{id, engineId}]，返回 {status, period, rows: {siteId: pvuv|error}} */
export async function readGfsPvuvBulk({ sites = [], period = '7d', env = effectiveWorkspaceEnv() } = {}, deps = {}) {
  if (!allowedPeriod(period)) return err('invalid_pvuv_period');
  const wanted = [...new Map((Array.isArray(sites) ? sites : [])
    .filter(x => siteKey.test(x?.id || '') && engineKey.test(x?.engineId || ''))
    .map(x => [`${x.engineId}/${x.id}`, x])).values()].slice(0, 200);
  if (!wanted.length) return { status: 'ready', period, rows: {} };
  const instances = gfsInstances(env);
  if (!instances.length) return { status: 'not_configured', reason: 'portfolio_read_access_required' };
  const rows = {};
  const groups = new Map();
  for (const w of wanted) {
    const inst = instanceOfEngine(w.engineId, instances);
    if (!inst) { rows[`${w.engineId}/${w.id}`] = err('site_not_in_gfs_inventory'); continue; }
    if (!groups.has(inst.id)) groups.set(inst.id, []);
    groups.get(inst.id).push(w);
  }
  await Promise.all([...groups].map(async ([instId, group]) => {
    const out = await configured(env, deps, async (call, inst) => {
      const { status, sites: inventory } = await readInventory(call, inst);
      const local = {}, queue = [];
      for (const w of group) {
        const site = inventory.find(x => x.id === w.id && x.engineId === w.engineId);
        if (!site) { local[`${w.engineId}/${w.id}`] = err('site_not_in_gfs_inventory'); continue; }
        if (status !== 'ready' || inventory.filter(x => x.id === w.id).length !== 1) {
          local[`${w.engineId}/${w.id}`] = err('gfs_site_scope_unconfirmed'); continue;
        }
        queue.push(w);
      }
      let cursor = 0;
      await Promise.all(Array.from({ length: Math.min(4, queue.length) }, async () => {
        while (cursor < queue.length) {
          const w = queue[cursor++];
          local[`${w.engineId}/${w.id}`] = await call('pvuv_report', { site: w.id, report: 'overview', params: { period } })
            .then(data => overview(data, period)).catch(() => err('pvuv_read_failed'));
        }
      }));
      return local;
    }, instId);
    if (out.status === 'error' || out.status === 'not_configured') {
      for (const w of group) rows[`${w.engineId}/${w.id}`] = err(out.reason || 'pvuv_read_failed');
    } else Object.assign(rows, out);
  }));
  return { status: 'ready', period, rows };
}

export async function readAudioOpsFunnel({engineId,siteId,now=new Date(),env=effectiveWorkspaceEnv()}={},deps={}) {
  if (typeof siteId !== 'string' || !siteKey.test(siteId) ||
      typeof engineId !== 'string' || !engineKey.test(engineId) ||
      !(now instanceof Date) || !Number.isFinite(now.getTime())) return err('invalid_site_identity');
  const window = audioOpsWindow(now);
  return configured(env,deps,async (call, inst) => {
    const inventory = await readInventory(call, inst);
    const matching = inventory.sites.filter(s=>s.id===siteId);
    if (inventory.status !== 'ready' || matching.length !== 1 ||
        matching[0].engineId !== engineId || matching[0].domain !== 'audiotomidionline.com') return err('gfs_site_scope_unconfirmed');
    const data = await call('pvuv_report',{site:siteId,report:'funnel',params:{
      period:window.start+'..'+window.end, traffic:'clean',mode:'ordered',breakdown:'medium',steps:audioSteps,
      filters:[{dim:'utm_source',op:'is_not',value:'dotqa'},{dim:'source',op:'is_not',value:'dotqa'}],
    }});
    const steps = data?.steps;
    const counts = Array.isArray(steps) && steps.every((s,i)=>s.value===audioSteps[i]?.value && s.type===audioSteps[i]?.type) ? steps.map(s=>s.visitors) : null;
    if (data?.domain_warning || data?.clean_only !== true || data?.options?.mode !== 'ordered' ||
        data.options.traffic !== 'clean' || !validCounts(counts) || data.entered !== counts[0]) return err('pvuv_metrics_unavailable');
    const rawOrganic=data.breakdown?.dim==='medium' && Array.isArray(data.breakdown.rows) ?
      data.breakdown.rows.filter(r=>r.key==='organic') : [];
    const organic=!data.data_note && rawOrganic?.length===1 && validCounts(rawOrganic[0].counts) &&
      rawOrganic[0].counts.every((n,i)=>n<=counts[i]) ? rawOrganic[0].counts : null;
    const side = data.side_steps?.find(s=>s.value==='full_export_gate_open')?.visitors;
    return {status:'ready',window,counts,organic,fullExportOpened:count(side),historyQualityNotice:Boolean(data.data_note)};
  });
}

/** 按日批量读 PVUV：GFS 接口只给区间汇总，逐日用单日区间查，一次会话跑完。
 *  sites: [{id, engineId}]，dates: ['YYYY-MM-DD']，返回 {status, rows:[{id,engineId,date,pv,uv,uvClean,uvAll,sessions}|{id,engineId,date,status:'error',reason}]}
 *  归档日采/回补用，调用多时传 deps.timeoutMs 放宽会话上限。 */
export async function readGfsPvuvDaily({ sites = [], dates = [], env = effectiveWorkspaceEnv() } = {}, deps = {}) {
  const wanted = [...new Map((Array.isArray(sites) ? sites : [])
    .filter(x => siteKey.test(x?.id || '') && engineKey.test(x?.engineId || ''))
    .map(x => [`${x.engineId}/${x.id}`, x])).values()].slice(0, 200);
  const days = [...new Set((Array.isArray(dates) ? dates : [])
    .filter(d => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d)))].sort().slice(0, 400);
  if (!wanted.length || !days.length) return { status: 'ready', rows: [] };
  const instances = gfsInstances(env);
  if (!instances.length) return { status: 'not_configured', reason: 'portfolio_read_access_required' };
  const groups = new Map();
  const orphanRows = [];
  for (const w of wanted) {
    const inst = instanceOfEngine(w.engineId, instances);
    if (!inst) { for (const date of days) orphanRows.push({ id: w.id, engineId: w.engineId, date, ...err('site_not_in_gfs_inventory') }); continue; }
    if (!groups.has(inst.id)) groups.set(inst.id, []);
    groups.get(inst.id).push(w);
  }
  const allRows = [...orphanRows];
  await Promise.all([...groups].map(async ([instId, group]) => {
    const out = await configured(env, deps, async (call, inst) => {
    const { status, sites: inventory } = await readInventory(call, inst);
    const jobs = [], rows = [];
    for (const w of group) {
      const site = inventory.find(x => x.id === w.id && x.engineId === w.engineId);
      const scopeOk = site && status === 'ready' && inventory.filter(x => x.id === w.id).length === 1;
      for (const date of days) {
        if (!scopeOk) rows.push({ id: w.id, engineId: w.engineId, date, ...err(site ? 'gfs_site_scope_unconfirmed' : 'site_not_in_gfs_inventory') });
        else jobs.push({ ...w, date });
      }
    }
    let cursor = 0;
    await Promise.all(Array.from({ length: Math.min(4, jobs.length) }, async () => {
      while (cursor < jobs.length) {
        const j = jobs[cursor++];
        const r = await call('pvuv_report', { site: j.id, report: 'overview', params: { period: `${j.date}..${j.date}` } })
          .then(data => overview(data, j.date)).catch(() => err('pvuv_read_failed'));
        rows.push({ id: j.id, engineId: j.engineId, date: j.date, ...r });
      }
    }));
    return rows;
    }, instId);
    if (Array.isArray(out)) allRows.push(...out);
    else for (const w of group) for (const date of days) allRows.push({ id: w.id, engineId: w.engineId, date, ...err(out.reason || 'pvuv_read_failed') });
  }));
  allRows.sort((a, b) => a.date.localeCompare(b.date) || a.engineId.localeCompare(b.engineId) || a.id.localeCompare(b.id));
  return { status: 'ready', rows: allRows };
}
