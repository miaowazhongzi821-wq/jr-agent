import { pathToFileURL } from 'node:url';

const metadataPath = '/.well-known/oauth-protected-resource/mcp';
const expectedScope = 'jr_agent:read';
const protocolVersion = '2025-03-26';

function parseHttps(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || value !== url.href)
    throw new Error('仅接受规范 HTTPS 地址，不得含账号、参数或片段。');
  return url;
}
async function jsonBounded(response) {
  if (!/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') || ''))
    throw new Error('返回的不是 MCP OAuth JSON；检查反向代理是否误转网页入口。');
  const read = response.body.getReader();
  const chunks = []; let size = 0;
  try {
    for (;;) {
      const { value, done } = await read.read();
      if (done) break;
      size += value.length;
      if (size > 16384) throw new Error('OAuth 元数据异常过大。');
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } finally {
    await read.cancel().catch(() => {});
  }
}

export async function verifyAnonymousMcpBoundary(resource, issuer, fetcher = fetch) {
  const endpoint = parseHttps(resource);
  const expectedIssuer = parseHttps(issuer);
  if (endpoint.pathname !== '/mcp') throw new Error('资源地址须是准确的 /mcp。');
  const meta = new URL(metadataPath, endpoint.origin);
  const headers = { accept:'application/json' };
  const request = (url, init) => fetcher(url, { ...init, redirect:'error', cache:'no-store', signal:AbortSignal.timeout(9000) });
  const metadataResult = await request(meta, { method:'GET',headers });
  if (metadataResult.status !== 200) throw new Error(`OAuth 发现地址 HTTP ${metadataResult.status}，不是 200。`);
  const m = await jsonBounded(metadataResult);
  if (m.resource !== endpoint.href || JSON.stringify(m.authorization_servers) !== JSON.stringify([expectedIssuer.href]) ||
    JSON.stringify(m.scopes_supported) !== JSON.stringify([expectedScope]))
    throw new Error('OAuth 的资源、发行者或只读权限与预期不一致。');
  const challenge = await request(endpoint, {method:'POST',
    headers:{accept:'application/json, text/event-stream','content-type':'application/json'},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion,capabilities:{},clientInfo:{name:'inf-edge-acceptance',version:'1.0.0'}}})});
  try {
    const h=challenge.headers.get('www-authenticate') ?? '';
    if (challenge.status !== 401 || !/^Bearer\s/i.test(h) || /\bBasic\b/i.test(h) ||
        !h.includes(`resource_metadata="${meta.href}"`))
      throw new Error(`匿名请求 HTTP ${challenge.status}：预期为指向准确元数据地址的 Bearer 401，不接受浏览器 Basic 认证。`);
  } finally { await challenge.body?.cancel().catch(() => {}); }
  return {status:'anonymous_boundary_verified',authenticatedToolDiscovery:false,dotRead:false};
}
export async function verifyOidcDiscovery(issuer, fetcher = fetch) {
  const expected = parseHttps(issuer);
  const discovery = new URL(expected.pathname.replace(/\/$/, '') + '/.well-known/openid-configuration', expected.origin);
  const result = await fetcher(discovery, { method:'GET', headers:{accept:'application/json'},redirect:'error',
    cache:'no-store', signal:AbortSignal.timeout(9000) });
  if (result.status !== 200) throw new Error(`签发方发现地址 HTTP ${result.status}，不是 200。`);
  const m = await jsonBounded(result);
  if (m.issuer !== issuer || !m.code_challenge_methods_supported?.includes('S256') ||
      !m.response_types_supported?.includes('code') ||
      (m.grant_types_supported && !m.grant_types_supported.includes('authorization_code')))
    throw new Error('签发方未发布预期 issuer、PKCE S256 或授权码能力。');
  for (const field of ['authorization_endpoint','token_endpoint','jwks_uri']) {
    if (!m[field] || parseHttps(m[field]).origin !== expected.origin)
      throw new Error('签发方的端点必须是预期 HTTPS 同源地址。');
  }
  return {status:'issuer_metadata_verified',realTokenIssued:false};
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [resource, issuer, ...extra]=process.argv.slice(2);
  if (!resource || !issuer || extra.length) {
    console.error('用法：node check-readonly-mcp.mjs <准确 HTTPS MCP 资源地址> <准确 HTTPS OAuth issuer>');
    process.exitCode=2;
  } else {
    try { console.log(JSON.stringify({proxy:await verifyAnonymousMcpBoundary(resource,issuer),identity:await verifyOidcDiscovery(issuer)})); }
    catch (e) { console.error('边界验收失败：'+(e instanceof TypeError ? '网络、重定向、TLS 或地址不可用。' : e.message));process.exitCode=1; }
  }
}
