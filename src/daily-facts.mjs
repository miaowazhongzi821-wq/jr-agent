// Pure (also imported by the workstation): no journal, credentials or network.
import { createHash } from 'node:crypto';

const date = /^\d{4}-\d\d-\d\d$/;
const instant = /^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/;
const hash = /^[a-f0-9]{64}$/;
export const validDomain = v => typeof v === 'string' && v.length <= 253 &&
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/.test(v);
export const validProject = v => typeof v === 'string' && /^[a-z][a-z0-9_-]{0,47}$/.test(v) &&
  !/^(?:[tl]-\d+|inf_|sk-|gh[pousr]_|github_pat_|xox[baprs]-)|\d{9,}/.test(v);
export const fingerprint = value => createHash('sha256').update(value).digest('hex');
export const scopeHash = (domains, projects) => fingerprint(JSON.stringify([[...new Set(domains)].sort(), [...new Set(projects)].sort()]));
export const validDay = d => typeof d === 'string' && date.test(d) && Number.isFinite(Date.parse(d)) && new Date(d).toISOString().startsWith(d);
const localDate = ms => new Date(ms + 8 * 3600000).toISOString().slice(0,10);
export const yesterday = (now = new Date()) => localDate(+now - 86400000);
export function eventDay(value) {
  if (validDay(value)) return value; // an explicit Beijing calendar day, not a synthetic timestamp
  if (typeof value !== 'string' || !instant.test(value) || !validDay(value.slice(0,10)) || !Number.isFinite(Date.parse(value))) return null;
  return localDate(Date.parse(value));
}
export function publicUrl(raw) {
  try {
    const u = new URL(raw);
    if (u.protocol === 'https:' && !u.port && !u.username && !u.password && validDomain(u.hostname)) {
      return { host:u.hostname.replace(/^www\./,''), path:u.pathname };
    }
  } catch { /* No guessing about unparseable links. */ }
  return null;
}
const fields = ['occurredAt','kind','site','subject','action','evidenceRef','dedupKey'];
const keyFor = ({kind,site,subject,action}) => fingerprint([kind,site,subject,kind==='video'?action.replace(/_processing$/,''):''].join(':'));
export function fact(occurredAt, kind, site, subject, action, evidenceRef) {
  const value={occurredAt,kind,site,subject,action,evidenceRef};
  return {...value,dedupKey:keyFor(value)};
}
export function batchHash({day,scope,coverage,facts,upload}) {
  const content=[day,scope,coverage,facts.map(v=>fields.map(k=>v[k]))];
  if(upload!==undefined) content.push(upload);
  return fingerprint(JSON.stringify(content));
}
const features = {templates:'新模板页',export:'图片导出',illustrations:'新插画',cards:'个人卡片',
  search:'搜索',filters:'筛选',sharing:'分享',editor:'编辑器',mobile:'移动端体验',accessibility:'无障碍支持'};
export const knownFeature = tag => typeof tag==='string' && Object.hasOwn(features,tag);
export function publishedAction(tags=[]) {
  const selected=[];
  for(const tag of new Set(tags)) {
    if(typeof tag!=='string' || !(Object.hasOwn(features,tag) || /^launch_[1-9]\d{0,4}$/.test(tag))) continue;
    if([...selected,tag].join('+').length<=24 && selected.length<3) selected.push(tag);
  }
  return selected.join('+') || 'published';
}
function describeRelease(v) {
  if(v.action==='published') return `${v.site} 发布了新版本`;
  const tags=v.action.split('+');
  const pages=tags.find(s=>s.startsWith('launch_'))?.slice(7);
  const labels=tags.filter(k=>k!=='export').map(k=>features[k]).filter(Boolean).join('和');
  const change=pages ? `首次上线 ${pages} 页`+(labels?'，包括'+labels:'') : labels?'上线了'+labels:'';
  const verified=tags.includes('export')?'已验证能生成图片':'';
  return `${v.site} ${[change,verified].filter(Boolean).join('，')}`;
}
export function validFact(v, day) {
  if (!v || Object.keys(v).length !== fields.length || !fields.every(k=>typeof v[k] === 'string') ||
    eventDay(v.occurredAt)!==day || !hash.test(v.evidenceRef) || v.dedupKey!==keyFor(v)) return false;
  if (v.kind==='git') return validProject(v.site) && ['committed','peer_review','task_lock','digest'].includes(v.action) && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(v.subject);
  if (!validDomain(v.site)) return false;
  switch (v.kind) {
    case 'release': return /^v[1-9]\d{0,8}$/.test(v.subject) && v.action===publishedAction(v.action.split('+'));
    case 'submitted': return hash.test(v.subject) && ['receipt','queued'].includes(v.action);
    case 'live': return hash.test(v.subject) && ['immediate','verified'].includes(v.action);
    case 'video': return hash.test(v.subject) && /^(?:youtube|pinterest)(?:_processing)?$/.test(v.action);
    default: return false;
  }
}

