import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';

let seen = null;
const srv = http.createServer((req, res) => {
  let b = '';
  req.on('data', (c) => { b += c; });
  req.on('end', () => {
    seen = new URLSearchParams(b);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ access_token: 'at-test', expires_in: 3600 }));
  });
});
await new Promise((r) => srv.listen(0, '127.0.0.1', r));
process.env.JOT_GOOGLE_TOKEN_URL = `http://127.0.0.1:${srv.address().port}/token`;
process.env.JOT_GSC_API = `http://127.0.0.1:${srv.address().port}/gsc`;
const { parseKey, createClient } = await import('../connectors/gsc-archive.mjs');

test('OAuth 凭证解析与 refresh_token 换 token', async () => {
  const cred = parseKey(JSON.stringify({ type: 'oauth', client_id: '123-abc.apps.googleusercontent.com', client_secret: 'secret-value', refresh_token: 'refresh-value' }));
  assert.equal(cred.type, 'oauth');
  const client = createClient(cred, { tries: 1 });
  assert.equal(await client.getToken(), 'at-test');
  assert.equal(seen.get('grant_type'), 'refresh_token');
  assert.equal(seen.get('refresh_token'), 'refresh-value');
  srv.close();
});

test('OAuth 未授权时报错提示去授权', async () => {
  const cred = parseKey(JSON.stringify({ type: 'oauth', client_id: '123-abc.apps.googleusercontent.com', client_secret: 'secret-value' }));
  await assert.rejects(() => createClient(cred, { tries: 1 }).getToken(), /还没授权/);
});
