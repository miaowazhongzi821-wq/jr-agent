// inf 自身 MCP 的多把访问令牌（独立 Agent 身份 + 连接方式 Bearer/URL + 业务权限能力集 + 调用审计）。
// 明文只在生成时返回一次，库里只存 sha256 哈希 + 前缀掩码；托管策略令牌使用域隔离哈希
// sha256("policy-v1:" + sha256(token))，防止回滚旧版或策略缺失导致权限退化。
// 存储：JOT_DATA/mcp-tokens.sqlite（0600），UI 与 MCP 两个容器共享同一数据卷。
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, lstatSync, openSync, closeSync, constants, existsSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  BUILTIN_AGENTS,
  BUILTIN_AGENT_SET,
  LEGACY_PERMISSION_SET,
  KNOWN_TOOL_NAMES,
  AUDIT_ACTION_SET,
  isValidAgentKey,
  validateCustomAgentLabel,
  validateCapabilities,
  validateTransport,
  projectLegacyPermission,
  summarizeCapabilities,
} from './mcp-policy.mjs';

export class McpTokenError extends Error {
  constructor(reason, message = reason) { super(message); this.reason = reason; }
}
const invalid = (msg = 'invalid_mcp_token') => { throw new McpTokenError('invalid_mcp_token', msg); };

const MAX_ACTIVE = 32;
const MAX_CUSTOM_AGENTS = 24;
const MAX_AUDIT_ROWS = 2000;
const hashOf = token => createHash('sha256').update(token).digest('hex');
const policyHashOf = rawHash => createHash('sha256').update(`policy-v1:${rawHash}`).digest('hex');
const iso = ms => new Date(ms).toISOString();

const ALLOWED_CREATE_AGENT_KEYS = new Set(['label', 'roleSummary']);
const ALLOWED_CREATE_LEGACY_KEYS = new Set(['name', 'permission', 'expiresDays']);
const ALLOWED_CREATE_POLICY_KEYS = new Set(['name', 'agentKey', 'transport', 'capabilities', 'expiresDays']);
const ALLOWED_UPDATE_POLICY_KEYS = new Set(['id', 'capabilities', 'expectedRevision', 'agentKey']);

function assertAllowedKeys(obj, allowed, msg) {
  for (const k of Object.keys(obj)) {
    if (!allowed.has(k)) invalid(msg || `不支持的字段：${k}`);
  }
}

function withDb(env, write, cb) {
  if (typeof env.JOT_DATA !== 'string' || !isAbsolute(env.JOT_DATA)) {
    if (write) throw new McpTokenError('mcp_tokens_unavailable');
    return cb(null);
  }
  const root = env.JOT_DATA;
  const file = join(root, 'mcp-tokens.sqlite');
  if (write) {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    try {
      closeSync(openSync(file, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600));
    } catch (err) { if (err.code !== 'EEXIST') throw new McpTokenError('mcp_tokens_unavailable'); }
  }
  let stat;
  try { stat = lstatSync(file); }
  catch (e) {
    if (!write && e.code === 'ENOENT') return cb(null);
    throw new McpTokenError('mcp_tokens_unavailable');
  }
  if (!stat.isFile() || stat.nlink !== 1 || (process.platform !== 'win32' && (stat.mode & 0o777) !== 0o600)) {
    throw new McpTokenError('mcp_tokens_unavailable');
  }
  const db = new DatabaseSync(file, { readOnly: !write });
  try {
    db.exec('PRAGMA busy_timeout=3000; PRAGMA trusted_schema=OFF');
    if (write) {
      db.exec(`CREATE TABLE IF NOT EXISTS mcp_tokens(
        id TEXT PRIMARY KEY, name TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE,
        prefix TEXT NOT NULL, permission TEXT NOT NULL CHECK(permission IN ('read','write')),
        created_at TEXT NOT NULL, expires_at TEXT, last_used_at TEXT, revoked_at TEXT) STRICT;
      CREATE TABLE IF NOT EXISTS mcp_token_scopes(
        token_id TEXT PRIMARY KEY,
        scope TEXT NOT NULL CHECK(scope IN ('contribute'))) STRICT;
      CREATE TABLE IF NOT EXISTS mcp_dot_url_grants(
        token_id TEXT PRIMARY KEY,
        role TEXT NOT NULL CHECK(role = 'dun')) STRICT;
      CREATE TABLE IF NOT EXISTS mcp_agents(
        key TEXT PRIMARY KEY,
        label TEXT NOT NULL UNIQUE,
        role_summary TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS mcp_token_policies(
        token_id TEXT PRIMARY KEY,
        agent_key TEXT NOT NULL,
        transport TEXT NOT NULL CHECK(transport IN ('bearer','url')),
        capabilities_json TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 1,
        updated_at TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS mcp_tool_audit(
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        at TEXT NOT NULL,
        token_id TEXT NOT NULL,
        token_name TEXT NOT NULL,
        agent_key TEXT NOT NULL,
        agent_label TEXT NOT NULL,
        transport TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        action TEXT NOT NULL,
        outcome TEXT NOT NULL CHECK(outcome IN ('ok','error','denied')),
        detail TEXT NOT NULL DEFAULT '') STRICT;
      CREATE INDEX IF NOT EXISTS idx_mcp_tool_audit_token ON mcp_tool_audit(token_id, id DESC)`);
    }
    return cb(db);
  } finally { db.close(); }
}

