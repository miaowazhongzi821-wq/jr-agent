import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, lstatSync, openSync, closeSync, constants } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { opsSites } from './ops-ledger.mjs';
import { invalidateGfsRegistry } from '../../src/gfs-site-registry.mjs';

const maps = {
  mcp: { token: 'DOT_MCP_TOKEN' },
  gfs: { url: 'DOT_GFS_PORTFOLIO_MCP_URL', token: 'DOT_GFS_PORTFOLIO_READ_TOKEN' },
  ops: { enabled: 'JOT_OPS_SCHEDULE', allowWrites: 'DOT_OPS_ALLOW_WRITE', keyword: 'JOT_OPS_KEYWORD_WATCH', sites: 'DOT_OPS_SITES_JSON', searchSync:'JR_WEB_SEARCH_SYNC',
    time:'JR_WEB_OPS_TIME', competitorDay:'JR_WEB_OPS_COMPETITOR_DAY', backlinkDay:'JR_WEB_OPS_BACKLINK_DAY', keywordDay:'JR_WEB_OPS_KEYWORD_DAY' },
  pilot: { gscProperty: 'DOT_GSC_PROPERTY', gfsUrl: 'DOT_GFS_MCP_URL', gfsToken: 'DOT_GFS_READ_TOKEN' },
};
const fileToken = 'DOT_GFS_PORTFOLIO_TOKEN_FILE';
const fields = {
  mcp: ['token', 'clearToken'],
  gfs: ['url', 'token', 'clearToken', 'instances'],
  integrations: ['items'],
  ops: ['enabled', 'allowWrites', 'keyword', 'sites','searchSync','time','competitorDay','backlinkDay','keywordDay'],
  pilot: ['gscProperty', 'gfsUrl', 'gfsToken', 'clearGfsToken'],
};
const has = (object, key) => Object.hasOwn(object, key);
const object = x => x && typeof x === 'object' && !Array.isArray(x);
const plainHost = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/;
const error = reason => ({ status: 'error', reason });
class InvalidInput extends Error {}
const invalid = () => { throw new InvalidInput(); };
function endpoint(value) {
  if (typeof value !== 'string' || value.length > 500) invalid();
  let url;
  try { url = new URL(value); } catch { invalid(); }
  if (url.href !== value || url.protocol !== 'https:' || url.username || url.password || url.port ||
      /[?#]/.test(value) || !plainHost.test(url.hostname) || url.hostname.length > 253 ||
      /\.(?:localhost|local|lan|internal|onion|invalid|test|example|home)$/i.test(url.hostname) ||
      !/^\/[A-Za-z0-9_./~-]*$/.test(url.pathname) ||
      /(?:\/)(?:token|secret|credential|password|api[_-]?key)(?:\/|$)/i.test(url.pathname) ||
      /(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AIza)[A-Za-z0-9_-]{8,}/i.test(url.pathname)) invalid();
  return value;
}
function token(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_.~+/=-]{12,2048}$/.test(value)) invalid();
  return value;
}
function inboundToken(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{32,128}$/.test(value)) invalid();
  return value;
}
function gsc(value) {
  if (!['sc-domain:irmaacalc.xyz', 'https://irmaacalc.xyz/'].includes(value)) invalid();
  return value;
}
function boolean(value) {
  if (typeof value !== 'boolean') invalid();
  return value;
}
const clockTime = v => { if (typeof v !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(v)) invalid(); return v; };
const weekDay = v => { if (!['Mon','Tue','Wed','Thu','Fri','Sat','Sun'].includes(v)) invalid(); return v; };
const monthDay = v => { if (!Number.isInteger(v) || v < 1 || v > 28) invalid(); return v; };
const instanceId = /^[a-z][a-z0-9_-]{0,31}$/;
function instances(value, current = [], persisted = false) {
  if (!Array.isArray(value) || value.length > 8) invalid();
  const prior = new Map((Array.isArray(current) ? current : []).map(x => [x.id, x]));
  const seen = new Set();
  return value.map(row => {
    if (!object(row) || Object.keys(row).some(k => !['id','label','url','token','clearToken'].includes(k)) ||
        (persisted && row.clearToken !== undefined)) invalid();
    const { id } = row;
    if (typeof id !== 'string' || !instanceId.test(id) || id === 'main' || seen.has(id)) invalid();
    seen.add(id);
    const label = row.label === undefined ? prior.get(id)?.label || id : row.label;
    if (typeof label !== 'string' || !label.trim() || label.length > 60 || /[\x00-\x1f\x7f]/.test(label)) invalid();
    const url = row.url ? endpoint(row.url) : prior.get(id)?.url;
    if (!url) invalid();
    let tok = row.token ? token(row.token) : prior.get(id)?.token ?? null;
    if (row.clearToken === true) { if (row.token) invalid(); tok = null; }
    else if (row.clearToken !== undefined && row.clearToken !== false) invalid();
    // 地址变了不沿用旧令牌
    if (prior.get(id) && prior.get(id).url !== url && !row.token && row.clearToken !== true) invalid();
    return { id, label: label.trim(), url, token: tok };
  });
}
const integrationTypes = ['mcp', 'gfs', 'other'];
/** 通用 MCP 集成（devin 后续接其他 MCP 用）：与 GFS 额外引擎同规矩——令牌不回显、换地址不沿用旧令牌。 */
function integrationItems(value, current = [], persisted = false) {
  if (!Array.isArray(value) || value.length > 16) invalid();
  const prior = new Map((Array.isArray(current) ? current : []).map(x => [x.id, x]));
  const seen = new Set();
  return value.map(row => {
    if (!object(row) || Object.keys(row).some(k => !['id','label','url','token','type','clearToken'].includes(k)) ||
        (persisted && row.clearToken !== undefined)) invalid();
    const { id } = row;
    if (typeof id !== 'string' || !instanceId.test(id) || seen.has(id)) invalid();
    seen.add(id);
    const label = row.label === undefined ? prior.get(id)?.label || id : row.label;
    if (typeof label !== 'string' || !label.trim() || label.length > 60 || /[\x00-\x1f\x7f]/.test(label)) invalid();
    const type = row.type === undefined ? prior.get(id)?.type || 'mcp' : row.type;
    if (!integrationTypes.includes(type)) invalid();
    const url = row.url ? endpoint(row.url) : prior.get(id)?.url;
    if (!url) invalid();
    let tok = row.token ? token(row.token) : prior.get(id)?.token ?? null;
    if (row.clearToken === true) { if (row.token) invalid(); tok = null; }
    else if (row.clearToken !== undefined && row.clearToken !== false) invalid();
    if (prior.get(id) && prior.get(id).url !== url && !row.token && row.clearToken !== true) invalid();
    return { id, label: label.trim(), url, token: tok, type };
  });
}
function sites(value) {
  if (!Array.isArray(value) || value.length > 100 ||
      value.some(row => !object(row) || Object.keys(row).length !== 4 ||
         Object.keys(row).some(k => !['engineId','siteId','domain','label'].includes(k)))) invalid();
  const clean = opsSites({ DOT_OPS_SITES_JSON: JSON.stringify(value) });
  if (clean.length !== value.length) invalid();
  return clean;
}
function patch(input, current = {}, persisted = false) {
  if (!object(input) || Object.keys(input).some(k => !has(fields, k))) invalid();
  const result = {};
  const validators = { url: endpoint, gfsUrl: endpoint, token, gfsToken: token, gscProperty: gsc,
    enabled:boolean,allowWrites:boolean,keyword:boolean,searchSync:boolean,sites,
    time:clockTime,competitorDay:weekDay,backlinkDay:weekDay,keywordDay:monthDay };
  for (const section of Object.keys(fields)) {
    const delta = has(input, section) ? input[section] : {};
    if (!object(delta) || Object.keys(delta).some(k => !fields[section].includes(k) ||
        (persisted && k.startsWith('clear')))) invalid();
    const data = { ...current[section] };
    for (const [key, value] of Object.entries(delta)) {
      if (key === 'instances') { data.instances = instances(value, current[section]?.instances, persisted); continue; }
      if (key === 'items') { data.items = integrationItems(value, current[section]?.items, persisted); continue; }
      if (key.startsWith('clear')) { boolean(value); continue; }
      if (persisted && value === null && ['token','gfsToken'].includes(key)) { data[key] = null; continue; }
      if (!persisted && typeof value === 'string' && !value.trim() && key !== 'sites' &&
          !['enabled','allowWrites','keyword','searchSync','time','competitorDay','backlinkDay','keywordDay'].includes(key)) continue;
      data[key] = (section === 'mcp' && key === 'token' ? inboundToken : validators[key])(value);
    }
    const secret = ['gfs','mcp'].includes(section) ? 'token' : section === 'pilot' ? 'gfsToken' : null;
    if (secret && delta[section === 'pilot' ? 'clearGfsToken' : 'clearToken'] === true) {
      if (typeof delta[secret] === 'string' && delta[secret].trim()) invalid();
      data[secret] = null;
    }
    result[section] = data;
  }
  return result;
}
function withDb(env, write, cb) {
  if (typeof env.JOT_DATA !== 'string' || !isAbsolute(env.JOT_DATA)) {
    if (write) throw Error();
    return cb(null);
  }
  const root = env.JOT_DATA;
  const file = join(root, 'workspace-settings.sqlite');
  let created = false;
  if (write) {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    try {
      closeSync(openSync(file, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600));
      created = true;
    } catch (err) { if (err.code !== 'EEXIST') throw err; }
  }
  let stat;
  try { stat = lstatSync(file); } catch (e) { if (!write && e.code === 'ENOENT') return cb(null); throw e; }
  if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o777) !== 0o600) throw Error();
  const db = new DatabaseSync(file, { readOnly: !write });
  try { db.exec('PRAGMA busy_timeout=3000; PRAGMA trusted_schema=OFF'); return cb(db, created); }
  finally { db.close(); }
}
function load(db) {
  if (!db) return {};
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='workspace_settings'").get()) throw Error();
  const rows = db.prepare('SELECT id,value FROM workspace_settings LIMIT 2').all();
  if (rows.length !== 1 || rows[0].id !== 1 || typeof rows[0].value !== 'string' || rows[0].value.length > 262144) throw Error();
  try { return patch(JSON.parse(rows[0].value), {}, true); } catch { throw Error(); }
}
function apply(env, settings) {
  const output = { ...env };
  if (has(settings.gfs ?? {}, 'instances')) {
    if (settings.gfs.instances?.length) output.DOT_GFS_INSTANCES_JSON = JSON.stringify(settings.gfs.instances);
    else delete output.DOT_GFS_INSTANCES_JSON;
  }
  if (has(settings.integrations ?? {}, 'items')) {
    if (settings.integrations.items?.length) output.DOT_MCP_INTEGRATIONS_JSON = JSON.stringify(settings.integrations.items);
    else delete output.DOT_MCP_INTEGRATIONS_JSON;
  }
  for (const [section, pairs] of Object.entries(maps)) {
    for (const [key, name] of Object.entries(pairs)) {
      if (!has(settings[section] ?? {}, key)) continue;
      const value = settings[section][key];
      if (section === 'gfs' && key === 'token') delete output[fileToken];
      if (value === null) delete output[name];
      else if (typeof value === 'boolean') output[name] = value ? '1' : '0';
      else output[name] = key === 'sites' ? JSON.stringify(value) : String(value);
    }
  }
  return output;
}
const safe = (validation, value) => { try { return validation(value); } catch { return ''; } };
function ui(env, status = 'ready') {
  const portfolioUrl = safe(endpoint, env[maps.gfs.url]);
  const pilotUrl = safe(endpoint, env[maps.pilot.gfsUrl]);
  return { status, mcp: { tokenConfigured: typeof env[maps.mcp.token] === 'string' && env[maps.mcp.token].length >= 32 },
    gfs: { url: '', host: portfolioUrl ? new URL(portfolioUrl).host : '',
      endpointConfigured: !!portfolioUrl,
      tokenConfigured: !!safe(token, env[maps.gfs.token]) || !!env[fileToken],
      instances: (() => { try { return (JSON.parse(env.DOT_GFS_INSTANCES_JSON || '[]')).map(x => ({
        id: x.id, label: x.label, host: safe(endpoint, x.url) ? new URL(x.url).host : '',
        endpointConfigured: !!safe(endpoint, x.url), tokenConfigured: !!safe(token, x.token) })); } catch { return []; } })() },
    integrations: (() => { try { return (JSON.parse(env.DOT_MCP_INTEGRATIONS_JSON || '[]')).map(x => ({
        id: x.id, label: x.label, type: integrationTypes.includes(x.type) ? x.type : 'mcp',
        host: safe(endpoint, x.url) ? new URL(x.url).host : '',
        endpointConfigured: !!safe(endpoint, x.url), tokenConfigured: !!safe(token, x.token) })); } catch { return []; } })(),
    ops: { enabled: env[maps.ops.enabled] === '1', allowWrites: env[maps.ops.allowWrites] === '1',
      keyword: env[maps.ops.keyword] === '1', sites: opsSites(env), searchSync:env[maps.ops.searchSync]==='1',
      time:safe(clockTime,env[maps.ops.time])||'18:00',
      competitorDay:safe(weekDay,env[maps.ops.competitorDay])||'Mon',
      backlinkDay:safe(weekDay,env[maps.ops.backlinkDay])||'Thu',
      keywordDay:safe(monthDay,Number(env[maps.ops.keywordDay]))||1 },
    pilot: { gscProperty: safe(gsc, env[maps.pilot.gscProperty]), gfsUrl: '',
      gfsHost: pilotUrl ? new URL(pilotUrl).host : '', gfsEndpointConfigured: !!pilotUrl,
      gfsTokenConfigured: !!safe(token, env[maps.pilot.gfsToken]) } };
}
function guardEndpointChange(input, before, after) {
  for (const [section, urlKey, tokenKey, clearKey] of [
    ['gfs', 'url', 'token', 'clearToken'], ['pilot', 'gfsUrl', 'gfsToken', 'clearGfsToken'],
  ]) {
    const name = maps[section][urlKey];
    if (before[name] !== after[name] && !input[section]?.[clearKey] &&
        !safe(token, input[section]?.[tokenKey])) invalid();
  }
}
export function readWorkspaceSettings(env = process.env) {
  try { return ui(apply(env, withDb(env, false, load))); }
  catch { return { ...ui({}, 'error'), reason: 'workspace_settings_unavailable' }; }
}
export function effectiveWorkspaceEnv(env = process.env) {
  try { return apply(env, withDb(env, false, load)); }
  catch {
    const result = { ...env };
    for (const section of Object.values(maps)) for (const name of Object.values(section)) delete result[name];
    delete result[fileToken]; delete result.DOT_GFS_INSTANCES_JSON; delete result.DOT_MCP_INTEGRATIONS_JSON;
    return result;
  }
}
export function saveWorkspaceSettings(input, env = process.env) {
  try {
    const initial = withDb(env, false, load);
    guardEndpointChange(input, apply(env, initial), apply(env, patch(input, initial)));
    return withDb(env, true, (db, created) => {
      db.exec('BEGIN IMMEDIATE');
      try {
        // Only a newly created, empty SQLite database may be initialized.
        const hasTable = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='workspace_settings'").get();
        if (!hasTable && !created) throw Error();
        const current = hasTable ? load(db) : {};
        const next = patch(input, current);
        guardEndpointChange(input, apply(env, current), apply(env, next));
        db.exec('CREATE TABLE IF NOT EXISTS workspace_settings(id INTEGER PRIMARY KEY CHECK(id=1), value TEXT NOT NULL) STRICT');
        const value = JSON.stringify(next);
        if (value.length > 262144) invalid();
        db.prepare('INSERT INTO workspace_settings VALUES(1,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value').run(value);
        db.exec('COMMIT');
        if (input?.gfs || input?.ops?.sites !== undefined) invalidateGfsRegistry();
        // 站点清单（选中站 / GFS 引擎与令牌）真的变了才报 registryChanged，
        // 调用方据此马上拉一轮 GSC/Bing/PVUV，不然新站要等 6 小时那轮才进归档
        const registryOf = s => JSON.stringify({ sites: s.ops?.sites ?? null, gfs: s.gfs ?? null });
        const registryChanged = registryOf(current) !== registryOf(next);
        return { ...ui(apply(env, next)), ...(registryChanged ? { registryChanged: true } : {}) };
      } catch (err) { db.exec('ROLLBACK'); throw err; }
    });
  } catch (err) { return error(err instanceof InvalidInput ? 'invalid_workspace_settings' : 'workspace_settings_unavailable'); }
}
