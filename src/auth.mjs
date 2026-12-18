// 管理员登录：正式登录页 + 持久化会话 cookie，替代反向代理的 Basic Auth 弹窗。
// 启用方式：环境变量 JOT_ADMIN_PASSWORD_HASH 填现有 htpasswd 的 sha512crypt（$6$...）哈希，
// JOT_ADMIN_USER 填用户名（默认 admin）。没填哈希就不启用（本地使用保持原样）。
// 密码不落盘、不进仓库；会话 cookie 用哈希派生的密钥签名，改密码即全员掉线。
import crypto from 'node:crypto';
import fs from 'node:fs';

export const SESSION_COOKIE = 'jr_session';
export const SESSION_MAX_AGE = 30 * 24 * 3600; // 记住登录 30 天

const B64 = './0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const sha512 = (...parts) => {
  const h = crypto.createHash('sha512');
  for (const p of parts) h.update(p);
  return h.digest();
};
const repeatTo = (buf, len) => {
  if (!len) return Buffer.alloc(0);
  const out = Buffer.alloc(len);
  for (let i = 0; i < len; i += buf.length) buf.copy(out, i, 0, Math.min(buf.length, len - i));
  return out;
};

/** sha512crypt（$6$），和 htpasswd / openssl passwd -6 同一算法，只做校验用 */
export function sha512crypt(password, setting) {
  const m = String(setting).match(/^\$6\$(?:rounds=(\d+)\$)?([./0-9A-Za-z]{1,16})(?:\$|$)/);
  if (!m) return null;
  const rounds = Math.min(999_999_999, Math.max(1000, Number(m[1] || 5000)));
  const salt = Buffer.from(m[2], 'utf8');
  const pw = Buffer.from(String(password), 'utf8');
  const b = sha512(pw, salt, pw);
  const aParts = [pw, salt, repeatTo(b, pw.length)];
  for (let n = pw.length; n > 0; n >>= 1) aParts.push(n & 1 ? b : pw);
  let a = sha512(...aParts);
  const p = repeatTo(sha512(...Array.from({ length: pw.length }, () => pw)), pw.length);
  const s = repeatTo(sha512(...Array.from({ length: 16 + a[0] }, () => salt)), salt.length);
  for (let i = 0; i < rounds; i++) {
    const parts = [i & 1 ? p : a];
    if (i % 3) parts.push(s);
    if (i % 7) parts.push(p);
    parts.push(i & 1 ? a : p);
    a = sha512(...parts);
  }
  const order = [[0,21,42],[22,43,1],[44,2,23],[3,24,45],[25,46,4],[47,5,26],[6,27,48],[28,49,7],
    [50,8,29],[9,30,51],[31,52,10],[53,11,32],[12,33,54],[34,55,13],[56,14,35],[15,36,57],
    [37,58,16],[59,17,38],[18,39,60],[40,61,19],[62,20,41]];
  let out = '';
  const enc = (v, n) => { for (let i = 0; i < n; i++) { out += B64[v & 63]; v >>= 6; } };
  for (const [x, y, z] of order) enc((a[x] << 16) | (a[y] << 8) | a[z], 4);
  enc(a[63], 2);
  const head = m[1] ? `$6$rounds=${rounds}$${m[2]}$` : `$6$${m[2]}$`;
  return head + out;
}

const safeEq = (a, b) => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

export function authConfig(env = process.env) {
  let hash = env.JOT_ADMIN_PASSWORD_HASH || '';
  let user = env.JOT_ADMIN_USER || 'admin';
  // 也可以直接挂现有 htpasswd 文件进来（JOT_ADMIN_HTPASSWD_FILE），哈希不进环境变量
  if (!hash && env.JOT_ADMIN_HTPASSWD_FILE) {
    try {
      const line = fs.readFileSync(env.JOT_ADMIN_HTPASSWD_FILE, 'utf8').split('\n').find((l) => l.includes(':'));
      const i = line?.indexOf(':') ?? -1;
      if (i > 0) { user = env.JOT_ADMIN_USER || line.slice(0, i); hash = line.slice(i + 1).trim(); }
    } catch { /* 读不到就不启用，边缘 Basic Auth 还在时不会裸奔 */ }
  }
  if (!/^\$6\$(?:rounds=\d+\$)?[./0-9A-Za-z]{1,16}\$[./0-9A-Za-z]{86}$/.test(hash)) return null;
  return { user, hash };
}

export function checkLogin(cfg, user, password) {
  if (!cfg || typeof user !== 'string' || typeof password !== 'string' || !password || password.length > 256) return false;
  const computed = sha512crypt(password, cfg.hash);
  // 用户名不对也照样算完哈希，不给时序提示
  return safeEq(user, cfg.user) && computed !== null && safeEq(computed, cfg.hash);
}

const sessionKey = (cfg) => crypto.createHash('sha256').update(`jr-session:${cfg.hash}`).digest();

export function makeSession(cfg, now = Date.now()) {
  const payload = Buffer.from(JSON.stringify({ u: cfg.user, exp: Math.floor(now / 1000) + SESSION_MAX_AGE })).toString('base64url');
  const sig = crypto.createHmac('sha256', sessionKey(cfg)).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

export function verifySession(cfg, token, now = Date.now()) {
  if (!cfg || typeof token !== 'string') return false;
  const [payload, sig, extra] = token.split('.');
  if (!payload || !sig || extra) return false;
  const want = crypto.createHmac('sha256', sessionKey(cfg)).update(payload).digest('base64url');
  if (!safeEq(sig, want)) return false;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return data.u === cfg.user && Number.isFinite(data.exp) && data.exp > Math.floor(now / 1000);
  } catch { return false; }
}

export function sessionCookie(token, { secure = true } = {}) {
  return `${SESSION_COOKIE}=${token}; Path=/; Max-Age=${SESSION_MAX_AGE}; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;
}
export const clearCookie = ({ secure = true } = {}) =>
  `${SESSION_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;

export function cookieValue(req, name = SESSION_COOKIE) {
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}
