// inf 自身 MCP 的多把访问令牌（参考 GFS 引擎的令牌设计：名称/权限/有效天数）。
// 每把令牌给一个 agent：名称（给谁用）、权限 read（只读）/ write（可写台账）、
// 有效天数（留空不过期）。明文只在生成时返回一次，库里只存 sha256 哈希 + 前缀掩码；
// 可吊销，记录创建/最后使用时间。原单令牌（DOT_MCP_TOKEN）兼容保留，视为全权主令牌。
// 存储：JOT_DATA/mcp-tokens.sqlite（0600），UI 与 MCP 两个容器共享同一数据卷。
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, lstatSync, openSync, closeSync, constants, existsSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { createHash, randomBytes, randomUUID } from 'node:crypto';

export class McpTokenError extends Error {
  constructor(reason) { super(reason); this.reason = reason; }
}
const invalid = () => { throw new McpTokenError('invalid_mcp_token'); };

const MAX_ACTIVE = 32;
const hashOf = token => createHash('sha256').update(token).digest('hex');
const iso = ms => new Date(ms).toISOString();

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
  if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o777) !== 0o600) {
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
        role TEXT NOT NULL CHECK(role = 'dun')) STRICT`);
    }
    return cb(db);
  } finally { db.close(); }
}

const hasTable = (db, name) => !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name);
const effectivePermission = (db, row) => {
  if (row.permission !== 'read') return row.permission;
  if (hasTable(db, 'mcp_dot_url_grants')) {
    const grant = db.prepare('SELECT role FROM mcp_dot_url_grants WHERE token_id=?').get(row.id);
    if (grant?.role === 'dun') return 'dun_url';
  }
  if (!hasTable(db, 'mcp_token_scopes')) return 'read';
  const hit = db.prepare('SELECT scope FROM mcp_token_scopes WHERE token_id=?').get(row.id);
  return hit?.scope === 'contribute' ? 'contribute' : 'read';
};

const statusOf = (row, now) => row.revoked_at ? 'revoked'
  : row.expires_at && Date.parse(row.expires_at) <= now ? 'expired' : 'active';
const masked = (row, now, permission = row.permission) => ({
  id: row.id, name: row.name, prefix: row.prefix, permission,
  createdAt: row.created_at, expiresAt: row.expires_at, lastUsedAt: row.last_used_at,
  revokedAt: row.revoked_at, status: statusOf(row, now),
});

/** 全部令牌（掩码，无明文/哈希），新的在前。 */
export function listMcpTokens(env = process.env, now = Date.now()) {
  return withDb(env, false, db => {
    if (!db || !hasTable(db, 'mcp_tokens')) return [];
    const rows = db.prepare('SELECT * FROM mcp_tokens ORDER BY created_at DESC, id DESC LIMIT 64').all();
    return rows.map(row => masked(row, now, effectivePermission(db, row)));
  });
}

/** 生成一把新令牌；明文只在这一次返回，之后只能吊销重发。 */
export function createMcpToken(input, env = process.env, now = Date.now()) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) invalid();
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (!name || name.length > 60 || /[\x00-\x1f\x7f]/.test(name)) invalid();
  const permission = input.permission === undefined ? 'read' : input.permission;
  if (!['read', 'contribute', 'write', 'dun_url'].includes(permission)) invalid();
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
  withDb(env, true, db => {
    const active = db.prepare('SELECT COUNT(*) AS n FROM mcp_tokens WHERE revoked_at IS NULL').get().n;
    if (active >= MAX_ACTIVE) throw new McpTokenError('mcp_token_limit');
    db.exec('BEGIN IMMEDIATE');
    try {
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
  });
  return { token, record: masked(row, now, permission) };
}

/** 吊销一把令牌（立即失效）；已吊销的重复吊销算成功。 */
export function revokeMcpToken(id, env = process.env, now = Date.now()) {
  if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/i.test(id)) invalid();
  return withDb(env, true, db => {
    const row = db.prepare('SELECT * FROM mcp_tokens WHERE id=?').get(id);
    if (!row) throw new McpTokenError('mcp_token_not_found');
    if (!row.revoked_at) {
      db.prepare('UPDATE mcp_tokens SET revoked_at=? WHERE id=?').run(iso(now), id);
      row.revoked_at = iso(now);
    }
    return masked(row, now, effectivePermission(db, row));
  });
}

function authenticateTokenByMode(token, mode, env = process.env, now = Date.now()) {
  const formatRe = mode === 'dot_url'
    ? /^inf_dot\.[A-Za-z0-9_-]{43}$/
    : /^inf_[A-Za-z0-9_-]{32,80}$/;
  if (typeof token !== 'string' || !formatRe.test(token)) return null;
  // 还没生成过令牌时不建库，免得公网乱试的请求在数据卷里留文件
  if (typeof env.JOT_DATA !== 'string' || !isAbsolute(env.JOT_DATA) ||
      !existsSync(join(env.JOT_DATA, 'mcp-tokens.sqlite'))) return null;
  try {
    return withDb(env, true, db => {
      const row = db.prepare('SELECT * FROM mcp_tokens WHERE token_hash=?').get(hashOf(token));
      if (!row || statusOf(row, now) !== 'active') return null;
      const perm = effectivePermission(db, row);
      if (mode === 'dot_url') {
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
      return mode === 'dot_url'
        ? { id: row.id, name: row.name, permission: 'dun_url', dotUrlRole: 'dun' }
        : { id: row.id, name: row.name, permission: perm };
    });
  } catch { return null; }
}

/**
 * 按明文验一把 Bearer 令牌：命中且未吊销/未过期返回 {id,name,permission}，否则 null。
 * 拒绝 Dot 专用 URL 令牌走 Bearer。
 */
export function authenticateMcpToken(token, env = process.env, now = Date.now()) {
  return authenticateTokenByMode(token, 'bearer', env, now);
}

/**
 * 按明文验一把 Dot 专用 URL 令牌：仅接受 inf_dot.<43位base64url>、有有效期限且有 mcp_dot_url_grants(dun) 授权。
 */
export function authenticateDotUrlToken(token, env = process.env, now = Date.now()) {
  return authenticateTokenByMode(token, 'dot_url', env, now);
}

/** 还能用的令牌数（MCP 管理清单判断「令牌已配置」用）。 */
export function activeMcpTokenCount(env = process.env, now = Date.now()) {
  try { return listMcpTokens(env, now).filter(t => t.status === 'active').length; }
  catch { return 0; }
}
