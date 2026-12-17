import { effectiveWorkspaceEnv } from './workspace-settings.mjs';
import { readGsc } from './gsc-read.mjs';
import { readBing } from './bing-read.mjs';
import { readGfs } from './gfs-read.mjs';

const DAY = 86_400_000;
const key = v => String(v ?? '').normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
const date = v => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v ?? '')) return NaN;
  const parsed = Date.parse(v + 'T00:00:00Z');
  return Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0,10) === v ? parsed : NaN;
};
const knownStates = new Set(['ready','empty','not_configured','error']);
const reasons = new Set(['not_configured','not_authorized','rate_limited','upstream_unavailable','invalid_response','no_data','partial_data','domain_warning','pvuv_date_limit','site_not_registered']);
const reasonMap = {
  separate_gfs_mcp_read_access_required:'not_configured',requires_configured_gfs_pvuv_read_access:'not_configured',
  pvuv_domain_not_registered:'domain_warning',invalid_pvuv_date_range:'pvuv_date_limit',
  invalid_gfs_mcp_configuration:'not_configured',gfs_mcp_connection_failed:'upstream_unavailable',
  bing_credentials_unavailable:'not_configured',bing_site_unverified_or_missing:'not_authorized',
  site_not_registered_or_paused:'site_not_registered',bing_read_failed:'upstream_unavailable',
  invalid_upstream_payload:'invalid_response',invalid_clean_funnel_payload:'invalid_response',
};
const reportState = (status,reason) => {
  const safe=Object.hasOwn(reasonMap,reason)?reasonMap[reason]:reason;
  return {status,...(reasons.has(safe)?{reason:safe}:{})};
};
const errorState = e => {
  if(e?.kind==='config'||e?.code==='not_configured') return reportState('not_configured','not_configured');
  const n=Number(e?.status);
  const reason=e?.kind==='quota'||n===429?'rate_limited':
    ['auth','property_access','api_disabled'].includes(e?.kind)||[401,403].includes(n)?'not_authorized':
    e?.kind==='response'?'invalid_response':'upstream_unavailable';
  return reportState('error',reason);
};
const settled = (r,{analytics=false}={}) => {
  if (!r || typeof r !== 'object') return reportState('error','invalid_response');
  if (knownStates.has(r.status) && !['ready','empty'].includes(r.status)) return reportState(r.status,r.reason??r.code);
  if (!analytics) {
    return ['ready','empty'].includes(r.status) && (r.status === 'empty' || (r.data && typeof r.data === 'object'))
      ? { ...reportState(r.status,r.reason), ...(r.data ? {data:r.data}: {}) } : reportState('error','invalid_response');
  }
  if (r.status === 'unavailable') {
    return reportState(r.reason === 'bing_credentials_unavailable' || r.reason === 'site_not_registered_or_paused' ?
      'not_configured' : 'error', r.reason);
  }
  if (r.status === 'no_data') return reportState('empty','no_data');
  const data = { ...(r.data ?? r), ...(r.status === 'partial' ? {partial:true}: {}) };
  if (r.status === 'empty' && !Array.isArray(data.queries)) return reportState('empty','no_data');
  if (!Array.isArray(data.queries)) return reportState('error','invalid_response');
  return {status:r.status === 'empty' || (!data.queries.length && !data.total) ? 'empty' : 'ready',data};
};

export const IRMAA = Object.freeze({
  site:'irmaacalc.xyz',
  get property() { return effectiveWorkspaceEnv().DOT_GSC_PROPERTY==='https://irmaacalc.xyz/'?'https://irmaacalc.xyz/':'sc-domain:irmaacalc.xyz'; },
  keywordRules:[
    {page:'https://irmaacalc.xyz/',core:['2027 irmaa brackets','irmaa brackets 2027'],longtail:['2027 medicare irmaa brackets','2027 irmaa income limits']},
    {page:'https://irmaacalc.xyz/irmaa-calculator',core:['irmaa calculator','2027 irmaa calculator'],longtail:['medicare surcharge calculator 2027','part b and d irmaa calculator']},
    {page:'https://irmaacalc.xyz/2026-vs-2027-irmaa-brackets',core:['2026 vs 2027 irmaa brackets'],longtail:['medicare irmaa 2026 vs 2027']},
    {page:'https://irmaacalc.xyz/roth-conversion-irmaa-cliff-calculator',core:['roth conversion irmaa calculator'],longtail:['how much can i convert to roth without triggering irmaa','roth conversion medicare surcharge','2026 roth conversion 2028 irmaa']},
    {page:'https://irmaacalc.xyz/form-ssa-44-appeal-checker',core:['irmaa appeal','ssa-44 irmaa'],longtail:['irmaa appeal retirement evidence','ssa-44 work stoppage evidence']},
  ],
});

