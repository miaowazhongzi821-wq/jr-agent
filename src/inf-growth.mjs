import crypto from 'node:crypto';
import fs from 'node:fs';
import { isIP } from 'node:net';
import path from 'node:path';
import { ROOT } from './config.mjs';
import { opsSites } from '../integrations/dot-mcp/ops-ledger.mjs';
import { effectiveWorkspaceEnv } from '../integrations/dot-mcp/workspace-settings.mjs';

export const GROWTH_KINDS = Object.freeze(['competitor', 'qa', 'experiment']);
export const GROWTH_STATUSES = Object.freeze(['open', 'watching', 'testing', 'verified', 'blocked', 'closed']);
export const GROWTH_OUTCOMES = Object.freeze(['', 'effective', 'ineffective', 'inconclusive', 'fixed', 'wontfix']);

const KIND_SET = new Set(GROWTH_KINDS);
const STATUS_SET = new Set(GROWTH_STATUSES);
const DONE_STATUS_SET = new Set(['verified', 'closed']);
const OUTCOME_SET = new Set(GROWTH_OUTCOMES);

const KEY_RE = /^[a-zA-Z0-9._:-]{1,90}$/;
const DUE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TASK_ID_RE = /^T-[A-Za-z0-9_-]{1,32}$/;
const SECRET_PARAM_RE = /(?:token|key|secret|auth|password|sig|cookie|session)/i;
const CTRL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const STORE_FILENAME = 'inf-growth.json';
const LOCK_STALE_MS = 10_000;
const LOCK_WAIT_MS = 3_000;

export class GrowthError extends Error {
  constructor(message, status = 400, code = 'invalid_input') {
    super(message);
    this.name = 'GrowthError';
    this.status = status;
    this.code = code;
  }
}

function badRequest(message, code = 'invalid_input') {
  return new GrowthError(message, 400, code);
}

function conflict(message, code = 'growth_conflict') {
  return new GrowthError(message, 409, code);
}

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function dataDirOf(env = process.env) {
  const raw = env && typeof env.JOT_DATA === 'string' && env.JOT_DATA.trim()
    ? env.JOT_DATA.trim()
    : '';
  return raw || path.join(ROOT, 'data');
}

function storePathOf(env) {
  return path.join(dataDirOf(env), STORE_FILENAME);
}

