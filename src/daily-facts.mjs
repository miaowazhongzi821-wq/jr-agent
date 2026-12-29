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

// Reject disclaimers in the entire event, including headings, titles and notes.
// A timestamp, public URL or version alone does not make a rehearsal real.
export function sampleReceipt(value) {
  const text=String(value ?? '').normalize('NFKC').replace(/\p{Cf}/gu,'');
  return /模拟|演示|演练|预演|测试|示例|样例|示范|举例|假设|假如|假想|虚构|虚拟回执|转述|据说|据称|传闻|听说|转引|仅供参考|仅作参考|非真实|并非真实|仿真|沙盒|\b(?:dry[ -]?run|simulat(?:ion|ed)|mock|fictional|demo|example|test(?:ing)?|rehearsal|unconfirmed|unverified)\b(?!\.\w)/iu.test(text);
}
// Older verified receipts have no environment metadata. Once present, every
// explicit indicator must agree on production; unknown values are not proof.
const nonProductionFlags=/^(?:is_?)?(?:dry_?run|preview|simulated|simulation|mock|example|test|sandbox|demo|staging)(?:_?mode)?$/i;
export function productionReceipt(row) {
  if(Object.keys(row).some(k=>nonProductionFlags.test(k) && row[k]!==false)) return false;
  if(['production','isProduction','is_production'].some(k=>Object.hasOwn(row,k) && row[k]!==true)) return false;
  return ['mode','environment','env'].every(k=>!Object.hasOwn(row,k) || (typeof row[k]==='string' &&
    /^(?:prod(?:uction)?|live|real|actual|publish(?:ed)?|release|生产|正式|正式发布|线上)$/i.test(row[k].trim())));
}
export function disputedRelease(value) {
  const event=String(value ?? '').normalize('NFKC').replace(/\p{Cf}/gu,'')
    .replace(/零未发布草稿|无剩余草稿差异|待发布改动为?\s*0(?!\d)/g,'');
  if(sampleReceipt(event)) return true;
  // Evaluate qualifiers in their own clause: a push, indexing check or device
  // download can still be pending even after a verified production release.
  return event.split(/[,;。\n]/).some(part=>{
    const s=part.trim();
    if(/(?:未|没有|并非|非|不算|不代表|取消|待|准备|计划|预计|暂缓)(?:能|实际|正式|成功|真正|确认|核实|完成|对外|公开|生产)*(?:发布|上线)|(?:发布|上线)(?:状态|结果)?(?:未成功|失败|已?取消|已?撤回|已?回滚|未知|不明|存疑)|未通过|仅预览|预发布环境|待审批|仅是发布模板|\b(?:not published|not live|preview only|pending release)\b/i.test(s)) return true;
    if(/推送|收录|索引|下载|设备保存|社媒/.test(s) && !/发布(?:状态|结果)|上线(?:状态|结果)/.test(s)) return false;
    return /[?]|(?:未|待|没|无|需|无法|不能|尚需|仍需)(?:能|经|法|得到|经独立)?(?:确认|核实|核验|证实|确定|验证)|存疑|不确定|有待复核|以复核为准|未实际发出/.test(s);
  });
}