const hasTable = (db, name) => !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name);

function parseLegacyActorMap(env = process.env) {
  const raw = typeof env?.DOT_MCP_ACTOR_MAP === 'string' ? env.DOT_MCP_ACTOR_MAP.trim() : '';
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      const key = String(k || '').trim();
      const role = typeof v === 'string' ? v.trim().toLowerCase() : '';
      if (key && BUILTIN_AGENT_SET.has(role)) out[key] = role;
    }
    return out;
  } catch {
    return {};
  }
}

function readAgentMap(db) {
  const map = new Map();
  for (const a of BUILTIN_AGENTS) map.set(a.key, { ...a });
  if (db && hasTable(db, 'mcp_agents')) {
    const rows = db.prepare('SELECT key, label, role_summary, created_at FROM mcp_agents ORDER BY created_at ASC, key ASC').all();
    for (const r of rows) {
      if (isValidAgentKey(r.key) && !BUILTIN_AGENT_SET.has(r.key)) {
        map.set(r.key, {
          key: r.key,
          label: r.label,
          roleSummary: r.role_summary || '自定义 Agent',
          builtin: false,
          createdAt: r.created_at,
        });
      }
    }
  }
  return map;
}

function readPolicyRow(db, tokenId, agentMap) {
  if (!db || !hasTable(db, 'mcp_token_policies')) return null;
  const p = db.prepare('SELECT * FROM mcp_token_policies WHERE token_id=?').get(tokenId);
  if (!p) return null;
  if (!isValidAgentKey(p.agent_key) || !agentMap.has(p.agent_key)) return { corrupt: true };
  if (p.transport !== 'bearer' && p.transport !== 'url') return { corrupt: true };
  if (!Number.isInteger(p.revision) || p.revision < 1) return { corrupt: true };
  try {
    const parsed = JSON.parse(p.capabilities_json);
    const caps = validateCapabilities(parsed);
    const agent = agentMap.get(p.agent_key);
    return {
      corrupt: false,
      agentKey: p.agent_key,
      agentLabel: agent.label,
      transport: p.transport,
      capabilities: caps,
      revision: p.revision,
      updatedAt: p.updated_at,
    };
  } catch {
    return { corrupt: true };
  }
}

const effectiveLegacyPermission = (db, row) => {
  if (row.permission !== 'read') return row.permission;
  if (hasTable(db, 'mcp_dot_url_grants')) {
    const grant = db.prepare('SELECT role FROM mcp_dot_url_grants WHERE token_id=?').get(row.id);
    if (grant?.role === 'dun') return 'dun_url';
  }
  if (!hasTable(db, 'mcp_token_scopes')) return 'read';
  const hit = db.prepare('SELECT scope FROM mcp_token_scopes WHERE token_id=?').get(row.id);
  return hit?.scope === 'contribute' ? 'contribute' : 'read';
};

const statusOf = (row, now) => {
  if (row.revoked_at) return 'revoked';
  if (row.expires_at) {
    const ms = Date.parse(row.expires_at);
    if (!Number.isFinite(ms) || ms <= now) return 'expired';
  }
  return 'active';
};

