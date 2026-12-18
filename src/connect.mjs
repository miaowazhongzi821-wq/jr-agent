import { effectiveWorkspaceEnv, readWorkspaceSettings } from '../integrations/dot-mcp/workspace-settings.mjs';
// “接数据”页：站点档案、Plausible 访客、Google 搜索（GSC）、Bing 搜索，一样一张卡片。
//
// - 密钥存在 data/connect/（只有自己能读，0600），页面上只看得到“已填，末尾 xxxx”，存进去就不再给出来；
//   GSC 的服务账号只给看邮箱和项目名（要拿邮箱去 Search Console 加用户），私钥从不出去
// - “试一下”当场去查一次，说清读到了什么：Plausible 每个站昨天的访客；GSC、Bing 能读哪些站、和站点档案对不对得上
// - GSC、Bing 要先存进本地归档才看得到：inf-agent 开着时 GSC 大约每小时、Bing 每 6 小时在后台拉一次
//   （单独一个进程，不卡页面；同一时间只跑一个），也可以点“现在同步”
// - 本机原来就有档案、归档、取数脚本的（~/.config 下自己维护的），接着用原来的，这里只显示在用哪个
// - 业务库（各站 Supabase 的只读账号）和 GA4 两张卡片在 connect-db.mjs
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { dirs } from './config.mjs';
import { CONNECT_DIR, CONNECTORS, KEYS, OWN, bingSource, exists, gfsSource, gscSource, mailSource, plausibleSource, sitesSource, tilde } from './connect-files.mjs';
import { mailCard, mailConfigured } from './connect-mail.mjs';
import { dbCard, ga4Card } from './connect-db.mjs';
import { bingOverview } from './bing.mjs';
import { gscOverview, loadSqlite } from './gsc.mjs';
import { redact } from './redact.mjs';
import { fillSiteFields, registryInfo, registrySites, removeSite, saveSite } from './registry.mjs';
import { currentGfsRegistry, gfsRegistryConflicts, gfsRegistryStatus, refreshGfsRegistry } from './gfs-site-registry.mjs';
import { resetKnownSecrets } from './secrets.mjs';
import { clearTrafficCache, listTrafficSites, trafficStats } from './traffic.mjs';
import { checkHost, DEFAULT_HOST } from '../connectors/plausible-stats.mjs';
import { check as gscCheck, GscSyncError, parseKey as parseGscKey, readKey as readGscKey, SCOPE as GSC_SCOPE, tokenUrl as googleTokenUrl } from '../connectors/gsc-archive.mjs';
import { check as bingCheck, BingSyncError, KEY_RE as BING_KEY_RE, readKey as readBingKey } from '../connectors/bing-archive.mjs';

export const SOURCES = ['plausible', 'gsc', 'bing'];
const SYNCED = ['gsc', 'bing', 'mail', 'gfs']; // gfs：PVUV 日采落库，无接数据卡片，只调度 // mail：客服邮件，卡片和存、删、试在 connect-mail.mjs
const DEMO = () => process.env.JOT_DEMO === '1';
const STATE = () => path.join(dirs.state, 'connect.json');
// 后台多久拉一次；第一次开着 inf-agent 时过 15 秒先拉一次
const EVERY = { gsc: 55 * 60_000, bing: 6 * 3600_000 - 5 * 60_000, mail: 9 * 60_000, gfs: 6 * 3600_000 - 5 * 60_000 };
const TIMEOUT = { gsc: 2 * 3600_000, bing: 30 * 60_000, mail: 20 * 60_000, gfs: 30 * 60_000 };
const TICK = 5 * 60_000;
const FIRST_TICK = 15_000;

const fail = (msg, status = 400) => Object.assign(new Error(msg), { status });
const clean = (s, n = 300) => redact(String(s ?? '')).text.replace(/\s+/g, ' ').trim().slice(0, n);

// ---------- 状态文件：上次试的结果、上次同步的结果（不含密钥） ----------

function readState() {
  try {
    const s = JSON.parse(fs.readFileSync(STATE(), 'utf8'));
    return s && typeof s === 'object' ? s : {};
  } catch {
    return {};
  }
}

function writeState(fn) {
  const s = readState();
  fn(s);
  fs.mkdirSync(path.dirname(STATE()), { recursive: true });
  const tmp = `${STATE()}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(s, null, 2)}\n`);
  fs.renameSync(tmp, STATE());
  return s;
}

