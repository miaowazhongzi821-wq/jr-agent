import crypto from 'node:crypto';
import fs from 'node:fs';
import { isIP } from 'node:net';
import path from 'node:path';
import { ROOT } from './config.mjs';
import { redact } from './redact.mjs';
import { withFileLock } from './tasks.mjs';
import { opsSites } from '../integrations/dot-mcp/ops-ledger.mjs';
import { effectiveWorkspaceEnv } from '../integrations/dot-mcp/workspace-settings.mjs';
import { isValidAgentKey } from '../integrations/dot-mcp/mcp-policy.mjs';

export const KEYWORD_STATUSES = Object.freeze([
  'discovered',
  'seo_review',
  'product_qa',
  'owner_review',
  'needs_evidence',
  'approved_new',
  'attached_site',
  'rejected',
]);

export const KEYWORD_OWNERS = Object.freeze(['dun', 'huangdou', 'landun', 'owner', '']);
export const ACTOR_ROLES = Object.freeze(['dun', 'huangdou', 'landun', 'owner']);
export const KEYWORD_CATEGORIES = Object.freeze(['game', 'tool', 'meme', 'wiki', 'saas', 'other']);
export const SEO_CLASSES = Object.freeze(['unknown', 'a_fresh', 'b_aged', 'crowded']);
export const REVIEW_VERDICTS = Object.freeze(['pass_to_qa', 'to_owner', 'need_more_evidence', 'reject_candidate']);
export const OWNER_DECISIONS = Object.freeze(['approve_new_site', 'attach_existing', 'reject', 'reopen']);

export const ROLE_DISPLAY = Object.freeze({
  dun: 'Dun',
  huangdou: '黄豆儿',
  landun: '蓝墩儿',
  owner: '站长',
});

const STATUS_SET = new Set(KEYWORD_STATUSES);
const OWNER_SET = new Set(KEYWORD_OWNERS);
const ACTOR_ROLE_SET = new Set(ACTOR_ROLES);
const CATEGORY_SET = new Set(KEYWORD_CATEGORIES);
const SEO_CLASS_SET = new Set(SEO_CLASSES);
const VERDICT_SET = new Set(REVIEW_VERDICTS);
const DECISION_SET = new Set(OWNER_DECISIONS);

const HUANGDOU_CLAIM_STATUSES = new Set(['discovered', 'seo_review', 'needs_evidence']);
const LANDUN_CLAIM_STATUSES = new Set(['product_qa']);
const HUANGDOU_VERDICTS = new Set(['pass_to_qa', 'need_more_evidence', 'reject_candidate']);
const LANDUN_VERDICTS = new Set(['to_owner', 'reject_candidate', 'need_more_evidence']);
const TERMINAL_STATUSES = new Set(['approved_new', 'attached_site', 'rejected']);

const DISCOVER_ALLOWED_KEYS = new Set([
  'keyword',
  'key',
  'region',
  'lang',
  'category',
  'intent',
  'source_url',
  'first_seen_at',
  'evidence_summary',
  'metrics',
]);
const CLAIM_ALLOWED_KEYS = new Set(['id', 'action', 'ttl_minutes', 'claim_id']);
const EVIDENCE_ALLOWED_KEYS = new Set(['id', 'claim_id', 'key', 'kind', 'summary', 'url', 'metrics']);
const REVIEW_ALLOWED_KEYS = new Set([
  'id',
  'claim_id',
  'key',
  'verdict',
  'seo_class',
  'reason',
  'metrics',
  'evidence_url',
]);
const DECIDE_ALLOWED_KEYS = new Set(['id', 'expected_version', 'decision', 'reason', 'linked_site']);
const METRICS_ALLOWED_KEYS = new Set([
  'kd',
  'monthly_volume',
  'new_pages_90d',
  'rd_0_5_count',
  'fresh_low_rd_count',
  'top10_weakest_age_days',
  'niche_site_age_days',
  'trend',
]);
const LIST_FILTER_ALLOWED_KEYS = new Set(['status', 'next_owner', 'seo_class', 'q', 'limit', 'offset']);

