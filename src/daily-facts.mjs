// Pure (also imported by the workstation): no journal, credentials or network.
import { createHash } from 'node:crypto';

const date = /^\d{4}-\d\d-\d\d$/;
const instant = /^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/;
const hash = /^[a-f0-9]{64}$/;
export const validDomain = v => typeof v === 'string' && v.length <= 253 &&
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/.test(v);
export const validProject = v => typeof v === 'string' && /^[a-z][a-z0-9_-]{0,47}$/.test(v);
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
export function batchHash({day,scope,coverage,facts}) {
  return fingerprint(JSON.stringify([day,scope,coverage,facts.map(v=>fields.map(k=>v[k]))]));
}
export function validFact(v, day) {
  if (!v || Object.keys(v).length !== fields.length || !fields.every(k=>typeof v[k] === 'string') ||
    eventDay(v.occurredAt)!==day || !hash.test(v.evidenceRef) || v.dedupKey!==keyFor(v)) return false;
  if (v.kind==='git') return validProject(v.site) && ['committed','peer_review','task_lock','digest'].includes(v.action) && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(v.subject);
  if (!validDomain(v.site)) return false;
  switch (v.kind) {
    case 'release': return /^v[1-9]\d{0,8}$/.test(v.subject) && v.action==='published';
    case 'submitted': return hash.test(v.subject) && ['receipt','queued'].includes(v.action);
    case 'live': return hash.test(v.subject) && ['immediate','verified'].includes(v.action);
    case 'video': return hash.test(v.subject) && /^(?:youtube|pinterest)(?:_processing)?$/.test(v.action);
    default: return false;
  }
}

// Inf receipts: match positive, typed evidence; never use a note or an old
// digest as source prose. Proposals and mere rechecks are not outcomes.
export function opsFacts({day, entries=[], sites=[]}) {
  const allowed = new Map(sites.map(s=>[s.engineId+'/'+s.siteId,s.domain]));
  const facts=[];
  let partial = !sites.length, hasDay = false;
  for(const e of entries) {
    if (e?.result!=='done') continue;
    const site=allowed.get(e.engineId+'/'+e.siteId);
    if (!validDomain(site) || !eventDay(e.createdAt)) { partial=true; continue; }
    if (typeof e.summary!=='string' || typeof e.key!=='string' || !Array.isArray(e.urls)) {partial=true; continue;}
    const text=e.summary;
    // Historic receipts sometimes record their event time in the first field.
    const at = /^(\d{4}-\d\d-\d\d) (\d\d:\d\d)(?::(\d\d))?/.exec(text);
    const occurredAt = at ? `${at[1]}T${at[2]}:${at[3]||'00'}+08:00` : e.createdAt;
    if(eventDay(occurredAt)!==day || Date.parse(occurredAt)>Date.parse(e.createdAt)+60000) continue;
    hasDay=true;
    const urls=e.urls.map(publicUrl).filter(Boolean);
    const ref=fingerprint(JSON.stringify([e.kind,e.key,urls]));
    if(e.kind==='release' && e.key===`release-v${e.releaseVersion}` && Number.isSafeInteger(e.releaseVersion) && e.releaseVersion>0 && urls.some(u=>u.host===site)) {
      facts.push(fact(occurredAt,'release',site,`v${e.releaseVersion}`,'published',ref));
    } else if(e.kind==='backlink' && /^backlink-/.test(e.key) && !/recheck|existing|review/i.test(e.key) && !/复检|已有|复查|日报/.test(e.title)) {
      const submit=urls.find(u=>u.host!==site && /^\/(?:submit|add)(?:\/|$)/.test(u.path));
      if(submit && urls.some(u=>u.host===site) && /提交.{0,30}队列/.test(text) && /确认\s*(?:THANKS )?YOUR (?:GAME|SITE|TOOL) IS IN THE QUEUE/i.test(text) && !/未提交|未收到|失败|待提交|模拟|无回执/.test(text)) {
        facts.push(fact(occurredAt,'submitted',site,fingerprint(submit.host),'queued',ref));
      } else if (/提交/.test(e.title)) partial=true;
    } else if(e.kind==='data' && /^vid-pub-(youtube|pinterest)-/.test(e.key)) {
      const platform=e.key.split('-')[2];
      const queue=/\bqueue(\d{1,12})(?!\d)/i.exec(text)?.[1] ?? /视频发布\s*queue(\d{1,12})(?!\d)/i.exec(text)?.[1];
      const link=urls.find(u=>platform==='youtube' ? u.host==='youtube.com' && /^\/shorts\/[a-zA-Z0-9_-]{11}\/?$/.test(u.path) :
        u.host==='pinterest.com' && /^\/pin\/\d{6,25}\/?$/.test(u.path));
      const processing=/视频(?:仍在|正在)?处理中/.test(text);
      if(!link || !queue || !text.toLowerCase().includes(platform) || !/已公开/.test(text) || /未公开|无法播放|不可播放|未(?:成功)?发布|发布失败|模拟/.test(text) ||
        (!processing && !/可播放/.test(text))) {partial=true; continue;}
      facts.push(fact(occurredAt,'video',site,fingerprint('queue'+queue),platform+(processing?'_processing':''),fingerprint(link.host+link.path)));
    } else if(e.kind==='release' || /^vid-pub-/.test(e.key)) partial=true;
  }
  return {facts,coverage:partial || !hasDay?'partial':'complete'};
}