const remember = (src, key, value) => writeState((s) => {
  s[src] = { ...(s[src] || {}), [key]: value };
});

// ---------- 密钥文件 ----------

function writeSecret(file, text) {
  fs.mkdirSync(CONNECT_DIR, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(CONNECT_DIR, 0o700);
  } catch {}
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
  // 新存的值也要能被遮掉，换了 Plausible 密钥后流量页要重新查
  resetKnownSecrets();
  clearTrafficCache();
}

const readText = (file) => {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
};

/** 只给看最后 4 位 */
const tail = (s) => (s && s.length >= 12 ? s.slice(-4) : null);

function plausibleConfig() {
  const text = readText(KEYS.plausible);
  if (text === null) return null;
  try {
    const c = JSON.parse(text);
    return { host: typeof c.host === 'string' ? c.host : DEFAULT_HOST, apiKey: typeof c.api_key === 'string' ? c.api_key : '', timezone: typeof c.timezone === 'string' ? c.timezone : null, raw: c };
  } catch {
    return { host: DEFAULT_HOST, apiKey: '', broken: true, raw: {} };
  }
}

function gscKeyInfo() {
  const text = readText(KEYS.gsc);
  if (text === null) return null;
  try {
    const k = parseGscKey(text);
    return { type: k.type || 'service_account', client_email: k.client_email, project_id: k.project_id,
      oauth_client_id: k.type === 'oauth' ? k.client_id : null,
      oauth_authorized: k.type === 'oauth' ? Boolean(k.refresh_token) : null };
  } catch (e) {
    return { broken: e.message };
  }
}

const bingKey = () => {
  const t = readText(KEYS.bing);
  return t === null ? null : t.trim();
};

// ---------- 状态（给页面看，从不带密钥） ----------

const family = (t) => (/shipany/i.test(t || '') ? 'shipany' : /mksaas/i.test(t || '') ? 'mksaas' : t ? 'other' : '');
// 业务库、GA4 两张卡片（connect-db.mjs）共用的
export { clean, DEMO, fail, family, readState, remember, tail, writeSecret, writeState };

function sitesCard() {
  const info = registryInfo();
  const sites = registrySites().map((s) => ({
    domain: s.domain,
    status: s.status,
    project: s.project,
    dir: s.dir ? tilde(s.dir) : null,
    template: family(s.template),
    template_raw: s.template,
    timezone: s.timezone,
    gsc: s.gsc,
    gscAccess: s.gscAccess,
    ...(s.gfs ? { gfs: s.gfs, gfsOnly: s.gfsOnly === true } : {}),
  }));
  return { status: sites.length ? 'on' : 'off', from: info.from, file: tilde(info.file), writable: info.writable && !DEMO(), sites,
    gfsConflicts: gfsRegistryConflicts(), gfsStatus: gfsRegistryStatus() };
}

/** 这个来源用的是哪里的：own（这里填的）、legacy（本机原来的）、env（环境变量指定，示例和测试） */
function sourceOf(src) {
  if (src === 'plausible') return plausibleSource();
  if (src === 'mail') return mailSource();
  if (src === 'gfs') return gfsSource();
  return src === 'gsc' ? gscSource() : bingSource();
}

function configured(src) {
  if (src === 'plausible') return Boolean(plausibleConfig()?.apiKey);
  if (src === 'mail') return mailConfigured();
  if (src === 'gsc') {
    const k = gscKeyInfo();
    return Boolean(k && !k.broken && (k.type !== 'oauth' || k.oauth_authorized));
  }
  if (src === 'gfs') {
    const env = effectiveWorkspaceEnv();
    return Boolean((env.DOT_GFS_PORTFOLIO_MCP_URL && (env.DOT_GFS_PORTFOLIO_READ_TOKEN || env.DOT_GFS_PORTFOLIO_TOKEN_FILE)) ||
      env.DOT_GFS_INSTANCES_JSON);
  }
  return Boolean(bingKey());
}

/** 最近一次是成功还是出错：试一下和同步，看后发生的那个 */
export const searchSyncAvailable = () => configured('gsc') || configured('bing');

function latest(st) {
  const items = [st?.test, st?.sync?.finishedAt ? st.sync : null].filter(Boolean);
  items.sort((a, b) => String(b.finishedAt || b.at).localeCompare(String(a.finishedAt || a.at)));
  return items[0] || null;
}

const running = { gsc: null, bing: null, mail: null, gfs: null };