// A receipt has a platform publication marker, then a status, then optional
// metadata. Future predictions and the draft-deduplication note are not states.
function videoState(platform,text) {
  const marker=platform==='youtube' ? /\bYouTube\s*(?:帖子)?已公开(?=$|[\s，,；;。])/i :
    /\bPinterest(?:[\w -]{1,64}板)?\s*(?:帖子)?已公开(?=$|[\s，,；;。])/i;
  const hit=marker.exec(text);
  if(!hit || /(?:草稿|预演|示例|演练|测试|未确认|计划|模拟|预期|假设)\s*[:：]?\s*$/u.test(text.slice(0,hit.index))) return null;
  const tail=text.slice(hit.index+hit[0].length).trim();
  const status=tail.split(/\s+(?=评论|去重|简介)/,1)[0].split(/[\s，,；;。]+/).filter(Boolean);
  if(status.some(s=>/^(?:视频|Shorts)?(?:仍在|正在)?(?:转码|上传|编码)?处理中$/i.test(s))) return 'processing';
  return status.length===1 && /^(?:Shorts|视频)(?:已)?可播放$/i.test(status[0]) ? 'playable' : null;
}

// Inf receipts: match positive, typed evidence; never use a note or an old
// digest as source prose. Proposals and mere rechecks are not outcomes.
export function opsFacts({day, entries=[], sites=[]}) {
  const allowed = new Map(sites.map(s=>[s.engineId+'/'+s.siteId,s.domain]));
  const facts=[];
  let partial = !sites.length;
  for(const e of entries) {
    if (e?.result!=='done') continue;
    const site=allowed.get(e.engineId+'/'+e.siteId);
    if (!validDomain(site) || !eventDay(e.createdAt)) { partial=true; continue; }
    if (typeof e.summary!=='string' || typeof e.key!=='string' || !Array.isArray(e.urls)) {partial=true; continue;}
    const text=e.summary;
    // Historic receipts sometimes record their event time in the first field.
    const at = /^(\d{4}-\d\d-\d\d)[ T](\d\d:\d\d)(?::(\d\d)(?:\.\d+)?)?\s*(UTC|GMT|CST|Z|[+-]\d\d:\d\d)?/i.exec(text);
    const recorded=e.kind==='release' ? e.createdAt : e.occurredAt ?? e.createdAt;
    const zone=at?.[4]?.toUpperCase();
    const suffix=!zone || zone==='CST'?'+08:00':zone==='UTC' || zone==='GMT'?'Z':zone;
    // An ops release is an attestation, not a new release. Only the verified
    // upstream version timestamp counts; neither prose nor insertion time does.
    const occurredAt = e.kind==='release' ? e.releaseCreatedAt : at ? `${at[1]}T${at[2]}:${at[3]||'00'}${suffix}` : recorded;
    if(e.kind==='release' && (typeof occurredAt!=='string' || !instant.test(occurredAt) || Date.parse(occurredAt)>Date.parse(recorded))) { partial=true;continue; }
    if(!eventDay(recorded) || !eventDay(occurredAt) || Date.parse(occurredAt)>Date.parse(recorded)+60000) {partial=true;continue;}
    if(eventDay(occurredAt)!==day) continue;
    const urls=e.urls.map(publicUrl).filter(Boolean);
    const ref=fingerprint(JSON.stringify([e.kind,e.key,urls]));
    if(e.kind==='release' && e.key===`release-v${e.releaseVersion}` && Number.isSafeInteger(e.releaseVersion) && e.releaseVersion>0 && urls.some(u=>u.host===site)) {
      facts.push(fact(occurredAt,'release',site,`v${e.releaseVersion}`,'published',ref));
    } else if(e.kind==='backlink' && /^backlink-/.test(e.key) && !/recheck|existing|review/i.test(e.key) && !/复检|已有|复查|日报/.test(e.title)) {
      const submit=urls.find(u=>u.host!==site && /^\/(?:submit|add)(?:\/|$)/.test(u.path));
      if(submit && urls.some(u=>u.host===site) && /提交.{0,30}队列/.test(text) && /(?:^|[，,；;。\s])确认\s*(?:THANKS )?YOUR (?:GAME|SITE|TOOL) IS IN THE QUEUE\b/i.test(text) && !/未提交|未收到|未确认|不确定|不成功|失败|待提交|模拟|无回执/.test(text)) {
        facts.push(fact(occurredAt,'submitted',site,fingerprint(submit.host),'queued',ref));
      } else if (/提交/.test(e.title)) partial=true;
    } else if(e.kind==='data' && /^vid-pub-(youtube|pinterest)-/.test(e.key)) {
      const platform=e.key.split('-')[2];
      const receipt=text.slice(at?.[0].length || 0).trim();
      const queue=/^视频发布\s*queue(\d{1,12})(?=\s|[，,；;])/i.exec(receipt)?.[1];
      const link=urls.find(u=>platform==='youtube' ? u.host==='youtube.com' && /^\/shorts\/[a-zA-Z0-9_-]{11}\/?$/.test(u.path) :
        u.host==='pinterest.com' && /^\/pin\/\d{6,25}\/?$/.test(u.path));
      const state=videoState(platform,text);
      if(!link || !queue || !state || /未公开|无法播放|不可播放|未(?:成功)?发布|发布失败|模拟发布|演练|草稿示例|尚未确认|未能确认/.test(text)) {partial=true; continue;}
      facts.push(fact(occurredAt,'video',site,fingerprint('queue'+queue),platform+(state==='processing'?'_processing':''),fingerprint(link.host+link.path.replace(/\/$/,''))));
    } else if(e.kind==='release' || /^vid-pub-/.test(e.key)) partial=true;
  }
  return {facts,coverage:partial || !facts.length?'partial':'complete'};
}