function isValidCalendarDate(s) {
  if (!DUE_RE.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

function isPrivateOrReservedIPv4(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b, c] = parts;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // 192.0.0.0/24, TEST-NET-1
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast & reserved
  return false;
}

function isPrivateOrReservedIPv6(rawHost) {
  const host = rawHost.toLowerCase();
  if (host === '::' || host === '::1') return true;
  if (host.startsWith('fc') || host.startsWith('fd')) return true; // fc00::/7 ULA
  if (/^fe[89ab]/.test(host)) return true; // fe80::/10 link-local
  if (host.startsWith('ff')) return true; // multicast
  if (host.startsWith('::ffff:')) {
    const tail = host.slice('::ffff:'.length);
    if (isIP(tail) === 4) return isPrivateOrReservedIPv4(tail);
    // hex form e.g. ::ffff:7f00:1
    const hexParts = tail.split(':');
    if (hexParts.length === 2 && hexParts.every((p) => /^[0-9a-f]{1,4}$/.test(p))) {
      const hi = parseInt(hexParts[0], 16);
      const lo = parseInt(hexParts[1], 16);
      const mapped = `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
      return isPrivateOrReservedIPv4(mapped);
    }
    return true;
  }
  return false;
}

export function validateSafeUrl(raw) {
  if (raw === undefined || raw === null || raw === '') return '';
  if (typeof raw !== 'string') throw badRequest('链接必须是字符串', 'invalid_url');
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed.length > 500) throw badRequest('链接长度不能超过 500 字符', 'invalid_url');
  if (CTRL_CHAR_RE.test(trimmed) || /[\s\\]/.test(trimmed)) {
    throw badRequest('链接包含非法字符', 'invalid_url');
  }
  if (/^(?:javascript|data|file|vbscript|blob):/i.test(trimmed)) {
    throw badRequest('不支持的链接协议', 'invalid_url');
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw badRequest('链接格式无效', 'invalid_url');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw badRequest('链接仅支持 http 或 https 协议', 'invalid_url');
  }
  if (parsed.username || parsed.password) {
    throw badRequest('链接不能包含内嵌账号密码', 'invalid_url');
  }

  const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
  const unbracketed = host.replace(/^\[|\]$/g, '');
  if (!unbracketed) throw badRequest('链接缺少有效域名', 'invalid_url');

  if (
    unbracketed === 'localhost' ||
    unbracketed.endsWith('.localhost') ||
    unbracketed.endsWith('.local') ||
    unbracketed.endsWith('.lan') ||
    unbracketed.endsWith('.internal') ||
    unbracketed.endsWith('.home.arpa') ||
    unbracketed.endsWith('.onion')
  ) {
    throw badRequest('不允许填写本地或内网地址', 'unsafe_url');
  }

  // Reject single-integer or hex IPv4 encodings (e.g. http://2130706433 or http://0x7f000001)
  if (/^(?:\d+|0x[0-9a-f]+)$/i.test(unbracketed)) {
    throw badRequest('不允许填写数字 IP 地址', 'unsafe_url');
  }

  const ipVer = isIP(unbracketed);
  if (ipVer === 4 && isPrivateOrReservedIPv4(unbracketed)) {
    throw badRequest('不允许填写私有或回环 IP 地址', 'unsafe_url');
  }
  if (ipVer === 6 && isPrivateOrReservedIPv6(unbracketed)) {
    throw badRequest('不允许填写私有或回环 IPv6 地址', 'unsafe_url');
  }

  for (const key of parsed.searchParams.keys()) {
    if (SECRET_PARAM_RE.test(key)) {
      throw badRequest('链接查询参数不能包含敏感字段名', 'unsafe_url');
    }
  }

  return parsed.href;
}

function cleanString(value, field, { required = false, max = 2000 } = {}) {
  if (value === undefined || value === null) {
    if (required) throw badRequest(`${field} 不能为空`);
    return '';
  }
  if (typeof value !== 'string') throw badRequest(`${field} 必须是字符串`);
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)) {
    throw badRequest(`${field} 包含非法控制字符`);
  }
  const trimmed = value.trim();
  if (required && !trimmed) throw badRequest(`${field} 不能为空`);
  if (trimmed.length > max) throw badRequest(`${field} 长度不能超过 ${max} 字符`);
  return trimmed;
}

function normalizeDue(value) {
  const s = cleanString(value, 'due', { required: false, max: 10 });
  if (!s) return '';
  if (!isValidCalendarDate(s)) throw badRequest('due 必须是有效的 YYYY-MM-DD 日期', 'invalid_due');
  return s;
}

function normalizeActor(actor) {
  if (typeof actor !== 'string') return '站长';
  const s = actor.trim().slice(0, 60);
  return s || '站长';
}

function sleepSync(ms) {
  const buf = new SharedArrayBuffer(4);
  const arr = new Int32Array(buf);
  Atomics.wait(arr, 0, 0, ms);
}

function withStoreLock(storePath, fn) {
  const dir = path.dirname(storePath);
  fs.mkdirSync(dir, { recursive: true });
  const lockPath = `${storePath}.lock`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  let fd;
  while (fd === undefined) {
    try {
      fd = fs.openSync(lockPath, 'wx');
      fs.writeFileSync(fd, `${process.pid}\n${Date.now()}\n`);
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      try {
        const st = fs.statSync(lockPath);
        if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch {}
      if (Date.now() >= deadline) {
        throw conflict('增长中心存储繁忙，请稍后重试', 'storage_busy');
      }
      sleepSync(20);
    }
  }
  try {
    return fn();
  } finally {
    try { fs.closeSync(fd); } catch {}
    try { fs.unlinkSync(lockPath); } catch {}
  }
}

function readItems(storePath) {
  if (!fs.existsSync(storePath)) return [];
  let raw;
  try {
    raw = fs.readFileSync(storePath, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') return [];
    throw new GrowthError('读取增长中心数据失败', 400, 'storage_read_error');
  }
  if (!raw.trim()) return [];
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw conflict('增长中心数据文件已损坏，请先人工检查修复', 'storage_corrupt');
  }
  if (Array.isArray(parsed)) return parsed;
  if (isPlainObject(parsed) && Array.isArray(parsed.items)) return parsed.items;
  throw conflict('增长中心数据格式异常', 'storage_corrupt');
}

function writeItemsAtomic(storePath, items) {
  const dir = path.dirname(storePath);
  fs.mkdirSync(dir, { recursive: true });
  const rand = crypto.randomBytes(6).toString('hex');
  const tmp = `${storePath}.${process.pid}.${rand}.tmp`;
  const payload = `${JSON.stringify({ version: 1, items }, null, 2)}\n`;
  try {
    fs.writeFileSync(tmp, payload, 'utf8');
    fs.renameSync(tmp, storePath);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch {}
    throw err;
  }
}

function allowedSiteMap(env) {
  const sites = opsSites(env);
  const byDomain = new Map();
  for (const s of sites) {
    byDomain.set(s.domain.toLowerCase(), s);
  }
  return { sites, byDomain };
}

function normalizeCreateInput(input, env) {
  if (!isPlainObject(input)) throw badRequest('请求参数必须是对象');
  const { sites, byDomain } = allowedSiteMap(env);
  if (!sites.length) {
    throw badRequest('尚未配置允许的站点白名单（DOT_OPS_SITES_JSON）', 'not_configured');
  }

  const kind = cleanString(input.kind, 'kind', { required: true, max: 32 }).toLowerCase();
  if (!KIND_SET.has(kind)) {
    throw badRequest('kind 仅支持 competitor、qa 或 experiment', 'invalid_kind');
  }

  const site = cleanString(input.site, 'site', { required: true, max: 253 }).toLowerCase();
  if (!byDomain.has(site)) {
    throw badRequest('站点不在允许的白名单内', 'site_not_allowed');
  }

  const key = cleanString(input.key, 'key', { required: true, max: 90 });
  if (!KEY_RE.test(key)) {
    throw badRequest('key 仅支持字母、数字及 . _ : -，长度 1–90', 'invalid_key');
  }

  const title = cleanString(input.title, 'title', { required: true, max: 80 });
  const detail = cleanString(input.detail, 'detail', { required: true, max: 2000 });
  const evidence = cleanString(input.evidence, 'evidence', { required: true, max: 2000 });
  const url = validateSafeUrl(input.url);
  const due = normalizeDue(input.due);
  const metric = cleanString(input.metric, 'metric', { required: false, max: 80 });
  const baseline = cleanString(input.baseline, 'baseline', { required: false, max: 200 });
  const target = cleanString(input.target, 'target', { required: false, max: 200 });

  return { kind, site, key, title, detail, evidence, url, due, metric, baseline, target };
}

function canonicalPayloadEqual(existing, normalized) {
  const fields = ['kind', 'site', 'key', 'title', 'detail', 'evidence', 'url', 'due', 'metric', 'baseline', 'target'];
  return fields.every((f) => (existing[f] ?? '') === (normalized[f] ?? ''));
}

function buildCounts(items) {
  const counts = { competitor: 0, qa: 0, experiment: 0, open: 0, done: 0 };
  for (const item of items) {
    if (item.kind === 'competitor') counts.competitor += 1;
    else if (item.kind === 'qa') counts.qa += 1;
    else if (item.kind === 'experiment') counts.experiment += 1;

    if (DONE_STATUS_SET.has(item.status)) counts.done += 1;
    else counts.open += 1;
  }
  return counts;
}

export function listGrowth({ kind, site, env = effectiveWorkspaceEnv() } = {}) {
  const { sites, byDomain } = allowedSiteMap(env);
  const status = sites.length ? 'ready' : 'not_configured';

  let normKind = '';
  if (kind !== undefined && kind !== null && kind !== '') {
    normKind = String(kind).trim().toLowerCase();
    if (!KIND_SET.has(normKind)) {
      throw badRequest('kind 仅支持 competitor、qa 或 experiment', 'invalid_kind');
    }
  }

  let normSite = '';
  if (site !== undefined && site !== null && site !== '') {
    normSite = String(site).trim().toLowerCase();
  }

  const allItems = readItems(storePathOf(env))
    .filter((item) => byDomain.has(String(item.site || '').toLowerCase()));
  const siteScoped = normSite
    ? allItems.filter((item) => String(item.site || '').toLowerCase() === normSite)
    : allItems;
  const counts = buildCounts(siteScoped);

  const items = siteScoped
    .filter((item) => (!normKind || item.kind === normKind))
    .slice()
    .sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')));

  return { status, sites, items, counts };
}

export function submitGrowth(input, actor = '站长', { env = effectiveWorkspaceEnv() } = {}) {
  const normalized = normalizeCreateInput(input, env);
  const who = normalizeActor(actor);
  const storePath = storePathOf(env);

  return withStoreLock(storePath, () => {
    const items = readItems(storePath);
    const existing = items.find(
      (x) => x.kind === normalized.kind && x.site === normalized.site && x.key === normalized.key,
    );
    if (existing) {
      if (canonicalPayloadEqual(existing, normalized)) {
        return { item: { ...existing }, duplicate: true };
      }
      throw conflict('相同 (kind, site, key) 的记录已存在且内容不一致', 'growth_conflict');
    }

    const now = new Date().toISOString();
    const item = {
      id: `gr_${crypto.randomBytes(6).toString('hex')}`,
      ...normalized,
      status: 'open',
      outcome: '',
      outcome_note: '',
      linked_task_id: '',
      created_by: who,
      updated_by: who,
      created_at: now,
      updated_at: now,
    };
    items.push(item);
    writeItemsAtomic(storePath, items);
    return { item: { ...item }, duplicate: false };
  });
}

export function updateGrowth(input, actor = '站长', { env = effectiveWorkspaceEnv() } = {}) {
  if (!isPlainObject(input)) throw badRequest('请求参数必须是对象');
  const { sites, byDomain } = allowedSiteMap(env);
  if (!sites.length) {
    throw badRequest('尚未配置允许的站点白名单（DOT_OPS_SITES_JSON）', 'not_configured');
  }
  const id = cleanString(input.id, 'id', { required: true, max: 64 });
  const who = normalizeActor(actor);
  const storePath = storePathOf(env);

  const patch = {};
  if (Object.prototype.hasOwnProperty.call(input, 'status')) {
    const status = cleanString(input.status, 'status', { required: true, max: 32 }).toLowerCase();
    if (!STATUS_SET.has(status)) {
      throw badRequest('status 不在允许的状态范围内', 'invalid_status');
    }
    patch.status = status;
  }
  if (Object.prototype.hasOwnProperty.call(input, 'outcome')) {
    const outcome = cleanString(input.outcome, 'outcome', { required: false, max: 32 }).toLowerCase();
    if (!OUTCOME_SET.has(outcome)) {
      throw badRequest('outcome 不在允许的结果范围内', 'invalid_outcome');
    }
    patch.outcome = outcome;
  }
  if (Object.prototype.hasOwnProperty.call(input, 'outcome_note')) {
    patch.outcome_note = cleanString(input.outcome_note, 'outcome_note', { required: false, max: 1000 });
  }
  if (Object.prototype.hasOwnProperty.call(input, 'due')) {
    patch.due = normalizeDue(input.due);
  }
  if (Object.prototype.hasOwnProperty.call(input, 'evidence')) {
    patch.evidence = cleanString(input.evidence, 'evidence', { required: true, max: 2000 });
  }
  if (Object.prototype.hasOwnProperty.call(input, 'detail')) {
    patch.detail = cleanString(input.detail, 'detail', { required: true, max: 2000 });
  }
  if (Object.prototype.hasOwnProperty.call(input, 'linked_task_id')) {
    const taskId = cleanString(input.linked_task_id, 'linked_task_id', { required: false, max: 40 });
    if (taskId && !TASK_ID_RE.test(taskId)) {
      throw badRequest('linked_task_id 格式无效（应为 T-xxxx）', 'invalid_task_id');
    }
    patch.linked_task_id = taskId;
  }

  return withStoreLock(storePath, () => {
    const items = readItems(storePath);
    const idx = items.findIndex((x) => x.id === id);
    if (idx === -1) {
      throw badRequest('未找到对应的增长中心记录', 'not_found');
    }
    if (!byDomain.has(String(items[idx].site || '').toLowerCase())) {
      throw badRequest('站点不在允许的白名单内', 'site_not_allowed');
    }
    const updated = {
      ...items[idx],
      ...patch,
      updated_by: who,
      updated_at: new Date().toISOString(),
    };
    items[idx] = updated;
    writeItemsAtomic(storePath, items);
    return { item: { ...updated } };
  });
}
