import { z } from 'zod';
import { readFixedGfsSite } from './gfs-portfolio.mjs';
import { readOpsDashboard } from './ops-ledger.mjs';

const identity = {engineId:z.string().regex(/^eng_[A-Za-z0-9_-]{1,100}$/), siteId:z.string().regex(/^s_[A-Za-z0-9_-]{1,100}$/)};
const domain = z.string().max(253)
  .regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/)
  .refine(value => !/\.(?:localhost|local|lan|internal|onion|invalid|test|example)$/.test(value));
const scopeSchema = z.object({...identity, domain}).strict();
export const configuredSite = env => scopeSchema.safeParse({
  engineId:env.JR_RO_MCP_ENGINE_ID,siteId:env.JR_RO_MCP_SITE_ID,domain:env.JR_RO_MCP_SITE_DOMAIN,
});
const period = z.enum(['7d', '30d']);
const kinds = new Set(['data','rank','keyword','competitor','backlink','release']);
const states = new Set(['proposed','done','blocked']);
const safeDate = value => typeof value === 'string' &&
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) && Number.isFinite(Date.parse(value)) ? value : null;
const metric = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const response = result => ({content:[{type:'text',text:JSON.stringify(result)}],structuredContent:result});
const annotations = {readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:true};
const oauthMeta = {securitySchemes:[{type:'oauth2',scopes:['jr_agent:read']}]};
// env is server-owned configuration, never sourced from tool arguments.
export function registerReadonlySiteTools(server, { env = process.env, deps = {}, authMode = 'oauth' } = {}) {
  if (!['oauth','static-bearer'].includes(authMode)) throw new Error('Invalid authorization mode');
  const toolMetadata = authMode === 'oauth' ? {_meta:oauthMeta} : {};
  const withScope = fn => async args => {
    try {
      const parsed = configuredSite(env);
      if (!parsed.success) return response({status:'not_configured'});
      const gfsEnv = {DOT_GFS_PORTFOLIO_MCP_URL:env.DOT_GFS_PORTFOLIO_MCP_URL,
        DOT_GFS_PORTFOLIO_TOKEN_FILE:env.DOT_GFS_PORTFOLIO_TOKEN_FILE};
      return response(await fn(args, parsed.data, gfsEnv));
    } catch { return response({status:'unavailable'}); }
  };
  const detail = (kind,args,scope,gfsEnv) => readFixedGfsSite({id:scope.siteId,engineId:scope.engineId,
    domain:scope.domain,kind,period:args.period ?? '7d',env:gfsEnv},deps);
  const unavailable = r => ({status:r.status==='not_configured' ? 'not_configured' : 'unavailable'});
  server.registerTool('get_site_release', {
    title:'Read current published release',
    description:'Read confirmed live version, if available, and up to five published versions. Drafts and release notes are excluded.',
    inputSchema:z.object({}).strict(), annotations, ...toolMetadata,
  }, withScope(async (args, scope, gfsEnv) => {
    const d = await detail('release',args,scope,gfsEnv);
    if (!['ready','partial'].includes(d.status)) return unavailable(d);
    return {status:d.status,liveVersion:d.liveVersion,createdAt:safeDate(d.releaseCreatedAt),published:d.published};
  }));
  server.registerTool('get_site_pvuv', {
    title:'Read aggregate site visits',
    description:'Read site-wide PVUV aggregate counts for 7 or 30 days. These are not official search clicks or customer-level records.',
    inputSchema:z.object({period:period.optional()}).strict(), annotations, ...toolMetadata,
  }, withScope(async (args, scope, gfsEnv) => {
    const d = await detail('pvuv',args,scope,gfsEnv);
    if (d.status !== 'ready') return unavailable(d);
    const {pv, uv, uvClean, sessions, historyQualityNotice} = d;
    return {status:'ready',period:args.period ?? '7d',pv:metric(pv),uv:metric(uv),
      uvClean:metric(uvClean),sessions:metric(sessions),historyQualityNotice:historyQualityNotice === true};
  }));
  server.registerTool('list_site_operations', {
    title:'List recent site operations',
    description:'Read up to five operation kinds, statuses and dates for one authorized site. No notes or item contents are returned.',
    inputSchema:z.object({limit:z.number().int().min(1).max(5).optional()}).strict(), annotations, ...toolMetadata,
  }, withScope(async (args, scope) => {
    const ledgerEnv = {JOT_DATA:env.JOT_DATA, DOT_OPS_SITES_JSON:JSON.stringify([{...scope,label:'Readonly site'}])};
    const r = readOpsDashboard({engineId:scope.engineId,siteId:scope.siteId,env:ledgerEnv,limit:args.limit ?? 5,requireExisting:true});
    if (r.status !== 'ready') return {status:r.status === 'not_configured' ? 'not_configured' : 'unavailable'};
    return {status:'ready',entries:r.entries.filter(e=>kinds.has(e.kind) && states.has(e.result))
      .map(e=>({kind:e.kind,status:e.result,createdAt:safeDate(e.createdAt)}))};
  }));
}