function formatMaskedToken(db, row, now, agentMap, legacyMap, allowOpsWrite) {
  const policy = readPolicyRow(db, row.id, agentMap);
  const auditStat = hasTable(db, 'mcp_tool_audit')
    ? db.prepare('SELECT MAX(at) AS last_call_at, COUNT(*) AS call_count FROM mcp_tool_audit WHERE token_id=?').get(row.id)
    : null;

  if (policy && !policy.corrupt) {
    return {
      id: row.id,
      name: row.name,
      prefix: row.prefix,
      permission: 'custom',
      policyMode: 'managed',
      transport: policy.transport,
      agentKey: policy.agentKey,
      agentLabel: policy.agentLabel,
      capabilities: policy.capabilities,
      capabilitySummary: summarizeCapabilities(policy.capabilities),
      revision: policy.revision,
      updatedAt: policy.updatedAt,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      lastUsedAt: row.last_used_at,
      lastCallAt: auditStat?.last_call_at || null,
      callCount: Number(auditStat?.call_count || 0),
      revokedAt: row.revoked_at,
      status: statusOf(row, now),
    };
  }

  const legPerm = effectiveLegacyPermission(db, row);
  const mappedRole = legPerm === 'dun_url' ? 'dun' : (legacyMap[row.id] || null);
  const mappedAgent = mappedRole ? agentMap.get(mappedRole) : null;
  const projectedCaps = policy?.corrupt
    ? []
    : projectLegacyPermission(legPerm, mappedRole, { allowOpsWrite });
  return {
    id: row.id,
    name: row.name,
    prefix: row.prefix,
    permission: legPerm,
    policyMode: policy?.corrupt ? 'corrupt' : 'legacy',
    transport: legPerm === 'dun_url' ? 'url' : 'bearer',
    agentKey: mappedRole,
    agentLabel: mappedAgent ? mappedAgent.label : '未绑定',
    capabilities: projectedCaps,
    capabilitySummary: policy?.corrupt ? '策略异常（已拦截）' : summarizeCapabilities(projectedCaps),
    revision: 0,
    updatedAt: null,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    lastUsedAt: row.last_used_at,
    lastCallAt: auditStat?.last_call_at || null,
    callCount: Number(auditStat?.call_count || 0),
    revokedAt: row.revoked_at,
    status: statusOf(row, now),
  };
}

/** 列出全部已登记 Agent（内置 + 自定义）。 */
export function listMcpAgents(env = process.env) {
  return withDb(env, false, db => [...readAgentMap(db).values()]);
}

/** 新增一个自定义独立 Agent（仅支持在后台安全生成）。 */
export function createMcpAgent(input, env = process.env, now = Date.now()) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) invalid('请求格式无效');
  assertAllowedKeys(input, ALLOWED_CREATE_AGENT_KEYS, '请求包含不支持的字段');
  const roleSummary = typeof input.roleSummary === 'string' ? input.roleSummary.trim().slice(0, 40) : '';
  if (/[\x00-\x1f\x7f<>]/.test(roleSummary) || /https?:\/\/|\binf_(?:dot\.)?/i.test(roleSummary)) {
    invalid('职责描述包含非法字符或敏感链接');
  }

  return withDb(env, true, db => {
    let agentOut;
    db.exec('BEGIN IMMEDIATE');
    try {
      const existing = [...readAgentMap(db).values()];
      const customCount = existing.filter(a => !a.builtin).length;
      if (customCount >= MAX_CUSTOM_AGENTS) {
        throw new McpTokenError('mcp_agent_limit', '自定义 Agent 数量已达上限');
      }
      let label;
      try {
        label = validateCustomAgentLabel(input.label, existing);
      } catch (e) {
        throw new McpTokenError('invalid_mcp_agent', e.message);
      }
      const key = `agent_${randomBytes(6).toString('hex')}`;
      const createdAt = iso(now);
      db.prepare('INSERT INTO mcp_agents(key, label, role_summary, created_at) VALUES(?,?,?,?)')
        .run(key, label, roleSummary || '自定义 Agent', createdAt);
      db.exec('COMMIT');
      agentOut = {
        key,
        label,
        roleSummary: roleSummary || '自定义 Agent',
        builtin: false,
        createdAt,
      };
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch {}
      throw e;
    }
    return agentOut;
  });
}

/** Live dispatch eligibility, without reading secrets or truncating to the management UI's last 64 tokens. */
export function activeReviewers(env = process.env, now = Date.now()) {
  return withDb(env, false, db => {
    const keys = new Set();
    if (!db || !hasTable(db, 'mcp_token_policies')) return keys;
    const agents = readAgentMap(db);
    for (const row of db.prepare('SELECT id, revoked_at, expires_at FROM mcp_tokens').all()) {
      if (statusOf(row, now) !== 'active') continue;
      const p = readPolicyRow(db, row.id, agents);
      if (p && !p.corrupt && p.capabilities.includes('tasks.approve') && p.capabilities.includes('tasks.read')) keys.add(p.agentKey);
    }
    return keys;
  });
}

// Re-check the exact grant and policy revision that issued the feedback. The
// independent reviewer does not need, and never acquires, lesson write access.
export const feedbackGrantHash = (id, revision) => createHash('sha256').update(`feedback:${id}:${revision}`).digest('hex');
export function liveFeedbackGrant(grant, actor, env, resolveLegacyActor, now = Date.now()) {
  if (!grant) return false;
  return withDb(env, false, db => {
    if (!db || !hasTable(db, 'mcp_tokens')) return false;
    const agents = readAgentMap(db);
    for (const row of db.prepare('SELECT id, permission, revoked_at, expires_at FROM mcp_tokens').all()) {
      if (statusOf(row, now) !== 'active') continue;
      const p = readPolicyRow(db, row.id, agents);
      if (p?.corrupt || feedbackGrantHash(row.id, p?.revision || 0) !== grant) continue;
      if (!p) return resolveLegacyActor({ id:row.id, permission:effectiveLegacyPermission(db, row) })?.role === actor;
      return p.agentKey === actor && ['tasks.report','lessons.read','lessons.propose'].every(cap => p.capabilities.includes(cap));
    }
    return false;
  });
}