// Authorization, site matching, and archive availability are separate facts.
export function providerConnectStage({ demo, from, configured, broken, archive, test }) {
  if (demo) return 'demo';
  if (from === 'own' && (broken || test?.stage === 'authorization_failed')) return 'authorization_failed';
  if (from === 'own' && test?.ok === false && test.stage !== 'unmatched') return 'check_failed';
  if (from === 'own' && test?.stage === 'unmatched') return 'unmatched';
  if (archive?.latest_data_date) return from === 'own' && !configured ? 'history_only' : 'archive_ready';
  if (from !== 'own') return 'archive_unavailable';
  if (!configured) return 'not_configured';
  if (test?.stage === 'waiting_archive' || test?.ok === true) return 'waiting_archive';
  return 'configured';
}

/** Site hub uses only the existing local diagnostics, never triggers a provider test/sync. */
export function hubSearchEvidence(src, domain, overview) {
  const current = readState()[src] || {};
  const row = overview?.sites?.find(x => x.site === domain);
  const missing = overview?.missing?.find(x => x.site === domain);
  const dated = row?.latest_data_date;
  const matched = s => typeof s === 'string' && s === domain;
  const sync = current.sync;
  const syncAt = sync?.finishedAt || null;
  const test = current.test;
  const lastFailure = syncAt && sync?.ok === false &&
    (sync?.failed?.some(f => matched(f.site)) || !sync?.failed?.length);
  const auth = src === 'gsc' ? gscSource() : bingSource();
  const broken = src === 'gsc' && auth.from === 'own' && gscKeyInfo()?.broken;
  const stage = DEMO() ? 'demo' : broken || test?.stage === 'authorization_failed' ? 'authorization_failed' :
    !configured(src) ? 'not_configured' : lastFailure ? 'sync_failed' :
    test?.ok === false && test?.stage !== 'unmatched' ? 'check_failed' :
    test?.stage === 'unmatched' || sync?.missing?.some(x => matched(typeof x === 'string' ? x : x?.site)) ? 'unmatched' :
    missing?.waiting ? 'waiting_archive' : dated ? 'archive_only' : 'unverified';
  const syncMissing = sync?.missing?.some(x => matched(typeof x === 'string' ? x : x?.site));
  const checked = stage === 'sync_failed' || (stage === 'unmatched' && test?.stage !== 'unmatched' && syncMissing) ? syncAt :
    stage === 'check_failed' || (stage === 'authorization_failed' && test?.stage === 'authorization_failed') ||
    (stage === 'unmatched' && test?.stage === 'unmatched') || (stage === 'waiting_archive' && test?.ok === true) ? test?.at : null;
  return { stage, latest_data_date: typeof dated === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(dated) ? dated : null,
    checked_at: typeof checked === 'string' && Number.isFinite(Date.parse(checked)) ? new Date(checked).toISOString() : null };
}

function gfsConnectStatus() {
  if (DEMO()) return { status: 'demo', selected: 0, usable: 0, unavailable: 0 };
  const cfg = readWorkspaceSettings();
  const selected = Array.isArray(cfg?.ops?.sites) ? cfg.ops.sites.length : 0;
  const rows = currentGfsRegistry();
  const usable = rows ? Array.from(rows.values()).reduce((n, list) => n + list.length, 0) : 0;
  let status = gfsRegistryStatus();
  if (status === 'ready' && usable < selected) status = usable ? 'partial' : 'unavailable';
  return { status, selected, usable, unavailable: Math.max(0, selected - usable) };
}

function card(src, state, archive) {
  const s = sourceOf(src);
  const st = state[src] || {};
  const out = { from: s.from, file: s.file ? tilde(s.file) : null, test: st.test || null, configured: configured(src) };
  if (s.from !== 'own') {
    out.status = s.file && (src === 'plausible' || exists(s.file)) ? 'on' : 'off';
    out.readonly = true;
  } else {
    const last = latest(st);
    out.status = !out.configured ? 'off' : last && last.ok === false ? 'error' : 'on';
  }
  if (src === 'plausible') {
    const c = s.from === 'own' ? plausibleConfig() : null;
    out.host = c?.host || DEFAULT_HOST;
    out.key_tail = c ? tail(c.apiKey) : null;
    if (c?.broken) out.broken = '存的配置读不出来，重新填一次';
  }
  if (src === 'gsc') {
    const k = s.from === 'own' ? gscKeyInfo() : null;
    if (k?.broken) out.broken = k.broken;
    else if (k) Object.assign(out, { client_email: k.client_email, project_id: k.project_id, auth_type: k.type, oauth_client_id: k.oauth_client_id, oauth_authorized: k.oauth_authorized, oauth_redirect_uri: gscOAuthRedirectUri() });
  }
  if (src === 'bing') out.key_tail = s.from === 'own' ? tail(bingKey()) : null;
  if (SYNCED.includes(src)) {
    out.sync = { ...(st.sync || {}), running: Boolean(running[src]), every: src === 'gsc' ? '每小时' : '每 6 小时', auto: syncEnabled(src) };
    out.archive = archive || null;
    out.stage = providerConnectStage({ ...out, demo: DEMO() });
    out.can_sync = s.from !== 'legacy' && Boolean(out.configured) && !DEMO();
  }
  return out;
}