// Parse queue → optional title → expected platform/board → public status →
// optional metadata. Never search a free-form note for the first positive word.
function videoReceipt(platform,raw,eventTitle) {
  const text=raw.normalize('NFKC').replace(/\p{Cf}/gu,'');
  if(sampleReceipt(text) || /[\r\n]/.test(text)) return null;
  const head=/^视频发布\s*queue(\d{1,12})[\s,;]+(.+)$/i.exec(text);
  if(!head) return null;
  const marker=platform==='youtube' ? /^(?:(.{1,180}?)\s+)?YouTube\s*(?:帖子)?已公开[\s,;。]+(.+)$/i :
    /^(?:(.{1,180}?)\s+)?Pinterest(?:\s*([\p{L}\p{N} &_.+\-]{1,64})板)?\s*(?:帖子)?已公开[\s,;。]+(.+)$/iu;
  const hit=marker.exec(head[2]);
  if(!hit) return null;
  const title=hit[1] || '';
  if(/[:;。]$|发布|可播放|已公开|处理中|回执|仅供|转发|可能|预期|预计|计划|预告|假定|如若|引述|声称/.test(title)) return null;
  const tail=hit.at(-1).replace(/^带\s*UTM\s*外链可点击[\s,;。]+/i,'');
  const status=/^((?:Shorts|视频)(?:已)?可播放|(?:视频|Shorts)?(?:仍在|正在)?(?:转码|上传|编码)?处理中)(?:[\s,;。]+(.*))?$/i.exec(tail);
  if(!status) return null;
  const notes=status[2] || '';
  if(notes && (!/^(?:评论|简介|去重)/.test(notes) || notes.includes('?'))) return null;
  // Exempt only the actual no-duplicate phrase, not arbitrary text after it.
  const dedup=/去重\s*[A-Za-z]{0,24}\s*无同名(?:公开)?(?:草稿(?:处理中)?|Pin)?(?=$|[\s,;。])/gi;
  const qualifiers=[title,platform==='pinterest' ? hit[2] : '',notes.replace(dedup,'')].join(' ');
  const label=String(eventTitle ?? '').normalize('NFKC').replace(/\p{Cf}/gu,'').replace(dedup,'');
  const processing=status[1].endsWith('处理中');
  const conflicting=/草稿|下架|已删除|撤回|仅预览|待发布|审核中|未公开|无法播放|不可播放|不能播放|未通过|失败|\b(?:not published|not live|private|draft|pending)\b/i;
  const uncertain=/(?:未|待|没|没有|无法|不能|尚需|仍需|未经)(?:能|成功|实际|正式|经|独立)?(?:发布|上线|核实|确认|播放|验证|核验|确定|证实|查证)|未知|存疑|不确定|不属实|非正式|待核|疑似/;
  if([qualifiers,label].some(s=>conflicting.test(s) || uncertain.test(s))) return null;
  // A matching title may repeat the verified state; contradictory claims may
  // neither override the receipt nor demote a playable work to processing.
  if(/处理中|转码中|已公开|可播放/.test(qualifiers) ||
     (processing ? /可播放|可播|播放正常/.test(label) : /处理中|转码中|上传中|编码中|\bprocessing\b/i.test(label))) return null;
  return {queue:head[1],processing};
}