/** 全部令牌（掩码，无明文/哈希），新的在前。 */
export function listMcpTokens(env = process.env, now = Date.now()) {
  const legacyMap = parseLegacyActorMap(env);
  const allowOpsWrite = env?.DOT_OPS_ALLOW_WRITE === '1';
  return withDb(env, false, db => {
    if (!db || !hasTable(db, 'mcp_tokens')) return [];
    const agentMap = readAgentMap(db);
    const rows = db.prepare('SELECT * FROM mcp_tokens ORDER BY created_at DESC, id DESC LIMIT 64').all();
    return rows.map(row => formatMaskedToken(db, row, now, agentMap, legacyMap, allowOpsWrite));
  });
}

/** 生成一把新令牌；明文只在这一次返回，之后只能吊销重发。 */
export function createMcpToken(input, env = process.env, now = Date.now()) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) invalid();
  const isPolicyMode = input.agentKey !== undefined || input.transport !== undefined || input.capabilities !== undefined;
  if (isPolicyMode && input.permission !== undefined) {
    invalid('不能同时传入旧版 permission 与新版独立授权参数');
  }

  if (!isPolicyMode) {
    assertAllowedKeys(input, ALLOWED_CREATE_LEGACY_KEYS);
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    if (!name || name.length > 60 || /[\x00-\x1f\x7f]/.test(name)) invalid();
    const permission = input.permission === undefined ? 'read' : input.permission;
    if (!LEGACY_PERMISSION_SET.has(permission)) invalid();
    let expiresAt = null;
    if (permission === 'dun_url') {
      const days = (input.expiresDays === undefined || input.expiresDays === null || input.expiresDays === '') ? 7 : input.expiresDays;
      if (!Number.isInteger(days) || days < 1 || days > 30) invalid();
      expiresAt = iso(now + days * 86400000);
    } else if (input.expiresDays !== undefined && input.expiresDays !== null && input.expiresDays !== '') {
      if (!Number.isInteger(input.expiresDays) || input.expiresDays < 1 || input.expiresDays > 3650) invalid();
      expiresAt = iso(now + input.expiresDays * 86400000);
    }
    const token = (permission === 'dun_url' ? 'inf_dot.' : 'inf_') + randomBytes(32).toString('base64url');
    const basePermission = (permission === 'contribute' || permission === 'dun_url') ? 'read' : permission;
    const row = {
      id: randomUUID(), name, token_hash: hashOf(token), prefix: token.slice(0, 12),
      permission: basePermission, created_at: iso(now), expires_at: expiresAt, last_used_at: null, revoked_at: null,
    };
    const legacyMap = parseLegacyActorMap(env);
    const allowOpsWrite = env?.DOT_OPS_ALLOW_WRITE === '1';
    let maskedOut;
    withDb(env, true, db => {
      db.exec('BEGIN IMMEDIATE');
      try {
        const active = db.prepare('SELECT COUNT(*) AS n FROM mcp_tokens WHERE revoked_at IS NULL').get().n;
        if (active >= MAX_ACTIVE) throw new McpTokenError('mcp_token_limit');
        db.prepare(`INSERT INTO mcp_tokens(id,name,token_hash,prefix,permission,created_at,expires_at,last_used_at,revoked_at)
          VALUES(?,?,?,?,?,?,?,?,NULL)`).run(row.id, row.name, row.token_hash, row.prefix,
          row.permission, row.created_at, row.expires_at, null);
        if (permission === 'contribute') {
          db.prepare('INSERT INTO mcp_token_scopes(token_id,scope) VALUES(?,?)').run(row.id, 'contribute');
        } else if (permission === 'dun_url') {
          db.prepare('INSERT INTO mcp_dot_url_grants(token_id,role) VALUES(?,?)').run(row.id, 'dun');
        }
        db.exec('COMMIT');
      } catch (e) {
        try { db.exec('ROLLBACK'); } catch {}
        throw e;
      }
      const agentMap = readAgentMap(db);
      maskedOut = formatMaskedToken(db, row, now, agentMap, legacyMap, allowOpsWrite);
    });
    return { token, record: maskedOut };
  }

  assertAllowedKeys(input, ALLOWED_CREATE_POLICY_KEYS);
  let transport;
  let capabilities;
  try {
    transport = validateTransport(input.transport ?? 'bearer');
    capabilities = validateCapabilities(input.capabilities);
  } catch (e) {
    invalid(e.message);
  }
  const agentKey = typeof input.agentKey === 'string' ? input.agentKey.trim() : '';
  if (!isValidAgentKey(agentKey)) invalid('无效的 Agent 身份');

  let expiresAt = null;
  if (transport === 'url') {
    const days = (input.expiresDays === undefined || input.expiresDays === null || input.expiresDays === '') ? 7 : input.expiresDays;
    if (!Number.isInteger(days) || days < 1 || days > 30) invalid('URL 链接有效期需为 1-30 天');
    expiresAt = iso(now + days * 86400000);
  } else if (input.expiresDays !== undefined && input.expiresDays !== null && input.expiresDays !== '') {
    if (!Number.isInteger(input.expiresDays) || input.expiresDays < 1 || input.expiresDays > 3650) invalid('有效期需为 1-3650 天');
    expiresAt = iso(now + input.expiresDays * 86400000);
  }

  const rawName = typeof input.name === 'string' ? input.name.trim() : '';
  if (rawName.length > 60 || /[\x00-\x1f\x7f]/.test(rawName)) invalid('令牌名称不合法');

  const token = (transport === 'url' ? 'inf_dot.' : 'inf_') + randomBytes(32).toString('base64url');
  const rawHash = hashOf(token);
  const storedHash = policyHashOf(rawHash);
  const legacyMap = parseLegacyActorMap(env);
  const allowOpsWrite = env?.DOT_OPS_ALLOW_WRITE === '1';

  let maskedOut;
  withDb(env, true, db => {
    const agentMap = readAgentMap(db);
    const agent = agentMap.get(agentKey);
    if (!agent) invalid('所选 Agent 不存在');
    const name = rawName || agent.label;
    const row = {
      id: randomUUID(), name, token_hash: storedHash, prefix: token.slice(0, 12),
      permission: 'read', created_at: iso(now), expires_at: expiresAt, last_used_at: null, revoked_at: null,
    };
    const updatedAt = iso(now);
    db.exec('BEGIN IMMEDIATE');
    try {
      const active = db.prepare('SELECT COUNT(*) AS n FROM mcp_tokens WHERE revoked_at IS NULL').get().n;
      if (active >= MAX_ACTIVE) throw new McpTokenError('mcp_token_limit');
      db.prepare(`INSERT INTO mcp_tokens(id,name,token_hash,prefix,permission,created_at,expires_at,last_used_at,revoked_at)
        VALUES(?,?,?,?,?,?,?,?,NULL)`).run(row.id, row.name, row.token_hash, row.prefix,
        row.permission, row.created_at, row.expires_at, null);
      db.prepare(`INSERT INTO mcp_token_policies(token_id,agent_key,transport,capabilities_json,revision,updated_at)
        VALUES(?,?,?,?,1,?)`).run(row.id, agentKey, transport, JSON.stringify(capabilities), updatedAt);
      db.exec('COMMIT');
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch {}
      throw e;
    }
    maskedOut = formatMaskedToken(db, row, now, agentMap, legacyMap, allowOpsWrite);
  });
  return { token, record: maskedOut };
}