function unique(facts) {
  const proof=new Set(), keys=new Set(), result=[];
  // A later playable receipt supersedes the processing receipt for this slot.
  const fallback=v=>Number(v.action==='published' || v.action.endsWith('_processing'));
  for(const v of [...facts].sort((a,b)=>fallback(a)-fallback(b))) {
    if(proof.has(v.evidenceRef) || keys.has(v.dedupKey)) continue;
    proof.add(v.evidenceRef); keys.add(v.dedupKey); result.push(v);
  }
  return result;
}
export function digestCounts(facts) {
  const rows=unique(facts);
  const count=kind=>rows.filter(v=>v.kind===kind).length;
  const video=rows.filter(v=>v.kind==='video'), publicVideos=video.filter(v=>!v.action.endsWith('_processing'));
  return {submitted:count('submitted'),live:count('live'),releases:count('release'),commits:count('git'),
    videos:new Set(publicVideos.map(v=>v.site+':'+v.subject)).size,platforms:new Set(publicVideos.map(v=>v.action)).size,
    processing:video.length-publicVideos.length};
}
export function buildDigest({day,facts=[],coverage}) {
  if(!validDay(day)) throw Error('Invalid digest day.');
  const verified = facts.filter(v=>validFact(v,day));
  const rows=unique(verified), counts=digestCounts(rows);
  const complete=coverage==='complete' && facts.length===verified.length;
  const released=rows.filter(v=>v.kind==='release').sort((a,b)=>a.site.localeCompare(b.site));
  const stages=rows.filter(v=>v.kind==='video').map(v=>v.action);
  const names=processing=>[['youtube','YouTube'],['pinterest','Pinterest']].filter(([k])=>stages.includes(k+(processing?'_processing':''))).map(([,name])=>name).join('、');
  const lines=[];
  if(released.length) lines.push(released.slice(0,4).map(describeRelease).join('；')+(released.length>4?`；另有 ${released.length-4} 次发布`:''));
  const topics={peer_review:'同伴互审',task_lock:'任务误锁修复',digest:'日报功能'};
  const byProject=Map.groupBy(rows.filter(v=>v.kind==='git'),v=>v.site);
  if(byProject.size) lines.push([...byProject].slice(0,4).map(([project,commits])=>{
    const changes=[...new Set(commits.map(v=>topics[v.action]).filter(Boolean))];
    return `${project} 有 ${commits.length} 次代码提交`+(changes.length?'，涉及'+changes.join('、'):'');
  }).join('；')+(byProject.size>4?`；另有 ${byProject.size-4} 个项目有代码提交`:''));
  const links=[];
  if(counts.submitted) links.push(`外链提交 ${counts.submitted} 条`);
  if(counts.live) {
    const instant=rows.filter(v=>v.kind==='live' && v.action==='immediate').length;
    const breakdown=instant && instant<counts.live ? `（${counts.live-instant} 条在检查时确认上线，${instant} 条提交后立即上线）` : '';
    links.push(`新增公开直链 ${counts.live} 条${breakdown}`);
  }
  const videos=[];
  if(counts.videos>1 && counts.platforms>1) {
    const perPlatform=[['youtube','YouTube'],['pinterest','Pinterest']].map(([k,name])=>`${name} ${stages.filter(s=>s===k).length} 条`);
    videos.push(`共 ${counts.videos} 条视频公开可播放（按作品去重；${perPlatform.join('，')}）`);
  } else if(counts.videos) videos.push(`${counts.videos} 条视频已在 ${names(false)} 公开并可播放`);
  if(counts.processing) videos.push(`${names(true)} 的帖子已公开，视频仍在处理中`);
  if(links.length) lines.push(links.join('，'));
  if(videos.length) lines.push(videos.join('；'));
  if(!lines.length) lines.push('没有可核实的新成果');
  lines[0]='昨天，'+lines[0];
  if(!complete) lines.push('部分来源记录不完整，未核实的事项不计入结果');
  if(lines.length===1) lines.push('未将草稿和待审核事项算作上线');
  if(lines.length===2) lines.unshift(`统计日期为北京时间 ${day}`);
  return {day,text:lines.join('。')+'。',coverage:complete?'complete':'partial',refs:rows.map(v=>v.evidenceRef)};
}