// Native first-submission events carry no URLs. Their evidence is the audited
// reserve → receipt pair plus a positive acknowledgment, not arbitrary prose.
// A direct-link assertion proves only submission here; public links still need
// independent evidence from the existing verified-referrer source.
function registrySubmission(entry, site) {
  const event = entry.registryReceipt;
  if (!event || !Number.isSafeInteger(event.id) || event.id < 1 || event.actor !== 'antigravity' ||
      !validDomain(event.source) || entry.key !== 'bl1:' + event.source || event.source === site.replace(/^www\./, '') ||
      typeof event.reserveNote !== 'string' || sampleReceipt(event.reserveNote) ||
      !productionReceipt(entry) || sampleReceipt(entry.title) || sampleReceipt(entry.summary)) return false;
  const note = entry.summary.normalize('NFKC').trim();
  if (/未|没有|并非|不|无回执|无效|否认|拒绝|失败|作废|待核|待确认|待查|未知|存疑|疑似|据称|假如|如果|可能|计划|准备|待提交|复检|复核|复查|已有|旧记录|重投|补录|[?]|\b(?:not|no|failed|failure|unknown|uncertain|existing|recheck|rejected|pending confirmation)\b/i.test(note)) return false;
  if (event.action === 'live') {
    return /(?:公开直链(?:已|经)(?:核验|核实|验证|确认)|已(?:核验|核实|验证|确认)公开直链|\b(?:verified public direct link|public direct link verified)\b)/i.test(note);
  }
  return event.action === 'submit' && (/(?:已提交|提交成功|提交(?:免费)?队列)[\s,;。并]*已?(?:收到|获得|取得|获取)(?:提交|排队|队列|确认)?(?:回执|确认函|确认信息)/.test(note) ||
    /(?:已提交|提交成功|提交(?:免费)?队列)[\s,;。]*确认\s*(?:THANKS )?YOUR (?:GAME|SITE|TOOL) IS IN THE QUEUE\b/i.test(note) ||
    /\b(?:submission|queue) (?:receipt|confirmation) received\b/i.test(note));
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
    if (e.kind === 'backlink' && /^bl1:/i.test(e.key)) {
      // Completion timestamps come solely from the transaction. A date typed
      // into the evidence note must never move a receipt across Beijing days.
      if (!instant.test(e.occurredAt) || !eventDay(e.occurredAt) || Date.parse(e.occurredAt) < Date.parse(e.createdAt)) {
        partial = true; continue;
      }
      if (eventDay(e.occurredAt) !== day) continue;
      if (!registrySubmission(e, site)) { partial = true; continue; }
      const { source, id, action } = e.registryReceipt;
      const ref = fingerprint(JSON.stringify(['bl1', e.engineId, e.siteId, source, id, action, e.occurredAt]));
      facts.push(fact(e.occurredAt, 'submitted', site, fingerprint(source), 'receipt', ref));
      continue;
    }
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
    if((e.kind==='release' || /^vid-pub-/.test(e.key)) && !productionReceipt(e)) {partial=true;continue;}
    const urls=e.urls.map(publicUrl).filter(Boolean);
    const ref=fingerprint(JSON.stringify([e.kind,e.key,urls]));
    if(e.kind==='release' && e.key===`release-v${e.releaseVersion}` && Number.isSafeInteger(e.releaseVersion) && e.releaseVersion>0 && urls.some(u=>u.host===site) && !disputedRelease(`${e.title ?? ''}\n${text}`)) {
      facts.push(fact(occurredAt,'release',site,`v${e.releaseVersion}`,'published',ref));
    } else if(e.kind==='backlink' && /^backlink-/.test(e.key) && !/recheck|existing|review/i.test(e.key) && !/复检|已有|复查|日报/.test(e.title)) {
      if(!productionReceipt(e) || sampleReceipt(e.title) || sampleReceipt(text)) {partial=true;continue;}
      const submit=urls.find(u=>u.host!==site && /^\/(?:submit|add)(?:\/|$)/.test(u.path));
      if(submit && urls.some(u=>u.host===site) && /提交.{0,30}队列/.test(text) && /(?:^|[，,；;。\s])确认\s*(?:THANKS )?YOUR (?:GAME|SITE|TOOL) IS IN THE QUEUE\b/i.test(text) && !/未提交|未收到|未确认|不确定|不成功|失败|待提交|模拟|无回执/.test(text)) {
        facts.push(fact(occurredAt,'submitted',site,fingerprint(submit.host),'queued',ref));
      } else if (/提交/.test(e.title)) partial=true;
    } else if(e.kind==='data' && /^vid-pub-(youtube|pinterest)-/.test(e.key)) {
      const platform=e.key.split('-')[2];
      const receipt=text.slice(at?.[0].length || 0).trim();
      const event=videoReceipt(platform,receipt,e.title);
      const link=urls.find(u=>platform==='youtube' ? u.host==='youtube.com' && /^\/shorts\/[a-zA-Z0-9_-]{11}\/?$/.test(u.path) :
        u.host==='pinterest.com' && /^\/pin\/\d{6,25}\/?$/.test(u.path));
      if(!link || !event || sampleReceipt(e.title)) {partial=true; continue;}
      facts.push(fact(occurredAt,'video',site,fingerprint('queue'+event.queue),platform+(event.processing?'_processing':''),fingerprint(link.host+link.path.replace(/\/$/,''))));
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