/**
 * 原地更新已有令牌的业务权限（实时生效，不改连接方式，已绑定身份不可改）。
 * 未托管旧令牌首次编辑时原地升级为托管策略（使用域隔离哈希并将 base permission 降为 read）。
 */
export function updateMcpTokenPolicy(input, env = process.env, now = Date.now()) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) invalid();
  assertAllowedKeys(input, ALLOWED_UPDATE_POLICY_KEYS);
  const id = typeof input.id === 'string' ? input.id.trim() : '';
  if (!/^[0-9a-f-]{36}$/i.test(id)) invalid('无效的令牌 ID');
  if (!Number.isInteger(input.expectedRevision) || input.expectedRevision < 0) {
    invalid('缺少有效的策略版本号 expectedRevision');
  }

  let capabilities;
  try {
    capabilities = validateCapabilities(input.capabilities);
  } catch (e) {
    invalid(e.message);
  }

  const legacyMap = parseLegacyActorMap(env);
  const allowOpsWrite = env?.DOT_OPS_ALLOW_WRITE === '1';

  return withDb(env, true, db => {
    const agentMap = readAgentMap(db);
    let maskedOut;
    db.exec('BEGIN IMMEDIATE');
    try {
      const row = db.prepare('SELECT * FROM mcp_tokens WHERE id=?').get(id);
      if (!row) throw new McpTokenError('mcp_token_not_found');
      if (statusOf(row, now) !== 'active') {
        throw new McpTokenError('mcp_token_inactive', '已吊销或过期的令牌不能编辑权限，请重新生成');
      }
      const existingPolicy = db.prepare('SELECT * FROM mcp_token_policies WHERE token_id=?').get(id);
      const curRev = existingPolicy ? Number(existingPolicy.revision) : 0;
      if (input.expectedRevision !== curRev) {
        throw new McpTokenError('mcp_policy_conflict', '令牌权限已被其他操作更新，请刷新后重试');
      }

      const updatedAt = iso(now);
      if (existingPolicy) {
        const parsedPolicy = readPolicyRow(db, id, agentMap);
        if (!parsedPolicy || parsedPolicy.corrupt) {
          throw new McpTokenError('invalid_mcp_token', '该令牌策略记录已损坏或绑定的 Agent 已不可用，请吊销后重发');
        }
        if (input.agentKey !== undefined && input.agentKey !== existingPolicy.agent_key) {
          invalid('已绑定身份的令牌不能直接改绑为其他 Agent，请重新生成');
        }
        const nextRev = Number(existingPolicy.revision || 1) + 1;
        db.prepare('UPDATE mcp_token_policies SET capabilities_json=?, revision=?, updated_at=? WHERE token_id=?')
          .run(JSON.stringify(capabilities), nextRev, updatedAt, id);
      } else {
        const legPerm = effectiveLegacyPermission(db, row);
        const existingAgentKey = legPerm === 'dun_url' ? 'dun' : (legacyMap[id] || null);
        let targetAgentKey = existingAgentKey;
        if (input.agentKey !== undefined && input.agentKey !== null && input.agentKey !== '') {
          const requested = String(input.agentKey).trim();
          if (existingAgentKey && requested !== existingAgentKey) {
            invalid('已绑定身份的令牌不能直接改绑为其他 Agent，请重新生成');
          }
          if (!isValidAgentKey(requested) || !agentMap.has(requested)) {
            invalid('所选 Agent 不存在');
          }
          targetAgentKey = requested;
        }
        if (!targetAgentKey) {
          invalid('未绑定身份的旧令牌需先选择所属 Agent 才能保存独立权限');
        }
        const transport = legPerm === 'dun_url' ? 'url' : 'bearer';
        const nextHash = policyHashOf(row.token_hash);
        db.prepare("UPDATE mcp_tokens SET token_hash=?, permission='read' WHERE id=?").run(nextHash, id);
        db.prepare('DELETE FROM mcp_token_scopes WHERE token_id=?').run(id);
        db.prepare('DELETE FROM mcp_dot_url_grants WHERE token_id=?').run(id);
        db.prepare(`INSERT INTO mcp_token_policies(token_id,agent_key,transport,capabilities_json,revision,updated_at)
          VALUES(?,?,?,?,1,?)`).run(id, targetAgentKey, transport, JSON.stringify(capabilities), updatedAt);
      }
      db.exec('COMMIT');
      const updatedRow = db.prepare('SELECT * FROM mcp_tokens WHERE id=?').get(id);
      maskedOut = formatMaskedToken(db, updatedRow, now, agentMap, legacyMap, allowOpsWrite);
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch {}
      throw e;
    }
    return maskedOut;
  });
}