function unique(facts) {
  const proof=new Set(), keys=new Set(), result=[];
  // A later playable receipt supersedes the processing receipt for this slot.
  for(const v of [...facts].sort((a,b)=>Number(a.action.endsWith('_processing'))-Number(b.action.endsWith('_processing')))) {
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
  const released=[...new Set(rows.filter(v=>v.kind==='release').map(v=>v.site))].sort();
  const stages=rows.filter(v=>v.kind==='video').map(v=>v.action);
  const names=processing=>[['youtube','YouTube'],['pinterest','Pinterest']].filter(([k])=>stages.includes(k+(processing?'_processing':''))).map(([,name])=>name).join('、');
  const work=[];
  if(released.length) work.push(released.slice(0,3).join('、')+(released.length>3?` 等 ${released.length} 个站点`:'')+'已发布新版本');
  const topics={peer_review:'同伴互审',task_lock:'任务误锁修复',digest:'日报功能'};
  const changes=[...new Set(rows.filter(v=>v.kind==='git').map(v=>topics[v.action]).filter(Boolean))];
  if(counts.commits) work.push(`代码库新增 ${counts.commits} 次提交`+(changes.length?'，涉及'+changes.join('、'):''));
  const links=[];
  if(counts.submitted) links.push(`外链提交 ${counts.submitted} 条`);
  if(counts.live) {
    const instant=rows.filter(v=>v.kind==='live' && v.action==='immediate').length;
    const breakdown=instant && instant<counts.live ? `（复检转正 ${counts.live-instant} 条、即时上线 ${instant} 条）` : '';
    links.push(`新增公开直链 ${counts.live} 条${breakdown}`);
  }
  const videos=[];
  if(counts.videos) videos.push(`${counts.videos} 条视频已在 ${names(false)} 公开并可播放`);
  if(counts.processing) videos.push(`${names(true)} 的帖子已公开，视频仍在处理中`);
  const lines=[`昨天，${work.join('，')||'暂未核实到站点发布或代码提交'}`,links.join('，')||'暂未核实到新增外链提交或上线',videos.join('；')||'暂未核实到新发布的视频'];
  if(!complete) lines.push('部分来源记录不完整，以上仅列已核实的结果');
  return {day,text:lines.join('。')+'。',coverage:complete?'complete':'partial',refs:rows.map(v=>v.evidenceRef)};
}