function metrics(r) {
  return r && typeof r.query === 'string' && typeof r.page === 'string' &&
    Number.isFinite(r.position) && r.position > 0 && Number.isSafeInteger(r.impressions) && r.impressions > 0 &&
    Number.isSafeInteger(r.clicks) && r.clicks >= 0 && r.clicks <= r.impressions;
}
export function analyzeGoogle(rows, rules) {
  const mappings = new Map(), denied = new Set();
  for (const rule of rules) for (const group of ['core','longtail']) for (const term of rule[group] ?? []) {
    const query = key(term), next = {page:rule.page,group};
    if (!query) continue;
    const prior = mappings.get(query);
    if (prior && (prior.page!==next.page || prior.group!==next.group)) denied.add(query);
    mappings.set(query,next);
  }
  const accepted = new Map(), conflicts = new Set();
  const mismatch = new Map();
  for (const r of rows) {
    if (!metrics(r)) continue;
    const query = key(r.query), rule = mappings.get(query);
    if (!rule || denied.has(query)) continue;
    const pair = JSON.stringify([r.page,query]);
    if (r.page !== rule.page) {
      if (!mismatch.has(pair)) mismatch.set(pair,{query,page:r.page,targetPage:rule.page,impressions:r.impressions});
      continue;
    }
    const value = {query,page:r.page,group:rule.group,clicks:r.clicks,impressions:r.impressions,position:r.position};
    const existing = accepted.get(pair);
    if (existing && (existing.clicks!==value.clicks || existing.impressions!==value.impressions || existing.position!==value.position)) conflicts.add(pair);
    else accepted.set(pair,value);
  }
  const values = [...accepted.entries()].filter(([id])=>!conflicts.has(id)).map(([,r])=>r);
  const groups = Object.fromEntries(['core','longtail'].map(group=>{
    const sample = values.filter(r=>r.group===group), top40=sample.filter(r=>r.position<=40).length;
    return [group,{top40,visible:sample.length,ratio:sample.length?top40/sample.length:null,
      clicks:sample.reduce((n,r)=>n+r.clicks,0),impressions:sample.reduce((n,r)=>n+r.impressions,0)}];
  }));
  const opportunities = values.filter(r=>r.position>=11 && r.position<=30).sort((a,b)=>b.impressions-a.impressions||a.position-b.position||a.query.localeCompare(b.query)).slice(0,30);
  return {groups,opportunities, mismatches:[...mismatch.values()].sort((a,b)=>b.impressions-a.impressions).slice(0,20),
    conflictingPairs:conflicts.size, conflictingRules:denied.size, basis:'exact page + visible relevant query with impressions; Google average position; 11–30 candidates require editorial review'};
}

function publicSearch(r) {
  if (!r.data) return r;
  const {queries,...data} = r.data;
  // Provider adapters are allowlisted here so credential/config changes cannot leak headers, files or raw error bodies into reports.
  const total = data.total ? Object.fromEntries(Object.entries(data.total).filter(([k,v])=>
    ['clicks','impressions','ctr','position'].includes(k) && (v===null||Number.isFinite(v)))) : null;
  const safe = Object.fromEntries(Object.entries(data).filter(([k,v])=>
    ['timezone','timeZone','type','coverage','truncated','queriesTruncated','queryRowsScanned','dailyRows','latest','trafficScope','queryGranularity','partial','dataState','freshness','queryCount','rowLimit','startDate','endDate','maxPages','dataMode','source','scope','queryCoverage','coverageNote','keywordGranularity','keywordStartDate','keywordEndDate'].includes(k) &&
    (typeof v==='boolean'||Number.isFinite(v)||(typeof v==='string' && v.length<340))));
  for(const k of ['measured','keywordWindow']){
    const w=data[k];
    if(w&&Number.isFinite(date(w.startDate))&&Number.isFinite(date(w.endDate)))
      safe[k]={startDate:w.startDate,endDate:w.endDate};
  }
  const topQueries=queries.filter(x=>x && typeof x.query==='string' && x.query.length<=300 &&
    Number.isSafeInteger(x.impressions) && Number.isSafeInteger(x.clicks)).slice(0,8).map(x=>({
    query:x.query,impressions:x.impressions,clicks:x.clicks,position:Number.isFinite(x.position)?x.position:null,
  }));
  return {...r,data:{...safe,total,visibleRowCount:queries.length,topQueries}};
}

export async function buildSnapshot(cfg,deps={}) {
  const a=date(cfg.startDate), b=date(cfg.endDate);
  if (!Number.isFinite(a) || !Number.isFinite(b) || b<a || b-a>=90*DAY) throw Object.assign(new Error('填写真实日期，范围为 1 至 90 天。'),{status:400});
  if (!/^[a-z0-9.-]+$/.test(cfg.site??'') || !Array.isArray(cfg.keywordRules)) throw new Error('Invalid site config.');
  const options={site:cfg.site,property:cfg.property,startDate:cfg.startDate,endDate:cfg.endDate};
  const use=(fn)=>Promise.resolve().then(()=>fn(options));
  const [g,bn,f]=await Promise.allSettled([use(deps.gsc??readGsc),use(deps.bing??readBing),use(deps.gfs??readGfs)]);
  const google=g.status==='fulfilled'?settled(g.value,{analytics:true}):errorState(g.reason);
  const bing=bn.status==='fulfilled'?settled(bn.value,{analytics:true}):errorState(bn.reason);
  const gfs=f.status==='fulfilled'?settled(f.value?.gfs):errorState(f.reason);
  const pvuv=f.status==='fulfilled'?settled(f.value?.pvuv):errorState(f.reason);
  const analysis=google.status==='ready'?analyzeGoogle(google.data.queries,cfg.keywordRules):null;
  return {site:cfg.site,window:{startDate:cfg.startDate,endDate:cfg.endDate},sources:{google:publicSearch(google),bing:publicSearch(bing),gfs,pvuv},analysis};
}