/** 吊销一把令牌（立即失效）；已吊销的重复吊销算成功。 */
export function revokeMcpToken(id, env = process.env, now = Date.now()) {
  if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/i.test(id)) invalid();
  const legacyMap = parseLegacyActorMap(env);
  const allowOpsWrite = env?.DOT_OPS_ALLOW_WRITE === '1';
  return withDb(env, true, db => {
    const row = db.prepare('SELECT * FROM mcp_tokens WHERE id=?').get(id);
    if (!row) throw new McpTokenError('mcp_token_not_found');
    if (!row.revoked_at) {
      db.prepare('UPDATE mcp_tokens SET revoked_at=? WHERE id=?').run(iso(now), id);
      row.revoked_at = iso(now);
    }
    const agentMap = readAgentMap(db);
    return formatMaskedToken(db, row, now, agentMap, legacyMap, allowOpsWrite);
  });
}

/** 读取单把令牌的最新活跃策略（用于请求执行前二次核对是否已吊销/过期/改权）。 */
export function getActiveManagedPolicy(tokenId, expectedMode = null, env = process.env, now = Date.now()) {
  if (typeof tokenId !== 'string' || !/^[0-9a-f-]{36}$/i.test(tokenId)) return null;
  if (typeof env.JOT_DATA !== 'string' || !isAbsolute(env.JOT_DATA) ||
      !existsSync(join(env.JOT_DATA, 'mcp-tokens.sqlite'))) return null;
  try {
    return withDb(env, false, db => {
      if (!db || !hasTable(db, 'mcp_tokens')) return null;
      const row = db.prepare('SELECT * FROM mcp_tokens WHERE id=?').get(tokenId);
      if (!row || statusOf(row, now) !== 'active') return null;
      const agentMap = readAgentMap(db);
      const policy = readPolicyRow(db, row.id, agentMap);
      if (!policy || policy.corrupt) return null;
      if (expectedMode && policy.transport !== expectedMode) return null;
      if (policy.transport === 'url' && (!row.expires_at || !Number.isFinite(Date.parse(row.expires_at)))) {
        return null;
      }
      return policy;
    });
  } catch {
    return null;
  }
}

