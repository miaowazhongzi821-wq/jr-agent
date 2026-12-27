// Workstation only. Raw files and repository data stay local; the wire
// format admits only dates, known sites, controlled tags and hashes.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { isAbsolute, join } from 'node:path';
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { batchHash, disputedRelease, eventDay, fact, fingerprint, knownFeature, productionReceipt, publicUrl, publishedAction, scopeHash, validDay, validDomain, validFact, validProject, yesterday } from '../src/daily-facts.mjs';

const invalid = () => {throw Error('Invalid daily source or request.');};
function dir(path) {
  if(!lstatSync(path).isDirectory()) invalid(); // do not follow symlinks to another data source
  return path;
}
function read(path, binary=false) {
  const info=lstatSync(path);
  if(!info.isFile() || info.size>16*1024*1024) invalid();
  return readFileSync(path,binary?undefined:'utf8');
}
const rows = text => text.split(/\r?\n/).filter(line=>line.startsWith('|')).map(line=>
  line.split(/(?<!\\)\|/).slice(1,-1).map(field=>field.replace(/[`*]/g,'').trim()));
const ledgerDate = s => /^(\d{4}-\d\d-\d\d)(?: \+08:00)?$/.exec(s)?.[1];
function backlinks(root, day, allowed, add, miss) {
  const ledger=dir(join(dir(join(root,'backlinks')),'ledger'));
  const submitted=read(join(ledger,'02-submissions.md'));
  const immediate=new Set();
  let submittedCount=0,liveCount=0;
  const submissions=rows(submitted);
  const header=r=>r.length===11 && r[0]==='target_site' && r[8]==='submitted_at' && r[10]==='evidence_path';
  if(!submissions.some(header)) miss();
  for(const r of submissions) {
    if(header(r) || (r.length===11 && r.every(v=>/^:?-{3,}:?$/.test(v)))) continue;
    const submittedAt=ledgerDate(r[8]);
    if(r.length!==11 || !validDay(submittedAt)) {miss();continue;}
    if(submittedAt!==day) continue;
    const [site,source,target,listing,direct]=r;
    if(!allowed.has(site) || !validDomain(source) || publicUrl(target)?.host!==site || !['已上线','待审核'].includes(r[7])) {miss();continue;}
    const name=`${site}__${source}.png`;
    // Reconstruct from validated fields under the fixed ledger root. A note's
    // URI (possibly absolute or malicious) is never opened or transmitted.
    if (!r[10]?.endsWith(`evidence/${day}/${name})`)) {miss();continue;}
    try {
      const proof=dir(join(dir(join(ledger,'evidence')),day));
      const image=read(join(proof,name),true);
      if(image.length<45 || image.subarray(0,16).toString('hex')!=='89504e470d0a1a0a0000000d49484452' ||
        !image.readUInt32BE(16) || !image.readUInt32BE(20) || !image.includes(Buffer.from('IEND'))) invalid();
      // Some directories render an identical confirmation page for every
      // site. The receipt is the dated ledger row AND its corresponding PNG.
      const ref=fingerprint([day,site,source,fingerprint(image)].join(':'));
      add(fact(day,'submitted',site,fingerprint(source),'receipt',ref));
      submittedCount++;
      if(r[7]==='已上线' && direct==='是' && publicUrl(listing)?.host===source) immediate.add(`${site}:${source}`);
    } catch {miss();}
  }
  const live=read(join(ledger,'03-live-referrers.md'));
  if(!rows(live).some(r=>r[7]==='last_verified_at' && r[2]==='listing_url')) miss();
  for(const r of rows(live)) {
    const [site,source,listing,target,,,,checked,note]=r;
    if(r.length!==9 || !note) {miss();continue;}
    const verified=note.startsWith(day+' ') && /^(?:巡检\s*(?:Sitemap\s*)?实核|复检|首次确认)转正上线/.test(note.slice(11)) && /直出(?: dofollow)?\s*a\[href\]|实核直链/.test(note);
    const instant=ledgerDate(checked)===day && immediate.has(`${site}:${source}`) && /^即时上线/.test(note) && /实核直链|直出\s*a\[href\]/.test(note);
    if(!verified && !instant) {
      if((note.includes(day) || ledgerDate(checked)===day) && /转正|即时上线/.test(note)) miss();
      continue;
    }
    if(!allowed.has(site) || !validDomain(source) || publicUrl(listing)?.host!==source || publicUrl(target)?.host!==site || /未转正|无直链|未上线|未即时|未实核|无效|待核|失败|不含直链/.test(note)) {miss();continue;}
    add(fact(day,'live',site,fingerprint(source),instant?'immediate':'verified',fingerprint([day,site,listing,target].join(':'))));
    liveCount++;
  }
  if(!submittedCount || !liveCount) miss();
}

// The main-site receipt is a complete tuple, never a substring inside prose.
function mainRelease(slot,site) {
  const m=/^主站\s*\(([^,)]+)(?:,\s*[\w-]+)?\)\s*:\s*v\d+\s*(?:→|发布到|->)\s*v([1-9]\d*)\s*\(\s*(?:修订\s*\d+\s*,\s*)?零未发布草稿\s*,\s*(?:[\w-]+:)?check\s*(?:([1-9]\d*)\/([1-9]\d*)\s*)?通过(?:\s*,\s*0\s*错误\s*\/\s*0\s*警告)?\s*\)[。.]*$/i.exec(slot.normalize('NFKC'));
  return m && m[1]===site && m[3]===m[4] ? m[2] : null;
}

// A neighbouring disclaimer qualifies this receipt, not a new heading or an
// independent event (e.g. a different site's release or a separate feature plan).
function releaseDisclaimer(line) {
  const s=line.replace(/^(?:[>+*-]\s*)+/,'');
  if(!s || /^#{1,6}\s|^(?:计划|下一步|待办|后续|下一站|另(?:一|一个)?站点?)\s*[:：]/.test(s)) return false;
  if(/\([^)]*\.[a-z]{2,}[^)]*\)\s*[:：]\s*v\d+|^\d{4}-\d\d-\d\d\s+\d\d:\d\d|^\[正式首页\]\(https:\/\//i.test(s)) return false;
  // A pre-launch baseline describes the past. Keep every other qualifier on the line.
  return disputedRelease(s.replace(/(?:首发|首次发布)前的?状态\s*(?:为|[:：])\s*未上线/g,''));
}

// Use dated release statements, not filenames, mtime, a preview screenshot,
// approval alone, or a general assertion of success. Ignore all other prose.
function releaseReceipt(site,name,raw) {
  if(name.endsWith('.json')) {
    const r=JSON.parse(raw.replace(/^\uFEFF/,''));
    const at=r.publishedAt ?? r.published_at;
    const version=r.publishedVersion ?? r.published_version;
    if (!productionReceipt(r) || [r.note,r.notes,r.title,r.summary].some(disputedRelease) ||
        r.domain!==site || publicUrl(r.url)?.host!==site || !eventDay(at) ||
        !Number.isSafeInteger(version) || version<1 || version!==(r.liveVersion ?? r.live_version) ||
        (r.domainReady ?? r.domain_ready)!==true || r.status!=='published') return;
    const tags=Array.isArray(r.publishedFeatures)?r.publishedFeatures.filter(knownFeature):[];
    if(r.firstLaunch===true && Number.isSafeInteger(r.pageCount)) tags.unshift('launch_'+r.pageCount);
    return {at,version,action:publishedAction(tags)};
  }
  const text=raw.replace(/[*`]/g,'').replace(/(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/g,
    (_,y,m,d)=>`${y}-${m.padStart(2,'0')}-${d.padStart(2,'0')}`);
  const lines=text.split(/\r?\n/).map(s=>s.trim()).filter(Boolean);
  const headings=[];
  for(const [i,line] of lines.entries()) {
    const level=/^(#{1,6})\s+/.exec(line)?.[1].length;
    if(level) {
      headings.length=level;
      headings[level-1]=line;
      continue;
    }
    const heading=headings[0] || '';
    if(!line.includes(`https://${site}/`) && !line.includes(`(${site})`) && !line.includes(`(${site},`)) continue;
    // Admit a receipt only in a documented event slot, never as a quoted example.
    const slot=line.trim().replace(/^(?:[-+] |\d+[.)、]\s*)/,'');
    if(disputedRelease(slot) || headings.some(h=>disputedRelease(h) || /草稿|预案/.test(h))) continue;
    if(releaseDisclaimer(lines[i-1] || '') || releaseDisclaimer(lines[i+1] || '')) continue;
    const header=/^# .*发布记录[（(](\d{4}-\d\d-\d\d)[）)]$/.exec(heading)?.[1];
    const time=/(\d{4}-\d\d-\d\d) (\d\d:\d\d)(?::(\d\d))?（北京时间）/.exec(line);
    const main=header && mainRelease(slot,site);
    const dated=time && slot.startsWith(time[0]) && /^(?:(?:站长)?确认发布后[，,]\s*|[，,]?\s*\[[^\]]+\]\(https:\/\/[^)]+\)\s*已从\s*)v\d+\s*(?:→|发布到|->)\s*v([1-9]\d*)/i.exec(slot.slice(time[0].length).trim())?.[1];
    const home=time && slot.startsWith(`[正式首页](https://${site}/)`) && /^# .*首次发布与验收/.test(heading);
    if (!dated && !main && !home) continue;
    const at=time ? `${time[1]}T${time[2]}:${time[3]||'00'}+08:00` : header;
    if(!eventDay(at)) continue;
    const transition=main || dated;
    const verifiedVersion=/复查线上版本为\s*v?(\d+)/i.exec(line)?.[1];
    if(main || (dated && /发布后/.test(line) && /无剩余草稿差异|待发布改动为?\s*0(?!\d)/.test(line) &&
        (verifiedVersion ? verifiedVersion===dated : /HTTP 200\b/.test(line)))) {
      const tags=[];
      const post=text.split(`## v${transition} 发布后复核`)[1]?.split(/\n## /)[0] ?? '';
      if(/含新增模板页/.test(line) && /新模板页[^。\n]*HTTP 200/.test(post) && /模板页渲染 [1-9]\d* 张样卡/.test(post)) tags.push('templates');
      // A decoded preview or a download attempt is not a generation result.
      // Require the action and the actual image dimensions in the same clause.
      const generation=post.split(/[\n。；，]/).map(s=>s.trim()).filter(s=>/快捷(?:生成|导出)/.test(s));
      const decoded=s=>/^(?:模板页)?快捷生成后实际图像解码为 [1-9]\d*×[1-9]\d*$/.test(s);
      const control=s=>/^快捷导出(?:可打开|分别为 [a-z]+(?: \/ [a-z]+)*)$/.test(s);
      if(generation.some(decoded) && generation.every(s=>decoded(s) || control(s))) tags.push('export');
      if(header && /新增素材（已上传至主站/.test(text) && /^\s*- (?:首页明信片[^\n]*；)?编辑器新增[^，。；\n]{0,16}插画/m.test(text)) tags.push('illustrations');
      return {at,version:transition,action:publishedAction(tags)};
    }
    const version=/版本\s*v([1-9]\d*)/i.exec(line)?.[1];
    if(home && version && /待发布改动\s*0(?!\d)/.test(line) && /release\s+[a-z0-9]{5,}/i.test(line)) {
      const tags=[],pages=/\b([1-9]\d{0,4}) 页/.exec(line)?.[1];
      if(pages && text.includes(`引擎复检 ${pages}/${pages}、0 错误`)) tags.push('launch_'+pages);
      if(/浏览器抽查：[^\n]*HTTPS 返回 200[^\n]*个人卡[^\n]*PNG 已触发下载/.test(text)) tags.push('cards');
      return {at,version,action:publishedAction(tags)};
    }
  }
}
function releases(root,day,allowed,add,miss) {
  const base=dir(join(root,'sites'));
  for(const site of allowed) {
    try {
      const folder=dir(join(base,site));
      for(const project of readdirSync(folder,{withFileTypes:true})) {
        if(!project.isDirectory()) continue;
        const location=join(folder,project.name);
        for(const filename of readdirSync(location)) {
          if(!/^(?:(?:readme|release|launch|acceptance)\.md|(?:release|delivery)\.json)$/i.test(filename)) continue;
          try {
            const raw=read(join(location,filename));
            const r=releaseReceipt(site,filename.toLowerCase(),raw);
            if(r && eventDay(r.at)===day) add(fact(r.at,'release',site,`v${r.version}`,r.action,fingerprint(raw)));
            else if(!r && raw.includes(day) && /发布|上线|published/i.test(raw)) miss();
          } catch {miss();}
        }
      }
    } catch {miss();}
  }
}
function commits(projects,day,add,miss) {
  if(!Object.keys(projects).length) miss();
  for(const [slug,cwd] of Object.entries(projects)) {
    if(!validProject(slug) || typeof cwd!=='string' || !isAbsolute(cwd)) invalid();
    const options={cwd,encoding:'utf8',stdio:['ignore','pipe','pipe'],windowsHide:true,timeout:20000,maxBuffer:8*1024*1024,
      env:{PATH:process.env.PATH,SystemRoot:process.env.SystemRoot,GIT_TERMINAL_PROMPT:'0',GIT_NO_LAZY_FETCH:'1',GIT_ALLOW_PROTOCOL:'',GIT_OPTIONAL_LOCKS:'0'}};
    let out='';
    try {
      const repo=execFileSync('git',['rev-parse','--show-prefix','--is-shallow-repository'],options);
      if(repo.trim()!=='false') {miss();continue;}
      out=execFileSync('git',['log','--no-show-signature','--format=%H%x09%ct%x09%s',
        `--since=${day}T00:00:00+08:00`,`--until=${day}T23:59:59+08:00`,'HEAD'],options);
    } catch(e) {miss();out=String(e.stdout||'');}
    for(const row of out.split(/\r?\n/)) {
      const [sha,seconds,message='']=row.split('\t');
      if(!/^\d{1,11}$/.test(seconds) || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha)) continue;
      const at=new Date(Number(seconds)*1000).toISOString();
      if(eventDay(at)!==day) continue;
      // Only these controlled change categories leave the workstation.
      const action=/同伴.*互审|peer review/i.test(message)?'peer_review':
        /修复.*任务误锁|fix.*task.*lock/i.test(message)?'task_lock':
        /日报|daily digest/i.test(message)?'digest':'committed';
      add(fact(at,'git',slug,sha,action,fingerprint(sha)));
    }
  }
}
export async function collectDailyFacts({day=yesterday(),seoRoot,domains,projects={}}) {
  if(!validDay(day) || typeof seoRoot!=='string' || !isAbsolute(seoRoot) || !Array.isArray(domains) || !domains.length || !domains.every(validDomain)) invalid();
  const allowed=new Set(domains), facts=[];
  let coverage='complete';
  const miss=()=>{coverage='partial';};
  const add=v=>{if(validFact(v,day)) facts.push(v);else miss();};
  for(const fn of [backlinks,releases]) {
    try {fn(dir(join(dir(seoRoot),'reports')),day,allowed,add,miss);} catch {miss();}
  }
  if(!facts.some(v=>v.kind==='release')) miss();
  commits(projects,day,add,miss);
  return {day,facts,coverage,scope:scopeHash(allowed,Object.keys(projects))};
}

