// The owner can inspect the registry or add a stop. Claiming and confirming
// a submission always require a separately authenticated agent connection.
import { opsSites } from '../integrations/dot-mcp/ops-ledger.mjs';
import { listBacklinkRegistry, changeBacklinkRegistry } from '../integrations/dot-mcp/backlink-registry.mjs';

const invalid = () => { throw Object.assign(new Error('请检查站点、目录和查询参数'), {status:400}); };
const maxText = {engineId:104, siteId:102, source:500, q:120, status:24, note:500};
export function registryWeb(action, input, owner, env) {
  if (owner !== true) throw Object.assign(new Error('请先登录站长管理页'), {status:403});
  if (!['list','hold'].includes(action) || !input || Array.isArray(input) || typeof input !== 'object') invalid();
  // A corrupt index in one site must not prevent choosing a different site.
  if (action === 'list' && input.scope === 'sites' && Object.keys(input).length === 1) {
    const sites = opsSites(env);
    return {status:sites.length ? 'ready' : 'not_configured',sites};
  }
  const keys = action === 'list' ? ['engineId','siteId','source','q','status','limit','offset'] : ['engineId','siteId','source','note'];
  const args = {};
  for (const [key, value] of Object.entries(input)) {
    if (!keys.includes(key) || typeof value !== 'string') invalid();
    if (key === 'limit' || key === 'offset') {
      if (!/^\d{1,9}$/.test(value)) invalid();
      args[key] = Number(value);
      if (key === 'limit' && (args.limit < 1 || args.limit > 100)) invalid();
    } else {
      if (value.length > maxText[key] || !value.trim()) invalid();
      args[key] = value.trim();
    }
  }
  if (Boolean(args.siteId) !== Boolean(args.engineId)) invalid();
  if (action === 'list') return listBacklinkRegistry(args, {env});
  if (!args.siteId || !args.source || !args.note) invalid();
  return changeBacklinkRegistry({...args,action:'hold'}, {env,actor:{agentKey:'owner',agentLabel:'站长'}});
}