function authenticateTokenByMode(token, mode, env = process.env, now = Date.now()) {
  const formatRe = mode === 'url'
    ? /^inf_dot\.[A-Za-z0-9_-]{43}$/
    : /^inf_[A-Za-z0-9_-]{32,80}$/;
  if (typeof token !== 'string' || !formatRe.test(token)) return null;
  if (typeof env.JOT_DATA !== 'string' || !isAbsolute(env.JOT_DATA) ||
      !existsSync(join(env.JOT_DATA, 'mcp-tokens.sqlite'))) return null;
  const rawHash = hashOf(token);
  const managedHash = policyHashOf(rawHash);
  try {
    return withDb(env, true, db => {
      const agentMap = readAgentMap(db);
      const managedRow = db.prepare('SELECT * FROM mcp_tokens WHERE token_hash=?').get(managedHash);
      if (managedRow) {
        if (statusOf(managedRow, now) !== 'active') return null;
        const policy = readPolicyRow(db, managedRow.id, agentMap);
        if (!policy || policy.corrupt) return null;
        if (policy.transport !== mode) return null;
        if (mode === 'url' && (!managedRow.expires_at || !Number.isFinite(Date.parse(managedRow.expires_at)))) {
          return null;
        }
        if (!managedRow.last_used_at || now - Date.parse(managedRow.last_used_at) > 60000) {
          db.prepare('UPDATE mcp_tokens SET last_used_at=? WHERE id=?').run(iso(now), managedRow.id);
        }
        return {
          id: managedRow.id,
          name: managedRow.name,
          permission: 'custom',
          policy: {
            agentKey: policy.agentKey,
            agentLabel: policy.agentLabel,
            transport: policy.transport,
            capabilities: policy.capabilities,
            revision: policy.revision,
          },
        };
      }

      const row = db.prepare('SELECT * FROM mcp_tokens WHERE token_hash=?').get(rawHash);
      if (!row || statusOf(row, now) !== 'active') return null;
      // 防御：未迁移 hash 的行若意外存在策略行，直接拒绝
      if (hasTable(db, 'mcp_token_policies') &&
          db.prepare('SELECT 1 FROM mcp_token_policies WHERE token_id=?').get(row.id)) {
        return null;
      }
      const perm = effectiveLegacyPermission(db, row);
      if (mode === 'url') {
        if (!row.expires_at || !Number.isFinite(Date.parse(row.expires_at))) return null;
        if (perm !== 'dun_url' || !hasTable(db, 'mcp_dot_url_grants')) return null;
        const grant = db.prepare('SELECT role FROM mcp_dot_url_grants WHERE token_id=?').get(row.id);
        if (grant?.role !== 'dun') return null;
      } else if (perm === 'dun_url') {
        return null;
      }
      if (!row.last_used_at || now - Date.parse(row.last_used_at) > 60000) {
        db.prepare('UPDATE mcp_tokens SET last_used_at=? WHERE id=?').run(iso(now), row.id);
      }
      return mode === 'url'
        ? { id: row.id, name: row.name, permission: 'dun_url', dotUrlRole: 'dun' }
        : { id: row.id, name: row.name, permission: perm };
    });
  } catch { return null; }
}

export function authenticateMcpToken(token, env = process.env, now = Date.now()) {
  return authenticateTokenByMode(token, 'bearer', env, now);
}

export function authenticateDotUrlToken(token, env = process.env, now = Date.now()) {
  return authenticateTokenByMode(token, 'url', env, now);
}

export function activeMcpTokenCount(env = process.env, now = Date.now()) {
  try { return listMcpTokens(env, now).filter(t => t.status === 'active').length; }
  catch { return 0; }
}

const ALLOWED_AUDIT_DETAILS = new Set([
  '', 'ok', 'tool_error', 'policy_denied', 'unauthorized_tool', 'schema_rejected',
]);