async function call(name,args,{env=process.env,fetchImpl=fetch}) {
  let url;
  try {url=new URL(env.JOT_DAILY_MCP_URL);} catch {invalid();}
  const token=env.JOT_DAILY_TOKEN;
  if(url.protocol!=='https:' || url.username || url.password || url.pathname!=='/mcp' || url.search || url.hash ||
     !token || /\s/.test(token)) invalid();
  const body=JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}});
  if(Buffer.byteLength(body)>16*1024) invalid();
  let failure='mcp_failure';
  try {
    const res=await fetchImpl(url,{method:'POST',redirect:'error',signal:AbortSignal.timeout(20000),body,
      headers:{Authorization:`Bearer ${token}`,Accept:'application/json, text/event-stream','Content-Type':'application/json'}});
    if(res.redirected) invalid();
    if(!res.ok) {
      if([401,403].includes(res.status)) failure='mcp_denied';
      if([408,429].includes(res.status) || (res.status>=500 && res.status<600)) failure='retry';
      invalid();
    }
    const msg=await res.json();
    const data=msg?.result?.structuredContent;
    if(msg.jsonrpc!=='2.0' || msg.id!==1) invalid();
    if(msg.error || msg.result?.isError || data?.status==='error') {
      const detail=msg.result?.content?.[0]?.text;
      // The server rejects late writes with this fixed validation error. A
      // closed write window does not invalidate the separately authorized read.
      if(name==='record_daily_facts' && !msg.error && msg.result?.isError && detail==='Daily evidence unavailable or invalid.') failure='write_rejected';
      if(msg.error?.code===-32601 || detail==='Permission denied or token policy revoked/updated.') failure='mcp_denied';
      invalid();
    }
    if(!data) invalid();
    return data;
  } catch (err) {
    if(err?.name==='TimeoutError' || ['ETIMEDOUT','ECONNRESET','EAI_AGAIN','ENOTFOUND','ENETUNREACH','EHOSTUNREACH','ENETDOWN','EHOSTDOWN','ECONNREFUSED','UND_ERR_CONNECT_TIMEOUT','UND_ERR_SOCKET'].includes(err?.cause?.code ?? err?.code)) failure='retry';
    throw Object.assign(Error('Daily MCP request failed.'),{dailyFailure:failure});
  }
}
export async function syncDailyFacts(options) {
  const snapshot=options.snapshot ?? await collectDailyFacts(options);
  const {day,coverage,scope,facts}=snapshot;
  if(!validDay(day) || !['partial','complete'].includes(coverage) || !/^[a-f0-9]{64}$/.test(scope) ||
    !Array.isArray(facts) || !facts.every(v=>validFact(v,day))) invalid();
  // A correction can legitimately return to a previous set of facts. Give
  // each sync its own identity, retained for the lifetime of that transfer.
  const upload=randomBytes(16).toString('hex');
  const batch=batchHash({...snapshot,upload});
  const total=Math.max(1,Math.ceil(facts.length/20)); // 20 maximally-sized facts still fit 16 KiB
  if(total>512) invalid();
  let ack;
  for(let index=0;index<total;index++) {
    const args={day,coverage,scope,batch,upload,index,total,facts:facts.slice(index*20,index*20+20)};
    ack=await call('record_daily_facts',args,options);
    if(ack.status!=='ready' || !Number.isInteger(ack.received) || ack.received<index+1 || ack.received>total || ack.complete!==(ack.received===total)) invalid();
  }
  return {day,coverage,complete:ack.complete};
}
export function isDailyReport(data) {
  // Never strip a draft, preview or error marker and turn it into a final report.
  return validDay(data?.day) && Object.keys(data).length===2 && Object.hasOwn(data,'text') &&
    typeof data.text==='string' && data.text.trim().length>0 && data.text.length<=2000 && !/[\u0000-\u001f<>]/.test(data.text);
}
export async function fetchDailyDigest({day=yesterday(),...options}={}) {
  if(!validDay(day)) invalid();
  const data=await call('read_daily_digest',{},options);
  if(data.status==='not_ready' && Object.keys(data).length===1) return null;
  if(!isDailyReport(data)) invalid();
  if(data.day!==day) return null;
  return {day,text:data.text};
}