async function archiveInfo(src) {
  try {
    const o = src === 'gsc' ? await gscOverview({ range: '7d', coverage: true, refresh: false }) : await bingOverview({ range: '7d', coverage: true, refresh: false });
    if (!o.available) return { available: false, reason: o.reason || null };
    const dated = o.sites.filter(s => typeof s.latest_data_date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s.latest_data_date))
      .map(s => ({ site: s.site, latest_data_date: s.latest_data_date }))
      .sort((a, b) => b.latest_data_date.localeCompare(a.latest_data_date) || a.site.localeCompare(b.site));
    return { available: true, updated_at: o.updated_at || null, sites: o.sites.length,
      latest_data_date: dated[0]?.latest_data_date || null, coverage: dated.slice(0, 30),
      missing: o.missing.map((m) => m.site).slice(0, 50) };
  } catch (e) {
    return { available: false, reason: clean(e.message, 200) };
  }
}

/** 整页的状态 */
export async function connectStatus() {
  const state = readState();
  await refreshGfsRegistry({ maxWait: 1800 });
  const [gscA, bingA] = await Promise.all([archiveInfo('gsc'), archiveInfo('bing')]);
  return {
    demo: DEMO(),
    node: { version: process.versions.node, sqlite: Boolean(await loadSqlite()) },
    sites: sitesCard(),
    gfs: gfsConnectStatus(),
    plausible: card('plausible', state),
    gsc: card('gsc', state, gscA),
    bing: card('bing', state, bingA),
    db: dbCard(state),
    ga4: ga4Card(state),
    mail: await mailCard({ sync: state.mail?.sync || {}, running: Boolean(running.mail), auto: syncEnabled() }),
  };
}

// ---------- 存、删 ----------

function canWrite(src) {
  if (DEMO()) throw fail('示例里的数据是编的，不能存密钥', 409);
  const s = sourceOf(src);
  if (s.from === 'legacy') throw fail(`现在用的是本机原来的 ${tilde(s.file)}，这里不用填`, 409);
  if (s.from === 'env') throw fail('这一项是用环境变量指定的，这里不改', 409);
}

/** 存密钥。Plausible：{ host, api_key }（api_key 空着就留原来的）；GSC：{ json }；Bing：{ api_key } */
export function saveConnect(src, body = {}) {
  if (!SOURCES.includes(src)) throw fail('没有这一项', 404);
  canWrite(src);
  if (src === 'plausible') {
    let host;
    try {
      host = checkHost(String(body.host || '').trim() || DEFAULT_HOST);
    } catch (e) {
      throw fail(e.message);
    }
    const old = plausibleConfig();
    const key = String(body.api_key ?? '').trim();
    if (key && !/^[A-Za-z0-9_.-]{16,200}$/.test(key)) throw fail('密钥不像 Plausible 的 Stats API Key：要整串复制，前后不要带空格');
    if (!key && !old?.apiKey) throw fail('先填密钥');
    const next = { ...(old?.raw || {}), host, api_key: key || old.apiKey };
    writeSecret(KEYS.plausible, `${JSON.stringify(next, null, 2)}\n`);
  } else if (src === 'gsc' && (body.oauth_client_id || body.oauth_client_secret)) {
    const client_id = String(body.oauth_client_id ?? '').trim();
    const client_secret = String(body.oauth_client_secret ?? '').trim();
    let old = null;
    try { old = parseGscKey(readText(KEYS.gsc) || ''); } catch {}
    const keep = old?.type === 'oauth' && old.client_id === client_id ? old : null;
    const cred = { type: 'oauth', client_id, client_secret: client_secret || keep?.client_secret || '',
      refresh_token: keep?.refresh_token || null, account_email: keep?.client_email || null };
    try { parseGscKey(JSON.stringify(cred)); } catch (e) { throw fail(e.message); }
    writeSecret(KEYS.gsc, `${JSON.stringify(cred, null, 2)}\n`);
  } else if (src === 'gsc') {
    const text = String(body.json ?? '');
    if (!text.trim()) throw fail('先填 OAuth 客户端 ID 和密钥，或选服务账号的 JSON 密钥文件');
    try {
      parseGscKey(text);
    } catch (e) {
      throw fail(e.message);
    }
    writeSecret(KEYS.gsc, text.endsWith('\n') ? text : `${text}\n`);
  } else {
    const key = String(body.api_key ?? '').trim();
    if (!BING_KEY_RE.test(key)) throw fail('不像 Bing 的 API Key：是 32 位左右的字母和数字，整串复制，前后不要带空格');
    writeSecret(KEYS.bing, `${key}\n`);
  }
  writeState((s) => {
    s[src] = { ...(s[src] || {}), savedAt: new Date().toISOString(), test: null };
  });
  return { ok: true };
}