/** 写入脱敏的工具调用审计记录（单次调用仅记录一条，detail 仅存固定代码，绝不存业务原文/异常详情/密钥）。 */
export function recordMcpToolAudit(entry, env = process.env, now = Date.now()) {
  if (!entry || typeof entry !== 'object') return false;
  if (typeof env.JOT_DATA !== 'string' || !isAbsolute(env.JOT_DATA) ||
      !existsSync(join(env.JOT_DATA, 'mcp-tokens.sqlite'))) return false;
  const rawTid = typeof entry.tokenId === 'string' ? entry.tokenId.trim() : '';
  const tokenId = (/^[0-9a-f-]{36}$/i.test(rawTid) || rawTid === 'master') ? rawTid : 'unknown';
  const agentKey = typeof entry.agentKey === 'string' && (isValidAgentKey(entry.agentKey) || ['unbound', 'master', 'legacy'].includes(entry.agentKey))
    ? entry.agentKey
    : 'unbound';
  const agentLabel = typeof entry.agentLabel === 'string' ? entry.agentLabel.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 32) : '未绑定';
  const transport = entry.transport === 'url' ? 'url' : (entry.transport === 'legacy_master' ? 'master' : 'bearer');
  const toolName = KNOWN_TOOL_NAMES.has(entry.toolName) ? entry.toolName : 'unknown';
  const action = typeof entry.action === 'string' && AUDIT_ACTION_SET.has(entry.action) ? entry.action : 'call';
  const outcome = ['ok', 'error', 'denied'].includes(entry.outcome) ? entry.outcome : 'error';
  const detail = typeof entry.detail === 'string' && ALLOWED_AUDIT_DETAILS.has(entry.detail) ? entry.detail : '';
  try {
    withDb(env, true, db => {
      db.prepare(`INSERT INTO mcp_tool_audit(at,token_id,token_name,agent_key,agent_label,transport,tool_name,action,outcome,detail)
        VALUES(?,?,?,?,?,?,?,?,?,?)`).run(
        iso(now), tokenId, '', agentKey, agentLabel, transport, toolName, action, outcome, detail,
      );
      const countRow = db.prepare('SELECT COUNT(*) AS n FROM mcp_tool_audit').get();
      if (countRow && countRow.n > MAX_AUDIT_ROWS) {
        db.prepare('DELETE FROM mcp_tool_audit WHERE id IN (SELECT id FROM mcp_tool_audit ORDER BY id ASC LIMIT ?)')
          .run(countRow.n - MAX_AUDIT_ROWS);
      }
    });
    return true;
  } catch {
    return false;
  }
}

/** 按 tokenId 查询最近 20 条脱敏调用审计。 */
export function listMcpToolAudit({ tokenId, limit = 20 } = {}, env = process.env) {
  if (typeof tokenId !== 'string' || !/^[0-9a-f-]{36}$/i.test(tokenId)) invalid('无效的令牌 ID');
  const lim = Number.isInteger(limit) ? Math.min(20, Math.max(1, limit)) : 20;
  return withDb(env, false, db => {
    if (!db || !hasTable(db, 'mcp_tool_audit')) return [];
    const rows = db.prepare(`SELECT id, at, token_id, agent_key, agent_label, transport, tool_name, action, outcome, detail
      FROM mcp_tool_audit WHERE token_id=? ORDER BY id DESC LIMIT ?`).all(tokenId, lim);
    return rows.map(r => ({
      id: r.id,
      at: r.at,
      tokenId: r.token_id,
      agentKey: r.agent_key,
      agentLabel: r.agent_label,
      transport: r.transport,
      toolName: r.tool_name,
      action: r.action,
      outcome: r.outcome,
      detail: r.detail,
    }));
  });
}

/** 内部只读查询：按工具名集合读取近期成功的脱敏调用审计，用于站点日历回溯历史写入 Agent。 */
export function listRecentMcpToolAudit({ toolNames = [], limit = 2000 } = {}, env = process.env) {
  const validTools = (Array.isArray(toolNames) ? toolNames : []).filter(t => KNOWN_TOOL_NAMES.has(t));
  const lim = Number.isInteger(limit) ? Math.min(2000, Math.max(1, limit)) : 2000;
  try {
    return withDb(env, false, db => {
      if (!db || !hasTable(db, 'mcp_tool_audit')) return [];
      const rows = validTools.length
        ? db.prepare(`SELECT id, at, token_id, agent_key, agent_label, transport, tool_name, action, outcome
            FROM mcp_tool_audit WHERE outcome='ok' AND tool_name IN (${validTools.map(() => '?').join(',')})
            ORDER BY id DESC LIMIT ?`).all(...validTools, lim)
        : db.prepare(`SELECT id, at, token_id, agent_key, agent_label, transport, tool_name, action, outcome
            FROM mcp_tool_audit WHERE outcome='ok' ORDER BY id DESC LIMIT ?`).all(lim);
      return rows.map(r => ({
        id: r.id,
        at: r.at,
        tokenId: r.token_id,
        agentKey: r.agent_key,
        agentLabel: r.agent_label,
        transport: r.transport,
        toolName: r.tool_name,
        action: r.action,
        outcome: r.outcome,
      }));
    });
  } catch {
    return [];
  }
}
