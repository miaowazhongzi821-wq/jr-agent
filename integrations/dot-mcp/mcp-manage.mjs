// MCP 管理：把已连接的 MCP（GFS 主引擎/额外引擎、inf 自身 MCP、通用集成）列成一张清单，
// 并提供连接测试（initialize + tools/list）。令牌只在服务端内存里用，任何输出都不带明文，
// 地址只回主机名。存储在 workspace-settings 的 0600 sqlite 里（见 workspace-settings.mjs）。
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { effectiveWorkspaceEnv } from './workspace-settings.mjs';
import { gfsInstances, publicGfsFetch } from './gfs-portfolio.mjs';

const hostOf = url => { try { return new URL(url).host; } catch { return ''; } };
const parseList = raw => { try { const v = JSON.parse(raw || '[]'); return Array.isArray(v) ? v : []; } catch { return []; } };

/** 全部连接（不带令牌/完整地址）：key 供测试接口定位，kind 区分来源。 */
export function listMcpConnections(env = effectiveWorkspaceEnv()) {
  const out = [];
  for (const inst of gfsInstances(env)) {
    out.push({ key: 'gfs:' + inst.id, label: 'GFS · ' + inst.label, kind: 'gfs',
      host: hostOf(inst.url), tokenConfigured: !!(inst.token || inst.tokenFile) });
  }
  out.push({ key: 'self', label: 'inf 自身 MCP（外部 agent 接入）', kind: 'self', host: '',
    tokenConfigured: typeof env.DOT_MCP_TOKEN === 'string' && env.DOT_MCP_TOKEN.length >= 32 });
  for (const x of parseList(env.DOT_MCP_INTEGRATIONS_JSON)) {
    if (!x || typeof x.id !== 'string') continue;
    out.push({ key: 'integration:' + x.id, label: String(x.label || x.id), kind: 'integration',
      type: ['mcp', 'gfs', 'other'].includes(x.type) ? x.type : 'mcp',
      host: hostOf(x.url), tokenConfigured: typeof x.token === 'string' && x.token.length >= 12 });
  }
  return out;
}

function resolveTarget(key, env) {
  if (key === 'self') return { self: true };
  if (typeof key !== 'string') return null;
  if (key.startsWith('gfs:')) {
    const inst = gfsInstances(env).find(x => x.id === key.slice(4));
    return inst ? { url: inst.url, token: inst.token, tokenFile: inst.tokenFile } : null;
  }
  if (key.startsWith('integration:')) {
    const x = parseList(env.DOT_MCP_INTEGRATIONS_JSON).find(y => y && y.id === key.slice(12));
    return x ? { url: x.url, token: x.token } : null;
  }
  return null;
}

/** 连接测试：只做 initialize + tools/list，不调用任何工具。deps.fetch 可注入（测试用）。 */
export async function testMcpConnection(key, { env = effectiveWorkspaceEnv() } = {}, deps = {}) {
  const target = resolveTarget(key, env);
  if (!target) return { status: 'error', reason: 'unknown_connection' };
  if (target.self) {
    const on = typeof env.DOT_MCP_TOKEN === 'string' && env.DOT_MCP_TOKEN.length >= 32;
    return on ? { status: 'ok', note: '令牌已配置，外部客户端可用它接入' }
      : { status: 'not_configured', reason: 'mcp_token_missing' };
  }
  let token = target.token;
  if (!token && target.tokenFile) {
    try {
      const { open } = await import('node:fs/promises');
      const { constants } = await import('node:fs');
      const file = await open(target.tokenFile, constants.O_RDONLY | constants.O_NONBLOCK);
      try {
        const stat = await file.stat();
        if (!stat.isFile() || stat.size > 8192) return { status: 'error', reason: 'invalid_configuration' };
        token = (await file.readFile('utf8')).trim();
      } finally { await file.close(); }
    } catch { return { status: 'error', reason: 'invalid_configuration' }; }
  }
  let url;
  try { url = new URL(target.url); } catch { return { status: 'error', reason: 'invalid_configuration' }; }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash ||
      typeof token !== 'string' || !/^[A-Za-z0-9_.~+/=-]{12,2048}$/.test(token)) {
    return { status: 'not_configured', reason: 'endpoint_or_token_missing' };
  }
  const started = Date.now();
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), deps.timeoutMs ?? 10000);
  let denied = false;
  const client = new Client({ name: 'inf-agent-mcp-manage', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(url, {
    requestInit: { headers: { Authorization: 'Bearer ' + token }, redirect: 'error' },
    fetch: async (input, init = {}) => {
      const dest = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
      if (dest.href !== url.href) throw Error();
      const signal = init.signal ? AbortSignal.any([abort.signal, init.signal]) : abort.signal;
      const result = await (deps.fetch ?? publicGfsFetch)(dest, { ...init, redirect: 'error', signal });
      if (result.status === 401 || result.status === 403) denied = true;
      if (result.redirected || (result.status >= 300 && result.status < 400)) throw Error();
      return result;
    },
  });
  try {
    await client.connect(transport, { signal: abort.signal, timeout: deps.timeoutMs ?? 10000 });
    const listed = await client.listTools(undefined, { signal: abort.signal, timeout: deps.timeoutMs ?? 10000 });
    return { status: 'ok', tools: Array.isArray(listed?.tools) ? listed.tools.length : 0,
      latencyMs: Date.now() - started };
  } catch {
    return { status: 'error', reason: denied ? 'authorization_failed' : 'connection_failed',
      latencyMs: Date.now() - started };
  } finally {
    clearTimeout(timer);
    abort.abort();
    await client.close().catch(() => {});
  }
}