// ---------- GSC OAuth（授权码 + PKCE，refresh token 只存 data/connect 0600） ----------
const GSC_OAUTH_PENDING = () => path.join(CONNECT_DIR, 'gsc-oauth-pending.json');
export const gscOAuthRedirectUri = () => process.env.JOT_GSC_OAUTH_REDIRECT_URI ||
  `${(process.env.JOT_ADMIN_ORIGIN || 'https://sea.heimaomi.com').replace(/\/+$/, '')}/api/connect/gsc/oauth/callback`;

function gscOAuthCred() {
  let k;
  try { k = parseGscKey(readText(KEYS.gsc) || ''); } catch { throw fail('先保存 OAuth 客户端 ID 和密钥'); }
  if (k.type !== 'oauth') throw fail('当前存的不是 OAuth 客户端凭证');
  return k;
}

export function startGscOAuth() {
  canWrite('gsc');
  const cred = gscOAuthCred();
  const state = crypto.randomBytes(32).toString('base64url');
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  writeSecret(GSC_OAUTH_PENDING(), `${JSON.stringify({
    state_hash: crypto.createHash('sha256').update(state).digest('hex'),
    verifier, redirect_uri: gscOAuthRedirectUri(), expires_at: Date.now() + 10 * 60_000,
  })}\n`);
  const q = new URLSearchParams({
    client_id: cred.client_id, redirect_uri: gscOAuthRedirectUri(), response_type: 'code',
    scope: GSC_SCOPE, access_type: 'offline', prompt: 'consent', state,
    code_challenge: challenge, code_challenge_method: 'S256',
  });
  return { auth_url: `https://accounts.google.com/o/oauth2/v2/auth?${q}`, redirect_uri: gscOAuthRedirectUri() };
}

export async function finishGscOAuth({ code, state, error } = {}) {
  canWrite('gsc');
  let pending;
  try { pending = JSON.parse(readText(GSC_OAUTH_PENDING()) || ''); } catch { throw fail('授权已过期，回到接数据页重新点授权'); }
  fs.rmSync(GSC_OAUTH_PENDING(), { force: true });
  if (error) throw fail(`Google 授权未完成：${clean(error, 100)}`);
  const hash = crypto.createHash('sha256').update(String(state || '')).digest('hex');
  if (!code || pending.expires_at < Date.now() || hash !== pending.state_hash) throw fail('授权已过期或校验失败，回到接数据页重新点授权');
  const cred = gscOAuthCred();
  const res = await fetch(googleTokenUrl(), {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, redirect: 'error',
    signal: AbortSignal.timeout(30_000),
    body: new URLSearchParams({ grant_type: 'authorization_code', code: String(code),
      client_id: cred.client_id, client_secret: cred.client_secret,
      redirect_uri: pending.redirect_uri, code_verifier: pending.verifier }),
  }).catch(() => { throw fail('连不上 Google 换 token，稍后再试'); });
  const body = await res.json().catch(() => null);
  if (!res.ok || typeof body?.refresh_token !== 'string') {
    throw fail(body?.error === 'redirect_uri_mismatch'
      ? `Google 客户端还没登记回调地址：到 Google Cloud 该 OAuth 客户端的“已获授权的重定向 URI”添加 ${pending.redirect_uri}`
      : `Google 没给 refresh token（${clean(body?.error || res.status, 100)}），重新授权一次`);
  }
  writeSecret(KEYS.gsc, `${JSON.stringify({ type: 'oauth', client_id: cred.client_id,
    client_secret: cred.client_secret, refresh_token: body.refresh_token,
    account_email: cred.client_email || null }, null, 2)}\n`);
  writeState((s) => { s.gsc = { ...(s.gsc || {}), savedAt: new Date().toISOString(), test: null }; });
  return { ok: true };
}

