// 管理员登录：sha512crypt 校验（与 htpasswd 同算法）、会话签名与过期、cookie 形状。
import assert from 'node:assert/strict';
import test from 'node:test';
import { authConfig, checkLogin, clearCookie, cookieValue, makeSession, sessionCookie, sha512crypt, verifySession } from '../src/auth.mjs';

// openssl passwd -6 -salt testsalt123 生成的测试向量（非真实密码）
const HASH = '$6$testsalt123$bAN77wKhV8IZVixePBbLHJzUxpcEvlR7pgr6HC6VF/jEtglJZm1uDftp.ziVaPth7wfmHcPCH8iW1Co5koGmb/';

test('sha512crypt 与 htpasswd 同算法', () => {
  assert.equal(sha512crypt('test-password-123', HASH), HASH);
  assert.notEqual(sha512crypt('wrong', HASH), HASH);
  assert.equal(sha512crypt('x', 'not-a-hash'), null);
});

test('没配哈希不启用登录', () => {
  assert.equal(authConfig({}), null);
  assert.equal(authConfig({ JOT_ADMIN_PASSWORD_HASH: 'plain' }), null);
  assert.equal(authConfig({ JOT_ADMIN_PASSWORD_HASH: HASH }).user, 'admin');
});

test('登录校验：对的过，错密码/错用户名不过', () => {
  const cfg = authConfig({ JOT_ADMIN_PASSWORD_HASH: HASH });
  assert.equal(checkLogin(cfg, 'admin', 'test-password-123'), true);
  assert.equal(checkLogin(cfg, 'admin', 'nope'), false);
  assert.equal(checkLogin(cfg, 'root', 'test-password-123'), false);
  assert.equal(checkLogin(cfg, 'admin', ''), false);
});

test('会话 cookie：签名、过期、篡改', () => {
  const cfg = authConfig({ JOT_ADMIN_PASSWORD_HASH: HASH });
  const t = makeSession(cfg, 1_700_000_000_000);
  assert.equal(verifySession(cfg, t, 1_700_000_000_000), true);
  assert.equal(verifySession(cfg, t, 1_700_000_000_000 + 31 * 24 * 3600_000), false);
  assert.equal(verifySession(cfg, `${t}x`, 1_700_000_000_000), false);
  assert.equal(verifySession(cfg, null), false);
  const c = sessionCookie(t);
  assert.match(c, /HttpOnly/);
  assert.match(c, /Secure/);
  assert.match(c, /SameSite=Lax/);
  assert.match(c, /Max-Age=2592000/);
  assert.match(clearCookie(), /Max-Age=0/);
  assert.equal(cookieValue({ headers: { cookie: `a=1; jr_session=${t}; b=2` } }), t);
});
