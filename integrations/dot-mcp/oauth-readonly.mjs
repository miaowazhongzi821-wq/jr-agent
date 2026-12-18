import { createServer } from 'node:http';
import { isIP } from 'node:net';
import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';

const BODY_LIMIT = 16 * 1024;
const inFlightLimit = 8;
const MCP = '/mcp';
const META = '/.well-known/oauth-protected-resource/mcp';
const getIP = addr => addr?.startsWith('::ffff:') && isIP(addr.slice(7)) === 4 ? addr.slice(7) : addr;
const e = code => Object.assign(new Error('Invalid request'), { status:code });
function body(req) {
  return new Promise((resolve, reject) => {
    let size = 0, ended = false;
    const pieces = [];
    const fail = err => { if (!ended) { ended = true; reject(err); } };
    req.on('data', part => {
      if (ended) return;
      size += part.length;
      if (size > BODY_LIMIT) fail(e(413));
      else pieces.push(part);
    });
    req.once('aborted', () => fail(e(400)));
    req.once('error', () => fail(e(400)));
    req.once('end', () => {
      if (ended) return;
      try {
        const value = JSON.parse(new TextDecoder('utf-8', {fatal:true}).decode(Buffer.concat(pieces)));
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error();
        ended = true; resolve(value);
      } catch { fail(e(400)); }
    });
  });
}
function json(res, code, data, headers = {}) {
  if (res.headersSent || res.destroyed) return;
  res.writeHead(code, { 'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store',
    'X-Content-Type-Options':'nosniff', ...headers });
  res.end(JSON.stringify(data));
}

export function createOAuthReadonlyServer({ auth, resource, proxyIp, buildToolServer, transportFor, exposeOAuthMetadata = true }) {
  const target = new URL(resource);
  if (target.protocol !== 'https:' || target.pathname !== MCP || target.search || target.hash ||
      target.username || target.password || target.href !== resource || isIP(proxyIp) !== 4) throw Error('Invalid MCP ingress configuration');
  if (typeof auth?.authorize !== 'function' || (exposeOAuthMetadata && typeof auth?.metadata !== 'function') ||
      typeof buildToolServer !== 'function' || typeof transportFor !== 'function') throw Error('Incomplete MCP configuration');
  let inFlight = 0;
  const server = createServer({ requestTimeout:12_000, headersTimeout:5000, maxHeaderSize:16_384 }, async (req,res) => {
    const send = (status, error, headers) => json(res,status,{ error },headers);
    const duplicate = ['host','origin','authorization','x-forwarded-proto','content-type','content-encoding','cookie'].some(k =>
      req.headersDistinct?.[k]?.length > 1);
    if (duplicate || getIP(req.socket.remoteAddress) !== proxyIp || req.headers.host !== target.host ||
        req.headers['x-forwarded-proto'] !== 'https' || req.headers.origin || req.headers.cookie) {
      req.resume();
      return send(403,'Ingress denied');
    }
    if (req.url !== MCP && (!exposeOAuthMetadata || req.url !== META)) {
      req.resume();
      return send(404,'Not found');
    }
    if (req.url === META) {
      req.resume();
      if (req.method !== 'GET') return send(405,'Method not supported',{ Allow:'GET' });
      return json(res,200,auth.metadata());
    }
    if (inFlight >= inFlightLimit) { req.resume(); return send(503,'Busy',{'Retry-After':'2'}); }
    inFlight++;
    let mcp;
    try {
      const decision = await auth.authorize(req.headers.authorization);
      if (res.destroyed) return;
      if (!decision?.ok) {
        req.resume();
        if (decision?.status === 503) return send(503,'Authorization unavailable',{'Retry-After':'5'});
        const status = decision?.status === 403 ? 403 : 401;
        const challenge = decision?.challenge ?? auth.challenge?.(status === 403 ? 'insufficient_scope' : undefined);
        return send(status,status === 403 ? 'Forbidden' : 'Unauthorized',challenge ? {'WWW-Authenticate':challenge} : {});
      }
      if (req.method !== 'POST') { req.resume(); return send(405,'Method not supported',{ Allow:'POST' }); }
      if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '') ||
          (req.headers['content-encoding'] && req.headers['content-encoding'] !== 'identity')) {
        req.resume(); return send(415,'JSON request required');
      }
      if (Number(req.headers['content-length']) > BODY_LIMIT) { req.resume(); return send(413,'Request too large'); }
      let msg;
      try { msg = await body(req); }
      catch (error) { return send(error.status || 400,'Invalid request'); }

      mcp = await buildToolServer({subject:decision.subject});
      const transport = await transportFor();
      res.setHeader('Cache-Control','no-store');
      res.setHeader('X-Content-Type-Options','nosniff');
      await mcp.connect(transport);
      await transport.handleRequest(req,res,msg);
    } catch {
      req.resume();
      if (!res.headersSent) send(500,'Request failed');
      else if (!res.writableEnded) res.end();
    } finally {
      if (mcp) { try { await mcp.close(); } catch {} }
      inFlight--;
    }
  });
  server.maxConnections = 24;
  server.keepAliveTimeout = 3000;
  server.setTimeout(30_000, socket => socket.destroy());
  return server;
}

async function main(env) {
  try {
    const port = Number(env.JR_MCP_OAUTH_PORT || 18877);
    if (!Number.isInteger(port) || port < 1024 || port > 65535 || !env.JOT_DATA || !isAbsolute(env.JOT_DATA)) throw Error();
    const { createOAuthResourceAuth } = await import('./oauth-resource-auth.mjs');
    const { registerReadonlySiteTools } = await import('./readonly-site-tools.mjs');
    const { assertReadonlyInstallation } = await import('./oauth-installation.mjs');
    await assertReadonlyInstallation(env);
    const { McpServer } = await import('@modelcontextprotocol/sdk/server/mcp.js');
    const { StreamableHTTPServerTransport } = await import('@modelcontextprotocol/sdk/server/streamableHttp.js');
    const server = createOAuthReadonlyServer({
      auth:createOAuthResourceAuth({env}), resource:env.JR_OAUTH_RESOURCE_URL, proxyIp:env.JR_OAUTH_PROXY_IP,
      buildToolServer:async authorization => {
        const mcp = new McpServer({name:'jr-agent-readonly',version:'1.0.0'});
        await registerReadonlySiteTools(mcp,{env,...authorization});
        return mcp;
      },
      transportFor:() => new StreamableHTTPServerTransport({ sessionIdGenerator:undefined, enableJsonResponse:true }),
    });
    server.on('error', () => { console.error('Read-only OAuth MCP listener unavailable'); process.exitCode = 1; });
    server.listen(port,'0.0.0.0',() => console.error('Read-only OAuth MCP ready on private ingress'));
    const stop = () => { server.close(); server.closeAllConnections(); };
    process.once('SIGTERM',stop);
    process.once('SIGINT',stop);
  } catch {
    console.error('Read-only OAuth MCP configuration or dependencies unavailable');
    process.exitCode = 1;
  }
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await main(process.env);