/** 忘掉这一项的密钥（归档留着） */
export function forgetConnect(src) {
  if (!SOURCES.includes(src)) throw fail('没有这一项', 404);
  canWrite(src);
  try {
    fs.rmSync(KEYS[src], { force: true });
    if (src === 'gsc') fs.rmSync(GSC_OAUTH_PENDING(), { force: true });
  } catch {}
  resetKnownSecrets();
  clearTrafficCache();
  writeState((s) => {
    s[src] = { test: null, sync: s[src]?.sync || null };
  });
  return { ok: true };
}

export function saveRegistrySite(body = {}) {
  if (DEMO()) throw fail('示例里的数据是编的，不能改站点', 409);
  const r = saveSite(body.site || body, { orig: body.orig || null });
  clearTrafficCache();
  return r;
}

export function removeRegistrySite(domain) {
  if (DEMO()) throw fail('示例里的数据是编的，不能改站点', 409);
  const r = removeSite(domain);
  clearTrafficCache();
  return r;
}

// ---------- 试一下 ----------

const yesterday = (rows) => (rows.length >= 2 ? rows[rows.length - 2] : null);

async function testPlausible() {
  await refreshGfsRegistry();
  const s = plausibleSource();
  if (!s.file) throw fail('还没填 Plausible 的密钥');
  clearTrafficCache();
  const registered = registrySites().filter((x) => x.status !== 'paused');
  const listed = await listTrafficSites({ fresh: true });
  if (!listed.length) {
    return { ok: false, error: registered.length ? '取数脚本没列出任何站，检查一下配置' : '站点档案里还没有站，先在上面加一个', sites: [] };
  }
  const list = listed.slice(0, 40);
  const sites = await Promise.all(list.map(async (x) => {
    try {
      const out = await trafficStats({ site: x.domain, metric: 'overview', days: 2, fresh: true });
      const y = yesterday(out.rows || []);
      return { domain: x.domain, date: y?.day || null, visitors: y ? y.visitors : null, timezone: out.timezone || x.timezone };
    } catch (e) {
      return { domain: x.domain, error: clean(e.message, 200) };
    }
  }));
  const ok = sites.some((x) => !x.error);
  const errs = [...new Set(sites.filter((x) => x.error).map((x) => x.error))];
  const listedSet = new Set(listed.map((x) => x.domain));
  return {
    ok,
    error: ok ? null : errs[0] || '一个站都没查到',
    sites,
    more: Math.max(0, listed.length - list.length),
    // 本机原来的脚本有自己的站点名单，档案里有、它没有的单独说
    unlisted: registered.map((x) => x.domain).filter((d) => !listedSet.has(d)),
  };
}

/** GSC：服务账号能读哪些资源、对上了档案里哪些站；对上的顺手把 gsc、gscAccess 写进 inf-agent 自己的档案 */
async function testGsc() {
  await refreshGfsRegistry();
  const s = gscSource();
  if (s.from !== 'own') return archiveTest('gsc');
  const key = readGscKey(KEYS.gsc);
  const r = await gscCheck({ key });
  const fill = {};
  for (const x of r.sites) if (x.siteUrl) fill[x.domain] = { gsc: x.siteUrl, gscAccess: x.permissionLevel };
  const filled = Object.keys(fill).length ? fillSiteFields(fill) : 0;
  const ok = r.sites.some((x) => x.state === 'ok') || (!r.sites.length && r.properties.length > 0);
  return {
    ok,
    error: ok ? null : r.auth_type === 'oauth' ? '授权账号读不到档案里的站：确认授权时选的是有 Search Console 权限的账号' : r.sites.length ? `档案里的站都读不到：在 Search Console 里把 ${r.client_email} 加成受限用户` : r.properties.length ? null : `这个服务账号还读不到任何资源：在 Search Console 里把 ${r.client_email} 加成受限用户`,
    stage: r.sites.some((x) => x.state === 'ok') ? 'waiting_archive' : 'unmatched',
    client_email: r.client_email,
    properties: r.properties.slice(0, 100),
    sites: r.sites,
    filled,
  };
}