const KEY_RE = /^[a-zA-Z0-9._:-]{1,90}$/;
const DATE_PREFIX_RE = /^(\d{4})-(\d{2})-(\d{2})(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?Z?)?)?$/;
const REGION_RE = /^[a-z]{2,3}$/;
const LANG_RE = /^[a-z]{2,3}(?:-[a-z0-9]{2,4})?$/;
const CTRL_CHAR_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const URL_CTRL_OR_SPACE_RE = /[\u0000-\u001f\u007f\s\\]/;
const SENSITIVE_PARAM_RE = /(?:token|secret|api[_-]?key|apikey|auth|password|passwd|pwd|sig|signature|cookie|session|credential)/i;
const SENSITIVE_KV_RE = /(?:^|[/?&#;])(?:token|secret|api[_-]?key|apikey|auth|password|passwd|pwd|access_token|refresh_token|id_token|client_secret|credential)\s*=/i;
const EXTRA_SECRET_TEXT_RE = /-----BEGIN [A-Z ]+PRIVATE KEY-----|Bearer\s+[A-Za-z0-9._~+/=-]{8,}|Basic\s+[A-Za-z0-9+/=]{8,}|inf_[A-Za-z0-9_-]{12,}/i;
const LABELLED_SECRET_TEXT_RE = /\b(?:api[_-]?key|client[_-]?secret|access[_-]?token|refresh[_-]?token|auth[_-]?token|password|passwd|secret|token)\s*[:=]\s*\S+/i;

const STORE_FILENAME = 'keyword-pool.json';
const DATA_FORMAT = 1;
const DEFAULT_CLAIM_MINUTES = 120;

/**
 * Domain error for keyword-pool operations with HTTP status and machine-readable code.
 */
export class KeywordPoolError extends Error {
  /**
   * @param {string} message
   * @param {number} [status=400]
   * @param {string} [code='invalid_input']
   */
  constructor(message, status = 400, code = 'invalid_input') {
    super(message);
    this.name = 'KeywordPoolError';
    this.status = status;
    this.code = code;
  }
}

/** Create a 400 Bad Request KeywordPoolError. */
function badRequest(message, code = 'invalid_input') {
  return new KeywordPoolError(message, 400, code);
}

/** Create a 403 Forbidden KeywordPoolError. */
function forbidden(message, code = 'forbidden_role') {
  return new KeywordPoolError(message, 403, code);
}

/** Create a 409 Conflict KeywordPoolError. */
function conflict(message, code = 'keyword_conflict') {
  return new KeywordPoolError(message, 409, code);
}

/** Check whether a value is a non-null plain object. */
function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

/** Assert that an object contains only whitelisted keys. */
function assertAllowedKeys(obj, allowedSet, label = '参数') {
  for (const k of Object.keys(obj)) {
    if (!allowedSet.has(k)) {
      throw badRequest(`${label}包含不支持的字段`, 'unknown_field');
    }
  }
}

/** Resolve JOT_DATA directory from env. */
function dataDirOf(env = process.env) {
  const raw = env && typeof env.JOT_DATA === 'string' && env.JOT_DATA.trim() ? env.JOT_DATA.trim() : '';
  return raw || path.join(ROOT, 'data');
}

/** Resolve full path to keyword-pool.json. */
function storePathOf(env) {
  return path.join(dataDirOf(env), STORE_FILENAME);
}

/** Ensure store parent directory exists and run callback under tasks.mjs file lock. */
function withStoreLock(storePath, fn) {
  fs.mkdirSync(path.dirname(storePath), { recursive: true });
  return withFileLock(storePath, '新词情报池', fn);
}

/** Read and validate keyword-pool.json items; throws 409 storage_corrupt on malformed JSON. */
function readItems(storePath) {
  if (!fs.existsSync(storePath)) return [];
  let raw;
  try {
    raw = fs.readFileSync(storePath, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') return [];
    throw new KeywordPoolError('读取新词池数据失败', 500, 'storage_read_error');
  }
  if (!raw.trim()) {
    throw conflict('新词池数据文件为空白或已截断，请先人工检查修复', 'storage_corrupt');
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw conflict('新词池数据文件已损坏，请先人工检查修复', 'storage_corrupt');
  }
  let items;
  if (Array.isArray(parsed)) {
    items = parsed;
  } else if (
    isPlainObject(parsed) &&
    Array.isArray(parsed.items) &&
    (parsed.dataFormat === undefined || parsed.dataFormat === DATA_FORMAT)
  ) {
    items = parsed.items;
  } else {
    throw conflict('新词池数据格式异常', 'storage_corrupt');
  }
  for (const it of items) {
    if (!isPlainObject(it) || typeof it.id !== 'string' || typeof it.keyword !== 'string') {
      throw conflict('新词池数据条目结构异常', 'storage_corrupt');
    }
  }
  return items;
}

/** Atomically write keyword-pool.json with 0o600 temp file and guaranteed cleanup. */
function writeItemsAtomic(storePath, items) {
  const dir = path.dirname(storePath);
  fs.mkdirSync(dir, { recursive: true });
  const rand = crypto.randomBytes(6).toString('hex');
  const tmp = `${storePath}.${process.pid}.${rand}.tmp`;
  const payload = `${JSON.stringify({ dataFormat: DATA_FORMAT, version: 1, items }, null, 2)}\n`;
  try {
    fs.writeFileSync(tmp, payload, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, storePath);
  } finally {
    try { fs.unlinkSync(tmp); } catch {}
  }
}

/** Check whether text contains suspected credentials or sensitive tokens. */
function hasSecretText(text) {
  if (!text) return false;
  return (
    redact(text).hits > 0 ||
    EXTRA_SECRET_TEXT_RE.test(text) ||
    LABELLED_SECRET_TEXT_RE.test(text) ||
    SENSITIVE_KV_RE.test(text)
  );
}

/** Validate and clean text fields without ever echoing secrets or raw input in errors. */
function cleanText(value, field, { required = false, max = 1200 } = {}) {
  if (value === undefined || value === null) {
    if (required) throw badRequest(`${field} 不能为空`);
    return '';
  }
  if (typeof value !== 'string') throw badRequest(`${field} 必须是字符串`);
  if (CTRL_CHAR_RE.test(value)) {
    throw badRequest(`${field} 包含非法控制字符`);
  }
  const trimmed = value.trim();
  if (required && !trimmed) throw badRequest(`${field} 不能为空`);
  if (trimmed.length > max) throw badRequest(`${field} 长度不能超过 ${max} 字符`);
  if (hasSecretText(trimmed)) {
    throw badRequest(`${field} 包含疑似敏感凭据，已拒绝保存`, 'unsafe_text');
  }
  return trimmed;
}

/** Iteratively percent-decode a URL component safely for credential inspection. */
function safeDecode(raw) {
  let cur = String(raw || '');
  for (let i = 0; i < 3; i += 1) {
    try {
      const next = decodeURIComponent(cur);
      if (next === cur) break;
      cur = next;
    } catch {
      break;
    }
  }
  return cur;
}

/** Check whether an IPv4 address is private, loopback, link-local, or reserved. */
function isPrivateOrReservedIPv4(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b, c] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  if (a >= 224) return true;
  return false;
}

/** Check whether an IPv6 address is private, loopback, link-local, or reserved. */
function isPrivateOrReservedIPv6(rawHost) {
  const host = rawHost.toLowerCase();
  if (host === '::' || host === '::1') return true;
  if (host.startsWith('fc') || host.startsWith('fd')) return true;
  if (/^fe[89ab]/.test(host)) return true;
  if (host.startsWith('ff')) return true;
  if (host.startsWith('::ffff:')) {
    const tail = host.slice('::ffff:'.length);
    if (isIP(tail) === 4) return isPrivateOrReservedIPv4(tail);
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

/**
 * Validate a public HTTPS URL, rejecting http://, javascript:, private/local hosts,
 * embedded userinfo, and plaintext or percent-encoded credentials in path/query/fragment.
 * Never echoes raw input or credentials in error messages.
 *
 * @param {unknown} raw
 * @param {{ required?: boolean }} [options]
 * @returns {string}
 */
export function validatePublicHttpsUrl(raw, { required = false } = {}) {
  if (raw === undefined || raw === null || raw === '') {
    if (required) throw badRequest('链接不能为空，必须为公开 https:// 地址', 'invalid_url');
    return '';
  }
  if (typeof raw !== 'string') throw badRequest('链接必须是字符串', 'invalid_url');
  const trimmed = raw.trim();
  if (!trimmed) {
    if (required) throw badRequest('链接不能为空，必须为公开 https:// 地址', 'invalid_url');
    return '';
  }
  if (trimmed.length > 500) throw badRequest('链接长度不能超过 500 字符', 'invalid_url');
  if (URL_CTRL_OR_SPACE_RE.test(trimmed)) {
    throw badRequest('链接包含非法字符', 'invalid_url');
  }
  if (/^(?:javascript|data|file|vbscript|blob):/i.test(trimmed)) {
    throw badRequest('不支持的链接协议，仅允许公开 https://', 'invalid_url');
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw badRequest('链接格式无效', 'invalid_url');
  }

  if (parsed.protocol !== 'https:') {
    throw badRequest('仅允许公开 https:// 链接', 'invalid_url');
  }
  if (parsed.username || parsed.password) {
    throw badRequest('链接不能包含内嵌账号或密码', 'unsafe_url');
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
    unbracketed.endsWith('.onion') ||
    unbracketed.endsWith('.invalid')
  ) {
    throw badRequest('不允许填写本地或内网地址', 'unsafe_url');
  }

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

  for (const [k, v] of parsed.searchParams.entries()) {
    const dk = safeDecode(k);
    const dv = safeDecode(v);
    if (SENSITIVE_PARAM_RE.test(k) || SENSITIVE_PARAM_RE.test(dk)) {
      throw badRequest('链接查询参数不能包含敏感字段名', 'unsafe_url');
    }
    if (hasSecretText(v) || hasSecretText(dv)) {
      throw badRequest('链接查询参数包含疑似敏感凭据', 'unsafe_url');
    }
  }

  const rawPath = parsed.pathname || '';
  const decodedPath = safeDecode(rawPath);
  if (
    hasSecretText(rawPath) ||
    hasSecretText(decodedPath) ||
    SENSITIVE_KV_RE.test(rawPath) ||
    SENSITIVE_KV_RE.test(decodedPath)
  ) {
    throw badRequest('链接路径包含疑似敏感凭据', 'unsafe_url');
  }

  const rawHash = (parsed.hash || '').replace(/^#/, '');
  if (rawHash) {
    const decodedHash = safeDecode(rawHash);
    if (
      hasSecretText(rawHash) ||
      hasSecretText(decodedHash) ||
      SENSITIVE_KV_RE.test(rawHash) ||
      SENSITIVE_KV_RE.test(decodedHash)
    ) {
      throw badRequest('链接片段包含疑似敏感凭据', 'unsafe_url');
    }
    if (rawHash.includes('=')) {
      const fragParams = new URLSearchParams(rawHash);
      for (const [k, v] of fragParams.entries()) {
        const dk = safeDecode(k);
        const dv = safeDecode(v);
        if (SENSITIVE_PARAM_RE.test(k) || SENSITIVE_PARAM_RE.test(dk) || hasSecretText(v) || hasSecretText(dv)) {
          throw badRequest('链接片段包含疑似敏感参数或凭据', 'unsafe_url');
        }
      }
    }
  }

  return parsed.href;
}

/**
 * Normalize raw keyword text using NFKC, whitespace collapse, and lowercase.
 *
 * @param {string} raw
 * @returns {{ raw: string, normalized: string }}
 */
export function normalizeKeywordText(raw) {
  const s = cleanText(raw, 'keyword', { required: true, max: 140 });
  const collapsed = s.normalize('NFKC').replace(/\s+/g, ' ').trim();
  if (!collapsed) throw badRequest('keyword 不能为空');
  return {
    raw: collapsed,
    normalized: collapsed.toLowerCase(),
  };
}

/**
 * Strictly validate an explicit `{ id, role }` actor without defaulting to owner.
 *
 * @param {unknown} actor
 * @returns {{ id: string, role: string, name: string }}
 */
function normalizeActor(actor) {
  if (!isPlainObject(actor)) {
    throw forbidden('必须显式提供有效的 actor { id, role }', 'forbidden_role');
  }
  if (actor.managed === true && typeof actor.agentKey === 'string' && isValidAgentKey(actor.agentKey)) {
    const name = cleanText(actor.name || actor.agentKey, 'actor.name', { required: true, max: 32 });
    return {
      id: actor.agentKey,
      tokenId: typeof actor.tokenId === 'string' && actor.tokenId.trim() ? actor.tokenId.trim().slice(0, 64) : null,
      role: 'agent',
      name,
      allowDiscover: Boolean(actor.allowDiscover),
      allowSeoReview: Boolean(actor.allowSeoReview),
      allowQaReview: Boolean(actor.allowQaReview),
      allowReview: Boolean(actor.allowSeoReview || actor.allowQaReview),
    };
  }
  const roleRaw = typeof actor.role === 'string' ? actor.role.trim().toLowerCase() : '';
  if (!ACTOR_ROLE_SET.has(roleRaw)) {
    throw forbidden('无权执行该操作：actor.role 仅允许 dun、huangdou、landun 或 owner', 'forbidden_role');
  }
  const id = cleanText(actor.id, 'actor.id', { required: true, max: 64 });
  return {
    id,
    tokenId: null,
    role: roleRaw,
    name: ROLE_DISPLAY[roleRaw],
    allowDiscover: roleRaw === 'dun' || roleRaw === 'owner',
    allowSeoReview: roleRaw === 'huangdou',
    allowQaReview: roleRaw === 'landun',
    allowReview: roleRaw === 'huangdou' || roleRaw === 'landun',
  };
}

function displayActorName(role, by) {
  if (role === 'agent' && typeof by === 'string' && by.trim()) {
    return by.trim().slice(0, 32);
  }
  return displayRoleName(role || by);
}

function resolveStageForActor(item, who) {
  if (who.role === 'huangdou' || who.role === 'landun') {
    const ok = who.role === 'huangdou'
      ? item.next_owner === 'huangdou' && HUANGDOU_CLAIM_STATUSES.has(item.status)
      : item.next_owner === 'landun' && LANDUN_CLAIM_STATUSES.has(item.status);
    if (!ok) throw forbidden('当前阶段或角色无权操作该新词', 'forbidden_stage_role');
    return who.role;
  }
  if (who.role === 'agent') {
    if (item.next_owner === 'huangdou' && HUANGDOU_CLAIM_STATUSES.has(item.status)) {
      if (!who.allowSeoReview) throw forbidden('当前策略未授予 SEO 阶段复核权限', 'forbidden_stage_role');
      return 'huangdou';
    }
    if (item.next_owner === 'landun' && LANDUN_CLAIM_STATUSES.has(item.status)) {
      if (!who.allowQaReview) throw forbidden('当前策略未授予产品 QA 阶段复核权限', 'forbidden_stage_role');
      return 'landun';
    }
    throw forbidden('当前阶段无权领取或复核该新词', 'forbidden_stage_role');
  }
  throw forbidden('当前角色或阶段无权领取该新词', 'forbidden_stage_role');
}

function isSameActorIdentity(who, recordId, recordRole, recordAgentKey = null, recordTokenId = null) {
  if (recordId && (recordId === who.id || (who.tokenId && recordId === who.tokenId))) return true;
  if (who.tokenId && recordTokenId && recordTokenId === who.tokenId) return true;
  if (recordAgentKey && (recordAgentKey === who.id || (who.role !== 'agent' && recordAgentKey === who.role))) return true;
  if (who.role === 'agent' && recordRole && recordRole === who.id) return true;
  if (who.role !== 'agent' && recordRole && recordRole === who.role) return true;
  return false;
}

function assertNotCrossStageSameAgent(item, who, stage, currentEpoch = item.reopen_epoch || 0) {
  if (isSameActorIdentity(who, item.discovered_by_id, item.discovered_by_role, item.discovered_by_agent_key, item.discovered_by_token_id)) {
    throw forbidden('禁止发现者自领自审自己发现的新词', 'self_review_forbidden');
  }
  const oppositeStage = stage === 'landun' ? 'huangdou' : (stage === 'huangdou' ? 'landun' : '');
  if (oppositeStage) {
    const sameRoundOtherStageByMe = (item.reviews || []).some((r) =>
      (r.reopen_epoch || 0) === currentEpoch &&
      isSameActorIdentity(who, r.by_id, r.by_role, r.by_agent_key, r.by_token_id) &&
      (r.by_stage === oppositeStage || r.by_role === oppositeStage),
    );
    if (sameRoundOtherStageByMe) {
      throw forbidden('同一 Agent 不能同时包办 SEO 复核与产品 QA 两个独立环节', 'cross_stage_self_review_forbidden');
    }
  }
}

/** Map internal role or display name to the fixed public role display name. */
function displayRoleName(roleOrName) {
  if (typeof roleOrName !== 'string') return '未知';
  const trimmed = roleOrName.trim();
  const lower = trimmed.toLowerCase();
  if (ROLE_DISPLAY[lower]) return ROLE_DISPLAY[lower];
  if (Object.values(ROLE_DISPLAY).includes(trimmed)) return trimmed;
  return '未知';
}

/** Normalize and validate region code. */
function normalizeRegion(raw) {
  const v = cleanText(raw ?? 'us', 'region', { required: true, max: 8 }).toLowerCase();
  if (!REGION_RE.test(v)) throw badRequest('region 格式无效（如 us、uk）', 'invalid_region');
  return v;
}

/** Normalize and validate language tag. */
function normalizeLang(raw) {
  const v = cleanText(raw ?? 'en', 'lang', { required: true, max: 12 }).toLowerCase();
  if (!LANG_RE.test(v)) throw badRequest('lang 格式无效（如 en、en-us）', 'invalid_lang');
  return v;
}

/** Normalize and validate keyword category. */
function normalizeCategory(raw) {
  const v = cleanText(raw ?? 'other', 'category', { required: true, max: 24 }).toLowerCase();
  if (!CATEGORY_SET.has(v)) {
    throw badRequest('category 仅支持 game、tool、meme、wiki、saas 或 other', 'invalid_category');
  }
  return v;
}

/** Check whether YYYY-MM-DD is a real calendar date. */
function isValidCalendarDate(y, m, d) {
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/**
 * Normalize optional `first_seen_at`; uses server today YYYY-MM-DD when omitted,
 * and strictly validates calendar dates when supplied.
 */
function normalizeFirstSeen(raw) {
  if (raw === undefined || raw === null || raw === '') {
    return { value: new Date().toISOString().slice(0, 10), explicit: false };
  }
  const v = cleanText(raw, 'first_seen_at', { required: true, max: 32 });
  const m = DATE_PREFIX_RE.exec(v);
  if (!m) {
    throw badRequest('first_seen_at 格式无效（YYYY-MM-DD 或 ISO 时间）', 'invalid_date');
  }
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (!isValidCalendarDate(year, month, day)) {
    throw badRequest('first_seen_at 不是有效的日历日期', 'invalid_date');
  }
  if (v.includes('T') && Number.isNaN(Date.parse(v))) {
    throw badRequest('first_seen_at 时间戳无效', 'invalid_date');
  }
  return { value: v, explicit: true };
}

/** Validate an optional integer metric within `[min, max]`. */
function parseOptionalIntMetric(raw, key, min, max) {
  const val = raw[key];
  if (val === undefined || val === null || val === '') return undefined;
  if (typeof val !== 'number' || !Number.isInteger(val) || val < min || val > max) {
    throw badRequest(`metrics.${key} 必须是 ${min}..${max} 的整数`, 'invalid_metrics');
  }
  return val;
}

/** Validate an optional finite number metric within `[min, max]`. */
function parseOptionalNumberMetric(raw, key, min = 0, max = 1e9) {
  const val = raw[key];
  if (val === undefined || val === null || val === '') return undefined;
  if (typeof val !== 'number' || !Number.isFinite(val) || val < min || val > max) {
    throw badRequest(`metrics.${key} 数值无效（须在 ${min}..${max} 之间）`, 'invalid_metrics');
  }
  return val;
}

/**
 * Normalize and validate metrics object, rejecting unknown keys and
 * enforcing `fresh_low_rd_count` upper/lower intersection bounds.
 */
function normalizeMetrics(raw) {
  if (raw === undefined || raw === null) return {};
  if (!isPlainObject(raw)) throw badRequest('metrics 必须是对象', 'invalid_metrics');
  assertAllowedKeys(raw, METRICS_ALLOWED_KEYS, 'metrics');

  const out = {};
  const kd = parseOptionalNumberMetric(raw, 'kd', 0, 100);
  if (kd !== undefined) out.kd = kd;
  const vol = parseOptionalNumberMetric(raw, 'monthly_volume', 0, 1e9);
  if (vol !== undefined) out.monthly_volume = vol;
  const weakestAge = parseOptionalIntMetric(raw, 'top10_weakest_age_days', 0, 36500);
  if (weakestAge !== undefined) out.top10_weakest_age_days = weakestAge;

  for (const k of ['new_pages_90d', 'rd_0_5_count', 'fresh_low_rd_count']) {
    const n = parseOptionalIntMetric(raw, k, 0, 10);
    if (n !== undefined) out[k] = n;
  }
  const nicheAge = parseOptionalIntMetric(raw, 'niche_site_age_days', 0, 36500);
  if (nicheAge !== undefined) out.niche_site_age_days = nicheAge;

  if (out.fresh_low_rd_count !== undefined) {
    if (out.new_pages_90d === undefined || out.rd_0_5_count === undefined) {
      throw badRequest('提供 metrics.fresh_low_rd_count 时必须同时提供 new_pages_90d 与 rd_0_5_count', 'invalid_metrics');
    }
    const minIntersection = Math.max(0, out.new_pages_90d + out.rd_0_5_count - 10);
    if (
      out.fresh_low_rd_count > out.new_pages_90d ||
      out.fresh_low_rd_count > out.rd_0_5_count ||
      out.fresh_low_rd_count < minIntersection
    ) {
      throw badRequest(
        'metrics.fresh_low_rd_count 须满足交集约束 [max(0, new_pages_90d + rd_0_5_count - 10), min(new_pages_90d, rd_0_5_count)]',
        'invalid_metrics',
      );
    }
  }

  if (raw.trend !== undefined && raw.trend !== null && raw.trend !== '') {
    out.trend = cleanText(raw.trend, 'metrics.trend', { required: false, max: 120 });
  }
  return out;
}

/** Deep-compare two normalized metrics objects for idempotency checks. */
function sameMetrics(a, b) {
  const ma = isPlainObject(a) ? a : {};
  const mb = isPlainObject(b) ? b : {};
  const keysA = Object.keys(ma).filter((k) => ma[k] !== undefined);
  const keysB = Object.keys(mb).filter((k) => mb[k] !== undefined);
  if (keysA.length !== keysB.length) return false;
  return keysA.every((k) => ma[k] === mb[k]);
}

/** Check whether metrics satisfy the strict A-fresh intersection gate (>= 6 on all 3). */
function hasAFreshMetrics(m) {
  if (!isPlainObject(m)) return false;
  return (
    typeof m.new_pages_90d === 'number' &&
    m.new_pages_90d >= 6 &&
    typeof m.rd_0_5_count === 'number' &&
    m.rd_0_5_count >= 6 &&
    typeof m.fresh_low_rd_count === 'number' &&
    m.fresh_low_rd_count >= 6
  );
}

/** Check whether metrics satisfy the B-aged gate (niche_site_age_days >= 180). */
function hasBAgedMetrics(m) {
  return isPlainObject(m) && typeof m.niche_site_age_days === 'number' && m.niche_site_age_days >= 180;
}

/** Check whether a claim lease is currently active at `nowMs`. */
function isClaimActive(claim, nowMs = Date.now()) {
  if (!claim || !claim.expires_at) return false;
  const exp = Date.parse(claim.expires_at);
  return Number.isFinite(exp) && exp > nowMs;
}

/** Return the active claim object or null if absent/expired. */
function activeClaimOf(item, nowMs = Date.now()) {
  return isClaimActive(item.claim, nowMs) ? item.claim : null;
}

/** Build sanitized claim view (no by_id, no claim_id). */
function sanitizeClaim(claim, nowMs = Date.now()) {
  const active = isClaimActive(claim, nowMs) ? claim : null;
  if (!active) return null;
  return {
    by: displayActorName(active.by_role, active.by),
    claimed_at: active.claimed_at,
    expires_at: active.expires_at,
  };
}

/** Build sanitized evidence entry (no by_id, no key, no claim_id, no reopen_epoch). */
function sanitizeEvidence(ev, currentEpoch = 0) {
  return {
    id: ev.id,
    by: displayActorName(ev.by_role, ev.by),
    kind: ev.kind,
    summary: ev.summary,
    url: ev.url || '',
    metrics: isPlainObject(ev.metrics) ? { ...ev.metrics } : {},
    is_current_round: (ev.reopen_epoch || 0) === currentEpoch,
    created_at: ev.created_at,
  };
}

/** Build sanitized review entry (no by_id, no key, no claim_id, no reopen_epoch). */
function sanitizeReview(rev, currentEpoch = 0) {
  return {
    by: displayActorName(rev.by_role, rev.by),
    verdict: rev.verdict,
    seo_class: rev.seo_class,
    reason: rev.reason,
    metrics: isPlainObject(rev.metrics) ? { ...rev.metrics } : {},
    ...(rev.evidence_url ? { evidence_url: rev.evidence_url } : {}),
    is_current_round: (rev.reopen_epoch || 0) === currentEpoch,
    created_at: rev.created_at,
  };
}

/** Build sanitized owner decision record (no decided_by_id). */
function sanitizeDecision(dec) {
  if (!dec) return null;
  return {
    decision: dec.decision,
    linked_site: dec.linked_site || '',
    reason: dec.reason,
    decided_by: displayRoleName(dec.decided_by_role || dec.decided_by),
    decided_at: dec.decided_at,
  };
}

/** Pure projection of the workflow review stage without altering stored status/next_owner. */
function projectReviewStage(item) {
  const status = item?.status;
  if (TERMINAL_STATUSES.has(status)) return 'done';
  if (status === 'owner_review') return 'owner_review';
  if (status === 'product_qa') return 'product_qa';
  if (status === 'needs_evidence') return 'needs_evidence';
  return 'seo_review';
}

/**
 * Pure projection of a non-sensitive suggested reviewer label for the current stage/round.
 * Never grants authorization or mutates assignment; avoids suggesting the discoverer or
 * the same-round SEO reviewer for QA.
 */
function projectSuggestedReviewer(item, currentEpoch = 0) {
  const stage = projectReviewStage(item);
  if (stage === 'done') return '';
  if (stage === 'owner_review') return '站长';

  const discByHuangdou = item.discovered_by_role === 'huangdou' || item.discovered_by_agent_key === 'huangdou';
  const discByLandun = item.discovered_by_role === 'landun' || item.discovered_by_agent_key === 'landun';

  if (stage === 'seo_review' || stage === 'needs_evidence') {
    if (discByHuangdou) return 'Antigravity 或 Dun（需补位授权）';
    return '黄豆儿';
  }

  // stage === 'product_qa'
  if (!discByLandun) return '蓝墩儿';

  const roundSeoReviews = (item.reviews || []).filter(
    (r) => (r.reopen_epoch || 0) === currentEpoch && (r.by_stage === 'huangdou' || (!r.by_stage && r.by_role === 'huangdou')),
  );
  const lastSeo = roundSeoReviews[roundSeoReviews.length - 1];
  const seoByDun = lastSeo && (lastSeo.by_role === 'dun' || lastSeo.by_agent_key === 'dun');
  const seoByAgy = lastSeo && lastSeo.by_agent_key === 'antigravity';
  if (seoByDun) return 'Antigravity（需补位授权）';
  if (seoByAgy) return 'Dun（需补位授权）';
  return 'Antigravity 或 Dun（需补位授权）';
}

/**
 * Strip all internal principal IDs, idempotency keys, and claim_id from an item
 * before returning it to callers or list views.
 */
function sanitizeItem(item, nowMs = Date.now()) {
  const currentEpoch = item.reopen_epoch || 0;
  const out = {
    id: item.id,
    dedup_key: item.dedup_key,
    keyword: item.keyword,
    normalized_keyword: item.normalized_keyword,
    region: item.region,
    lang: item.lang,
    category: item.category,
    intent: item.intent,
    source_url: item.source_url,
    first_seen_at: item.first_seen_at,
    discovered_by: displayActorName(item.discovered_by_role, item.discovered_by),
    status: item.status,
    next_owner: item.next_owner,
    review_stage: projectReviewStage(item),
    suggested_reviewer: projectSuggestedReviewer(item, currentEpoch),
    seo_class: item.seo_class,
    claim: sanitizeClaim(item.claim, nowMs),
    evidence: (item.evidence || []).map((ev) => sanitizeEvidence(ev, currentEpoch)),
    reviews: (item.reviews || []).map((rev) => sanitizeReview(rev, currentEpoch)),
    owner_decision: sanitizeDecision(item.owner_decision),
    version: item.version,
    created_at: item.created_at,
    updated_at: item.updated_at,
  };
  if (Array.isArray(item.decision_history) && item.decision_history.length > 0) {
    out.decision_history = item.decision_history.map(sanitizeDecision);
  }
  return out;
}

/** Aggregate status counts across all stored items. */
function buildCounts(items) {
  const counts = {
    total: items.length,
    discovered: 0,
    seo_review: 0,
    product_qa: 0,
    owner_review: 0,
    needs_evidence: 0,
    approved_new: 0,
    attached_site: 0,
    rejected: 0,
  };
  for (const it of items) {
    if (Object.prototype.hasOwnProperty.call(counts, it.status)) counts[it.status] += 1;
  }
  return counts;
}

/** Verify that caller owns an active, role-consistent, matching `claim_id` lease on `item`. */
function assertMatchingActiveClaim(item, who, claimId, nowMs) {
  const curClaim = activeClaimOf(item, nowMs);
  if (!curClaim) {
    throw conflict('当前没有有效的领取租约或租约已过期，请重新领取', 'claim_expired_or_missing');
  }
  if (curClaim.by_id !== who.id) {
    throw forbidden('当前租约属于其他成员，无权操作', 'claim_not_owned');
  }
  const claimStage = curClaim.by_stage || curClaim.by_role;
  const stageAllowed = who.role === 'agent'
    ? (claimStage === item.next_owner && (
        (claimStage === 'huangdou' && who.allowSeoReview) ||
        (claimStage === 'landun' && who.allowQaReview)
      ))
    : (curClaim.by_role === who.role && item.next_owner === who.role);
  if (!stageAllowed) {
    throw forbidden('当前租约角色与操作阶段不匹配，无权操作', 'forbidden_stage_role');
  }
  if (curClaim.claim_id !== claimId) {
    throw conflict('claim_id 与当前有效租约不匹配或已失效', 'stale_claim_id');
  }
  return curClaim;
}

/**
 * List keyword pool records with sanitized public fields.
 * Includes `sites: [{ domain, label }]` only when `ownerView === true`.
 *
 * @param {object} [filters={}]
 * @param {{ env?: object, ownerView?: boolean }} [options={}]
 * @returns {object}
 */
export function listKeywordPool(filters = {}, { env = effectiveWorkspaceEnv(), ownerView = false } = {}) {
  if (!isPlainObject(filters)) throw badRequest('filters 必须是对象');
  assertAllowedKeys(filters, LIST_FILTER_ALLOWED_KEYS, 'filters');

  const storePath = storePathOf(env);
  const items = readItems(storePath);
  const nowMs = Date.now();

  let statusFilter = '';
  if (filters.status !== undefined && filters.status !== null && filters.status !== '') {
    statusFilter = String(filters.status).trim().toLowerCase();
    if (!STATUS_SET.has(statusFilter)) throw badRequest('status 参数无效', 'invalid_status');
  }

  let ownerFilter = '';
  if (filters.next_owner !== undefined && filters.next_owner !== null && filters.next_owner !== '') {
    ownerFilter = String(filters.next_owner).trim().toLowerCase();
    if (!OWNER_SET.has(ownerFilter)) throw badRequest('next_owner 参数无效', 'invalid_owner');
  }

  let seoClassFilter = '';
  if (filters.seo_class !== undefined && filters.seo_class !== null && filters.seo_class !== '') {
    seoClassFilter = String(filters.seo_class).trim().toLowerCase();
    if (!SEO_CLASS_SET.has(seoClassFilter)) throw badRequest('seo_class 参数无效', 'invalid_seo_class');
  }

  const q = typeof filters.q === 'string' ? filters.q.trim().toLowerCase() : '';
  const limitRaw = filters.limit === undefined ? 50 : Number(filters.limit);
  const offsetRaw = filters.offset === undefined ? 0 : Number(filters.offset);
  const limit = Number.isInteger(limitRaw) && limitRaw >= 1 && limitRaw <= 200 ? limitRaw : 50;
  const offset = Number.isInteger(offsetRaw) && offsetRaw >= 0 ? offsetRaw : 0;

  const filtered = items
    .map((it) => sanitizeItem(it, nowMs))
    .filter((it) => (!statusFilter || it.status === statusFilter))
    .filter((it) => (!ownerFilter || it.next_owner === ownerFilter))
    .filter((it) => (!seoClassFilter || it.seo_class === seoClassFilter))
    .filter((it) => {
      if (!q) return true;
      const hay = [it.keyword, it.intent, it.category, it.discovered_by, it.source_url].join(' ').toLowerCase();
      return hay.includes(q);
    })
    .sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')));

  const pageItems = filtered.slice(offset, offset + limit);
  const result = {
    status: 'ready',
    total: filtered.length,
    limit,
    offset,
    counts: buildCounts(items),
    items: pageItems,
  };
  if (ownerView === true) {
    result.sites = opsSites(env).map((s) => ({ domain: s.domain, label: s.label }));
  }
  return result;
}

/**
 * Discover and register a new keyword candidate (allowed for `dun` or `owner`).
 * Enforces NFKC+region+lang deduplication, full-payload key idempotency, and blocks auto-revive of rejected keywords.
 *
 * @param {object} input
 * @param {{ id: string, role: string }} actor
 * @param {{ env?: object }} [options={}]
 * @returns {{ item: object, duplicate: boolean, dedup_reason?: string }}
 */
export function discoverKeyword(input, actor, { env = effectiveWorkspaceEnv() } = {}) {
  if (!isPlainObject(input)) throw badRequest('请求参数必须是对象');
  assertAllowedKeys(input, DISCOVER_ALLOWED_KEYS);
  const who = normalizeActor(actor);
  if (!who.allowDiscover) {
    throw forbidden('仅 dun、owner 或已授权发现权限的 Agent 可提交新词发现', 'forbidden_role');
  }

  const { raw: keyword, normalized } = normalizeKeywordText(input.keyword);
  const region = normalizeRegion(input.region);
  const lang = normalizeLang(input.lang);
  const category = normalizeCategory(input.category);
  const intent = cleanText(input.intent, 'intent', { required: true, max: 500 });
  const source_url = validatePublicHttpsUrl(input.source_url, { required: true });
  const firstSeen = normalizeFirstSeen(input.first_seen_at);
  const key = cleanText(input.key, 'key', { required: true, max: 90 });
  if (!KEY_RE.test(key)) throw badRequest('key 仅支持字母、数字及 . _ : -', 'invalid_key');
  const evidence_summary = cleanText(input.evidence_summary, 'evidence_summary', { required: true, max: 1200 });
  const metrics = normalizeMetrics(input.metrics);

  const dedupKey = `${normalized}::${region}::${lang}`;
  const storePath = storePathOf(env);

  return withStoreLock(storePath, () => {
    const items = readItems(storePath);
    const nowMs = Date.now();
    const sameKeyOwner = items.find((x) => x.discovery_key === key);
    if (sameKeyOwner) {
      const firstEv = Array.isArray(sameKeyOwner.evidence) ? sameKeyOwner.evidence[0] : null;
      const samePayload =
        sameKeyOwner.discovered_by_id === who.id &&
        sameKeyOwner.normalized_keyword === normalized &&
        sameKeyOwner.region === region &&
        sameKeyOwner.lang === lang &&
        sameKeyOwner.category === category &&
        sameKeyOwner.intent === intent &&
        sameKeyOwner.source_url === source_url &&
        (!firstSeen.explicit || sameKeyOwner.first_seen_at === firstSeen.value) &&
        firstEv?.summary === evidence_summary &&
        sameMetrics(firstEv?.metrics, metrics);
      if (samePayload) return { item: sanitizeItem(sameKeyOwner, nowMs), duplicate: true };
      throw conflict('相同 key 已存在但关键词或证据内容不一致', 'duplicate_key_conflict');
    }

    const existing = items.find((x) => x.dedup_key === dedupKey);
    if (existing) {
      if (existing.status === 'rejected') {
        throw conflict('该关键词已淘汰，禁止自动复活；如需重开请由站长在后台操作', 'rejected_no_autorevive');
      }
      return { item: sanitizeItem(existing, nowMs), duplicate: true, dedup_reason: 'keyword_exists' };
    }

    const now = new Date(nowMs).toISOString();
    const item = {
      id: `kw_${crypto.randomBytes(6).toString('hex')}`,
      discovery_key: key,
      dedup_key: dedupKey,
      keyword,
      normalized_keyword: normalized,
      region,
      lang,
      category,
      intent,
      source_url,
      first_seen_at: firstSeen.value,
      discovered_by: who.name,
      discovered_by_role: who.role,
      discovered_by_id: who.id,
      ...(who.role === 'agent' ? { discovered_by_agent_key: who.id } : {}),
      ...(who.tokenId ? { discovered_by_token_id: who.tokenId } : {}),
      status: 'discovered',
      next_owner: 'huangdou',
      seo_class: 'unknown',
      claim: null,
      reopen_epoch: 0,
      evidence: [
        {
          id: `ev_${crypto.randomBytes(5).toString('hex')}`,
          key,
          by: who.name,
          by_role: who.role,
          by_id: who.id,
          reopen_epoch: 0,
          kind: 'discovery',
          summary: evidence_summary,
          url: source_url,
          metrics,
          created_at: now,
        },
      ],
      reviews: [],
      owner_decision: null,
      decision_history: [],
      version: 1,
      created_at: now,
      updated_at: now,
    };
    items.push(item);
    writeItemsAtomic(storePath, items);
    return { item: sanitizeItem(item, nowMs), duplicate: false };
  });
}

/**
 * Claim or release a keyword lease. Only `next_owner === actor.role` in a claimable status may claim,
 * and self-claim by the discoverer is forbidden. Same-actor retry during an active lease returns the
 * existing `claim_id` without renewing `expires_at`.
 *
 * @param {object} input
 * @param {{ id: string, role: string }} actor
 * @param {{ env?: object }} [options={}]
 * @returns {object}
 */
export function claimKeyword(input, actor, { env = effectiveWorkspaceEnv() } = {}) {
  if (!isPlainObject(input)) throw badRequest('请求参数必须是对象');
  assertAllowedKeys(input, CLAIM_ALLOWED_KEYS);
  const who = normalizeActor(actor);

  const id = cleanText(input.id, 'id', { required: true, max: 64 });
  const action = cleanText(input.action ?? 'claim', 'action', { required: true, max: 16 }).toLowerCase();
  if (action !== 'claim' && action !== 'release') throw badRequest('action 仅支持 claim 或 release');
  const ttlMin = input.ttl_minutes === undefined ? DEFAULT_CLAIM_MINUTES : Number(input.ttl_minutes);
  if (!Number.isInteger(ttlMin) || ttlMin < 5 || ttlMin > 720) throw badRequest('ttl_minutes 须在 5–720 之间');

  let releaseClaimId = '';
  if (action === 'release') {
    releaseClaimId = cleanText(input.claim_id, 'claim_id', { required: true, max: 64 });
  }

  const storePath = storePathOf(env);
  return withStoreLock(storePath, () => {
    const items = readItems(storePath);
    const idx = items.findIndex((x) => x.id === id);
    if (idx === -1) throw badRequest('未找到该新词记录', 'not_found');
    const item = items[idx];
    const nowMs = Date.now();
    const curClaim = activeClaimOf(item, nowMs);

    if (action === 'release') {
      assertMatchingActiveClaim(item, who, releaseClaimId, nowMs);
      const updated = {
        ...item,
        claim: null,
        version: (item.version || 1) + 1,
        updated_at: new Date(nowMs).toISOString(),
      };
      items[idx] = updated;
      writeItemsAtomic(storePath, items);
      return { item: sanitizeItem(updated, nowMs), released: true };
    }

    if (TERMINAL_STATUSES.has(item.status)) {
      throw conflict('已终态归档的词不可再领取', 'terminal_status');
    }
    const stage = resolveStageForActor(item, who);
    assertNotCrossStageSameAgent(item, who, stage);

    if (curClaim) {
      if (curClaim.by_id === who.id) {
        if ((curClaim.by_stage || curClaim.by_role) !== stage) {
          throw forbidden('当前租约角色与操作者阶段不匹配，无权续领', 'forbidden_stage_role');
        }
        return {
          item: sanitizeItem(item, nowMs),
          claim: {
            by: displayActorName(curClaim.by_role, curClaim.by),
            claimed_at: curClaim.claimed_at,
            expires_at: curClaim.expires_at,
            claim_id: curClaim.claim_id,
          },
          idempotent: true,
        };
      }
      throw conflict('该词已被其他成员领取（未过期）', 'already_claimed');
    }

    const nextStatus = item.status === 'discovered' ? 'seo_review' : item.status;
    const claimObj = {
      by: who.name,
      by_role: who.role,
      by_stage: stage,
      by_id: who.id,
      ...(who.role === 'agent' ? { by_agent_key: who.id } : {}),
      ...(who.tokenId ? { by_token_id: who.tokenId } : {}),
      claim_id: `clm_${crypto.randomBytes(6).toString('hex')}`,
      claimed_at: new Date(nowMs).toISOString(),
      expires_at: new Date(nowMs + ttlMin * 60_000).toISOString(),
    };
    const updated = {
      ...item,
      status: nextStatus,
      claim: claimObj,
      version: (item.version || 1) + 1,
      updated_at: new Date(nowMs).toISOString(),
    };
    items[idx] = updated;
    writeItemsAtomic(storePath, items);
    return {
      item: sanitizeItem(updated, nowMs),
      claim: {
        by: claimObj.by,
        claimed_at: claimObj.claimed_at,
        expires_at: claimObj.expires_at,
        claim_id: claimObj.claim_id,
      },
    };
  });
}

/**
 * Append round evidence to a claimed keyword. Requires an active matching `claim_id`
 * owned by `actor.id` and supports full-payload idempotency by `key`.
 *
 * @param {object} input
 * @param {{ id: string, role: string }} actor
 * @param {{ env?: object }} [options={}]
 * @returns {{ item: object, duplicate: boolean }}
 */
export function appendKeywordEvidence(input, actor, { env = effectiveWorkspaceEnv() } = {}) {
  if (!isPlainObject(input)) throw badRequest('请求参数必须是对象');
  assertAllowedKeys(input, EVIDENCE_ALLOWED_KEYS);
  const who = normalizeActor(actor);

  const id = cleanText(input.id, 'id', { required: true, max: 64 });
  const claimId = cleanText(input.claim_id, 'claim_id', { required: true, max: 64 });
  const key = cleanText(input.key, 'key', { required: true, max: 90 });
  if (!KEY_RE.test(key)) throw badRequest('key 格式无效', 'invalid_key');
  const kind = cleanText(input.kind ?? 'seo_check', 'kind', { required: true, max: 32 }).toLowerCase();
  const summary = cleanText(input.summary, 'summary', { required: true, max: 1500 });
  const url = validatePublicHttpsUrl(input.url, { required: false });
  const metrics = normalizeMetrics(input.metrics);

  const storePath = storePathOf(env);
  return withStoreLock(storePath, () => {
    const items = readItems(storePath);
    const idx = items.findIndex((x) => x.id === id);
    if (idx === -1) throw badRequest('未找到该新词记录', 'not_found');
    const item = items[idx];
    const nowMs = Date.now();
    const currentEpoch = item.reopen_epoch || 0;

    assertMatchingActiveClaim(item, who, claimId, nowMs);

    const dup = (item.evidence || []).find((e) => e.key === key);
    if (dup) {
      if ((dup.reopen_epoch || 0) !== currentEpoch) {
        throw conflict('旧轮次证据 key 不能在重开后复用', 'stale_reopen_epoch');
      }
      const same =
        dup.by_id === who.id &&
        dup.kind === kind &&
        dup.summary === summary &&
        (dup.url || '') === (url || '') &&
        sameMetrics(dup.metrics, metrics);
      if (same) return { item: sanitizeItem(item, nowMs), duplicate: true };
      throw conflict('相同证据 key 已存在且内容不一致', 'evidence_key_conflict');
    }

    const now = new Date(nowMs).toISOString();
    const entry = {
      id: `ev_${crypto.randomBytes(5).toString('hex')}`,
      key,
      by: who.name,
      by_role: who.role,
      by_id: who.id,
      claim_id: claimId,
      reopen_epoch: currentEpoch,
      kind,
      summary,
      url,
      metrics,
      created_at: now,
    };
    const updated = {
      ...item,
      evidence: [...(item.evidence || []), entry],
      version: (item.version || 1) + 1,
      updated_at: now,
    };
    items[idx] = updated;
    writeItemsAtomic(storePath, items);
    return { item: sanitizeItem(updated, nowMs), duplicate: false };
  });
}

/**
 * Submit an SEO or Product QA review for a claimed keyword.
 * Enforces role-specific verdicts, strict A/B SEO classification evidence gates,
 * non-self-review, idempotency by `key`, and automatic claim release upon completion.
 *
 * @param {object} input
 * @param {{ id: string, role: string }} actor
 * @param {{ env?: object }} [options={}]
 * @returns {{ item: object, duplicate: boolean }}
 */
export function reviewKeyword(input, actor, { env = effectiveWorkspaceEnv() } = {}) {
  if (!isPlainObject(input)) throw badRequest('请求参数必须是对象');
  assertAllowedKeys(input, REVIEW_ALLOWED_KEYS);
  const who = normalizeActor(actor);
  if (!who.allowReview) {
    throw forbidden('仅 huangdou、landun 或已授权复核权限的 Agent 可提交复核结论', 'forbidden_role');
  }

  const id = cleanText(input.id, 'id', { required: true, max: 64 });
  const claimId = cleanText(input.claim_id, 'claim_id', { required: true, max: 64 });
  const key = cleanText(input.key, 'key', { required: true, max: 90 });
  if (!KEY_RE.test(key)) throw badRequest('key 格式无效', 'invalid_key');
  const verdict = cleanText(input.verdict, 'verdict', { required: true, max: 32 }).toLowerCase();
  if (!VERDICT_SET.has(verdict)) throw badRequest('verdict 参数无效', 'invalid_verdict');

  const seoClassProvided = input.seo_class !== undefined && input.seo_class !== null && input.seo_class !== '';
  const requestedSeoClass = seoClassProvided
    ? cleanText(input.seo_class, 'seo_class', { required: true, max: 24 }).toLowerCase()
    : 'unknown';
  if (!SEO_CLASS_SET.has(requestedSeoClass)) throw badRequest('seo_class 参数无效', 'invalid_seo_class');

  const reason = cleanText(input.reason, 'reason', { required: true, max: 1200 });
  const metrics = normalizeMetrics(input.metrics);
  const evidenceUrl = validatePublicHttpsUrl(input.evidence_url, { required: false });

  const storePath = storePathOf(env);
  return withStoreLock(storePath, () => {
    const items = readItems(storePath);
    const idx = items.findIndex((x) => x.id === id);
    if (idx === -1) throw badRequest('未找到该新词记录', 'not_found');
    const item = items[idx];
    const nowMs = Date.now();
    const currentEpoch = item.reopen_epoch || 0;

    if (isSameActorIdentity(who, item.discovered_by_id, item.discovered_by_role, item.discovered_by_agent_key, item.discovered_by_token_id)) {
      throw forbidden('不能自审自己发现的新词', 'self_review_forbidden');
    }

    const dup = (item.reviews || []).find((r) => r.key === key);
    if (dup) {
      if ((dup.reopen_epoch || 0) !== currentEpoch) {
        throw conflict('旧轮次复核 key 不能在重开后复用推进', 'stale_reopen_epoch');
      }
      const dupStage = dup.by_stage || dup.by_role || who.role;
      if ((dupStage === 'huangdou' && !who.allowSeoReview) || (dupStage === 'landun' && !who.allowQaReview)) {
        throw forbidden('当前权限无权执行该阶段复核', 'forbidden_stage_role');
      }
      const dupSeoClass = dupStage === 'landun' ? dup.seo_class : requestedSeoClass;
      const same =
        isSameActorIdentity(who, dup.by_id, dup.by_role, dup.by_agent_key, dup.by_token_id) &&
        dup.claim_id === claimId &&
        dup.verdict === verdict &&
        dup.seo_class === dupSeoClass &&
        dup.reason === reason &&
        (dup.evidence_url || '') === evidenceUrl &&
        sameMetrics(dup.metrics, metrics);
      if (same) return { item: sanitizeItem(item, nowMs), duplicate: true };
      throw conflict('相同复核 key 已存在且结论不一致', 'review_key_conflict');
    }

    const stage = resolveStageForActor(item, who);
    assertNotCrossStageSameAgent(item, who, stage, currentEpoch);

    const effectiveSeoClass = stage === 'landun' ? item.seo_class : requestedSeoClass;

    assertMatchingActiveClaim(item, who, claimId, nowMs);

    if (stage === 'huangdou') {
      if (item.next_owner !== 'huangdou' || !HUANGDOU_CLAIM_STATUSES.has(item.status)) {
        throw forbidden('当前状态不允许 huangdou 提交复核', 'forbidden_stage_role');
      }
      if (!HUANGDOU_VERDICTS.has(verdict)) {
        throw forbidden('huangdou 不能直接跳过产品实测提交 to_owner，仅允许 pass_to_qa、need_more_evidence 或 reject_candidate', 'forbidden_verdict');
      }
    } else if (stage === 'landun') {
      if (item.next_owner !== 'landun' || !LANDUN_CLAIM_STATUSES.has(item.status)) {
        throw forbidden('当前状态不允许 landun 提交复核', 'forbidden_stage_role');
      }
      if (!LANDUN_VERDICTS.has(verdict)) {
        throw forbidden('landun 仅允许提交 to_owner、reject_candidate 或 need_more_evidence', 'forbidden_verdict');
      }
      if (seoClassProvided && requestedSeoClass !== item.seo_class) {
        throw forbidden('landun 不得更改 seo_class', 'forbidden_seo_class_change');
      }
    }

    if (stage === 'huangdou' && (effectiveSeoClass === 'a_fresh' || effectiveSeoClass === 'b_aged')) {
      const roundEvs = (item.evidence || []).filter(
        (e) => (e.reopen_epoch || 0) === currentEpoch && e.claim_id === claimId && e.by_id === who.id,
      );
      const hasHttpsSource = Boolean(evidenceUrl) || roundEvs.some((e) => Boolean(e.url));

      if (effectiveSeoClass === 'a_fresh') {
        const hasInlineFreshAttempt =
          metrics.new_pages_90d !== undefined ||
          metrics.rd_0_5_count !== undefined ||
          metrics.fresh_low_rd_count !== undefined;
        const freshMetricsOk = hasInlineFreshAttempt
          ? hasAFreshMetrics(metrics)
          : roundEvs.some((e) => hasAFreshMetrics(e.metrics));
        if (!hasHttpsSource || !freshMetricsOk) {
          throw badRequest(
            '判定为 a_fresh 真新词必须同时满足 new_pages_90d >= 6、rd_0_5_count >= 6、fresh_low_rd_count >= 6，且具备本轮复核者自己的公开 HTTPS 证据来源',
            'missing_afresh_evidence',
          );
        }
      } else if (effectiveSeoClass === 'b_aged') {
        const hasInlineAgedAttempt = metrics.niche_site_age_days !== undefined;
        const agedMetricsOk = hasInlineAgedAttempt
          ? hasBAgedMetrics(metrics)
          : roundEvs.some((e) => hasBAgedMetrics(e.metrics));
        if (!hasHttpsSource || !agedMetricsOk) {
          throw badRequest(
            '判定为 b_aged 低竞争老词必须提供 niche_site_age_days >= 180 且具备本轮复核者自己的公开 HTTPS 证据来源',
            'missing_baged_evidence',
          );
        }
      }
    }

    let nextStatus = item.status;
    let nextOwner = item.next_owner;
    if (verdict === 'pass_to_qa') {
      nextStatus = 'product_qa';
      nextOwner = 'landun';
    } else if (verdict === 'to_owner' || verdict === 'reject_candidate') {
      nextStatus = 'owner_review';
      nextOwner = 'owner';
    } else if (verdict === 'need_more_evidence') {
      nextStatus = 'needs_evidence';
      nextOwner = 'huangdou';
    }

    const now = new Date(nowMs).toISOString();
    const rev = {
      key,
      by: who.name,
      by_role: who.role,
      by_stage: stage,
      by_id: who.id,
      ...(who.role === 'agent' ? { by_agent_key: who.id } : {}),
      ...(who.tokenId ? { by_token_id: who.tokenId } : {}),
      claim_id: claimId,
      reopen_epoch: currentEpoch,
      verdict,
      seo_class: effectiveSeoClass,
      reason,
      metrics,
      ...(evidenceUrl ? { evidence_url: evidenceUrl } : {}),
      created_at: now,
    };
    const nextSeoClass = stage === 'landun' ? item.seo_class : effectiveSeoClass;

    const updated = {
      ...item,
      status: nextStatus,
      next_owner: nextOwner,
      seo_class: nextSeoClass,
      claim: null,
      reviews: [...(item.reviews || []), rev],
      version: (item.version || 1) + 1,
      updated_at: now,
    };
    items[idx] = updated;
    writeItemsAtomic(storePath, items);
    return { item: sanitizeItem(updated, nowMs), duplicate: false };
  });
}

/**
 * Make final owner decision or reopen a terminal keyword (`owner` role only).
 * Enforces optimistic locking via integer `expected_version` and preserves `decision_history`.
 *
 * @param {object} input
 * @param {{ id: string, role: string }} actor
 * @param {{ env?: object }} [options={}]
 * @returns {{ item: object }}
 */
export function decideKeyword(input, actor, { env = effectiveWorkspaceEnv() } = {}) {
  if (!isPlainObject(input)) throw badRequest('请求参数必须是对象');
  assertAllowedKeys(input, DECIDE_ALLOWED_KEYS);
  const who = normalizeActor(actor);
  if (who.role !== 'owner') {
    throw forbidden('仅站长 owner 可执行最终裁决或重开操作', 'forbidden_role');
  }

  const id = cleanText(input.id, 'id', { required: true, max: 64 });
  if (typeof input.expected_version !== 'number' || !Number.isInteger(input.expected_version) || input.expected_version < 1) {
    throw badRequest('expected_version 必须是正整数', 'invalid_version');
  }
  const expectedVersion = input.expected_version;

  const decision = cleanText(input.decision, 'decision', { required: true, max: 32 }).toLowerCase();
  if (!DECISION_SET.has(decision)) throw badRequest('decision 参数无效', 'invalid_decision');
  const reason = cleanText(input.reason, 'reason', { required: true, max: 1000 });

  let linkedSite = '';
  if (decision === 'attach_existing') {
    linkedSite = cleanText(input.linked_site, 'linked_site', { required: true, max: 253 }).toLowerCase();
    const allow = new Set(opsSites(env).map((s) => s.domain.toLowerCase()));
    if (!allow.has(linkedSite)) {
      throw badRequest('挂靠站点不在 ops 白名单内', 'site_not_allowed');
    }
  }

  const storePath = storePathOf(env);
  return withStoreLock(storePath, () => {
    const items = readItems(storePath);
    const idx = items.findIndex((x) => x.id === id);
    if (idx === -1) throw badRequest('未找到该新词记录', 'not_found');
    const item = items[idx];
    const nowMs = Date.now();

    if (item.version !== expectedVersion) {
      throw conflict('记录版本已变更，请刷新后重试', 'version_conflict');
    }

    if (decision === 'reopen') {
      if (!TERMINAL_STATUSES.has(item.status)) {
        throw conflict('仅终态归档记录允许 reopen', 'invalid_state_transition');
      }
      const now = new Date(nowMs).toISOString();
      const reopenRecord = {
        decision: 'reopen',
        linked_site: '',
        reason,
        decided_by: who.name,
        decided_by_role: who.role,
        decided_by_id: who.id,
        decided_at: now,
      };
      const updated = {
        ...item,
        status: 'discovered',
        next_owner: 'huangdou',
        seo_class: 'unknown',
        claim: null,
        owner_decision: null,
        reopen_epoch: (item.reopen_epoch || 0) + 1,
        decision_history: [...(item.decision_history || []), reopenRecord],
        version: item.version + 1,
        updated_at: now,
      };
      items[idx] = updated;
      writeItemsAtomic(storePath, items);
      return { item: sanitizeItem(updated, nowMs) };
    }

    if (item.status !== 'owner_review') {
      throw conflict('仅 owner_review 状态的记录可执行拍板裁决', 'invalid_state_transition');
    }

    let nextStatus = item.status;
    if (decision === 'approve_new_site') nextStatus = 'approved_new';
    else if (decision === 'attach_existing') nextStatus = 'attached_site';
    else if (decision === 'reject') nextStatus = 'rejected';

    const now = new Date(nowMs).toISOString();
    const decisionRecord = {
      decision,
      linked_site: linkedSite,
      reason,
      decided_by: who.name,
      decided_by_role: who.role,
      decided_by_id: who.id,
      decided_at: now,
    };
    const updated = {
      ...item,
      status: nextStatus,
      next_owner: '',
      claim: null,
      owner_decision: decisionRecord,
      decision_history: [...(item.decision_history || []), decisionRecord],
      version: item.version + 1,
      updated_at: now,
    };
    items[idx] = updated;
    writeItemsAtomic(storePath, items);
    return { item: sanitizeItem(updated, nowMs) };
  });
}