async function testBing() {
  await refreshGfsRegistry();
  const s = bingSource();
  if (s.from !== 'own') return archiveTest('bing');
  const r = await bingCheck({ key: readBingKey(KEYS.bing) });
  const ok = r.sites.some((x) => x.state === 'ok') || (!r.sites.length && r.bing.some((x) => x.verified));
  return {
    ok,
    error: ok ? null : r.bing.length ? '档案里的站在 Bing 里都没有或没验证' : 'Bing 里还没有站：先在 Bing Webmaster Tools 里添加并验证（可以从 GSC 导入）',
    stage: r.sites.some((x) => x.state === 'ok') ? 'waiting_archive' : 'unmatched',
    bing: r.bing.slice(0, 100),
    sites: r.sites,
  };
}

/** 用的是本机原来的归档（或环境变量指定的）：只看归档里有什么 */
async function archiveTest(src) {
  const a = await archiveInfo(src);
  return a.available
    ? { ok: true, archive: a, error: null }
    : { ok: false, archive: a, error: a.reason || '还没有归档' };
}

export async function testConnect(src) {
  if (!SOURCES.includes(src)) throw fail('没有这一项', 404);
  if (sourceOf(src).from === 'own' && !configured(src)) throw fail('先把上面的填好、存好再试');
  let result;
  try {
    result = src === 'plausible' ? await testPlausible() : src === 'gsc' ? await testGsc() : await testBing();
  } catch (e) {
    if (e.status && e.status < 500 && e.status !== 404 && e.status !== 502) throw e;
    const authRejected = (e instanceof BingSyncError || e instanceof GscSyncError) &&
      /^(?:Bing 不认这个 API Key|(?:拿不到 token：)?(?:密钥被拒了|Google 不认这把密钥|没有权限（403）))/.test(e.message);
    result = { ok: false, error: clean(e.message), ...(authRejected ? { stage: 'authorization_failed' } : {}) };
  }
  const at = new Date().toISOString();
  // 只记成败和一句话，读到的明细不落盘
  if (!DEMO()) remember(src, 'test', { at, ok: Boolean(result.ok), error: result.error ? clean(result.error) : null,
    ...(['waiting_archive', 'unmatched', 'authorization_failed'].includes(result.stage) ? { stage: result.stage } : {}) });
  return { ...result, at };
}

// ---------- 同步（GSC、Bing 拉进本地归档） ----------

let notify = () => {};

/**
 * 后台自动同步开不开：JOT_CONNECT_SYNC=1 强制开、=0 关；默认正式用时开，测试和示例不开。
 * 容器部署（有 JOT_DATA）默认关，靠工作区设置里的 JR_WEB_SEARCH_SYNC=1 打开：
 * gsc/bing/gfs（PVUV 日采落库）都跟随这一个开关，不然 PVUV 永远不落库。
 */
export function syncEnabled(src) {
  if (DEMO()) return false;
  if (src === 'gsc' || src === 'bing' || src === 'gfs') {
    const setting = effectiveWorkspaceEnv().JR_WEB_SEARCH_SYNC;
    if (setting === '1' || setting === '0') return setting === '1';
  }
  if (process.env.JOT_CONNECT_SYNC === '1') return true;
  if (process.env.JOT_CONNECT_SYNC === '0') return false;
  return !DEMO() && !process.env.NODE_TEST_CONTEXT && !process.env.JOT_DATA;
}

/** 能不能同步：不能的话返回原因 */
async function syncBlocker(src) {
  if (DEMO()) return '示例里不同步';
  const s = sourceOf(src);
  if (s.from === 'legacy') return `用的是本机原来的归档 ${tilde(s.file)}，它自己会更新`;
  if (!configured(src)) return src === 'gsc' ? '先完成 GSC OAuth 授权，或上传服务账号的 JSON 密钥' : src === 'mail' ? '先加一个客服邮箱' : src === 'gfs' ? 'GFS 只读连接还没配置' : '先填 Bing 的 API Key';
  if (!(await loadSqlite())) return `这个 Node 版本（${process.versions.node}）没有 node:sqlite，要 Node 22.13 以上才能存归档`;
  return null;
}

/**
 * 开一次同步（单独一个进程）。full 是手动点的：按天的也马上拉。
 * 已经在跑就不再开；返回 { started, reason }
 */
export async function startSync(src, { full = false } = {}) {
  if (!SYNCED.includes(src)) throw fail('这一项不用同步', 404);
  if (running[src]) return { started: false, running: true };
  const why = await syncBlocker(src);
  if (why) throw fail(why, 409);
  const db = sourceOf(src).file || OWN[src];
  const args = [CONNECTORS[src], '--json', ...(src === 'gfs' ? [] : ['--key', KEYS[src]]), '--db', db, ...(src === 'gsc' && full ? ['--daily'] : [])];
  const startedAt = new Date().toISOString();
  const first = !exists(db);
  const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
  running[src] = child;
  let out = '';
  let err = '';
  child.stdout.on('data', (b) => {
    out = (out + b).slice(-64 * 1024);
  });
  child.stderr.on('data', (b) => {
    err = (err + b).slice(-16 * 1024);
  });
  const timer = setTimeout(() => child.kill('SIGTERM'), TIMEOUT[src]);
  timer.unref?.();
  remember(src, 'sync', { ...(readState()[src]?.sync || {}), startedAt, first, full });
  notify();
  child.on('close', (code, signal) => {
    clearTimeout(timer);
    running[src] = null;
    let summary = null;
    try {
      summary = JSON.parse(out.trim().split('\n').pop() || 'null');
    } catch {}
    const lines = err.trim().split('\n').filter((l) => l && !l.startsWith('提醒：'));
    const failed = (summary?.failed || []).slice(0, 20).map((f) => ({ site: String(f.site), error: clean(f.error, 200) }));
    let error = null;
    if (signal) error = '同步太久没跑完，停掉了，下次接着拉';
    else if (!summary) error = clean(lines.slice(-2).join(' ') || `同步失败（退出码 ${code}）`);
    else if (failed.length) error = `${failed.length} 个${src === 'mail' ? '邮箱' : '站'}没拉成：${failed[0].site} ${failed[0].error}`;
    remember(src, 'sync', {
      startedAt,
      finishedAt: new Date().toISOString(),
      ok: !error,
      skipped: Boolean(summary?.skipped),
      error,
      sites: summary?.sites ?? null,
      rows: summary?.rows ?? null,
      missing: (summary?.missing || []).slice(0, 50),
      failed,
      first,
      full,
    });
    notify();
  });
  child.on('error', () => {});
  return { started: true };
}

/**
 * 站点清单变了（新接 GFS 引擎、增删选中站）马上拉一次，不等 6 小时那轮：
 * 不然新站的 Bing/PVUV 归档里没有，页面和 MCP 快照一直显示 not_configured
 * （site_not_in_archive），看起来像没匹配上。没开自动同步的源不动；
 * 没配置好的源 startSync 会拒，吞掉即可。返回实际开跑的源。
 */
export async function kickRegistrySyncs() {
  const kicked = ['gsc', 'bing', 'gfs'].filter((src) => syncEnabled(src));
  await Promise.all(kicked.map((src) => startSync(src).catch(() => {})));
  return kicked;
}

let timers = [];

/** inf-agent 开着时定时同步。onChange：同步开始、结束时通知页面 */
export function startConnectSync({ onChange } = {}) {
  if (onChange) notify = onChange;
  // 任一源开着就起定时器（容器里 syncEnabled() 无参为假、靠 JR_WEB_SEARCH_SYNC 开的源不能被这道门挡住）
  if (timers.length || DEMO() || (!SYNCED.some((src) => syncEnabled(src)) && process.env.JOT_OPS_HOST_PROCESS !== '1')) return false;
  const tick = async () => {
    const state = readState();
    for (const src of SYNCED) {
      if (!syncEnabled(src) || running[src] || (await syncBlocker(src))) continue;
      const last = state[src]?.sync?.startedAt;
      if (last && Date.now() - Date.parse(last) < EVERY[src]) continue;
      startSync(src).catch(() => {});
    }
  };
  timers = [setTimeout(tick, FIRST_TICK), setInterval(tick, TICK)];
  for (const t of timers) t.unref?.();
  return true;
}

/** 给通知用（测试、手动同步时也要通知页面） */
export function onConnectChange(fn) {
  notify = fn || (() => {});
}

/** 测试用：等正在跑的同步结束 */
export function syncRunning(src) {
  return Boolean(running[src]);
}
