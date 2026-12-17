'use strict';
const form = document.querySelector('#date-form'), btn = form.querySelector('button');
const status = document.querySelector('#status'), sources = document.querySelector('#sources');
const opportunities = document.querySelector('#opportunities');
const titles = {google:'Google Search Console',bing:'Bing Webmaster',gfs:'GFS 发布版本',pvuv:'PVUV 访客与漏斗'};
const states = {ready:'已读取',empty:'来源返回空样本',not_configured:'未配置',error:'读取失败'};
const reasonText = {not_authorized:'授权不足',rate_limited:'接口限流',domain_warning:'统计域名未登记，不可把数据当成 0',upstream_unavailable:'来源暂不可用',invalid_response:'来源格式不符合契约',pvuv_date_limit:'此连接每次最多查 31 天；不同区间的独立访客不能相加',site_not_registered:'请先在 jr-agent 注册并启用对应站点'};
const f = new Intl.NumberFormat('zh-CN',{maximumFractionDigits:2});
const number = x=>Number.isFinite(x)?f.format(x):'未提供';
const say = (parent,tag,text,className)=>{ const el=document.createElement(tag);el.textContent=text;if(className)el.className=className;parent.append(el);return el; };
const first = (...v)=>v.find(n=>n!==null && n!==undefined);
const period = (days)=>{
  const p=new Intl.DateTimeFormat('en-CA',{timeZone:'America/Los_Angeles',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date());
  const y=p.find(x=>x.type==='year').value,m=p.find(x=>x.type==='month').value,d=p.find(x=>x.type==='day').value;
  return new Date(Date.parse(y+'-'+m+'-'+d+'T00:00:00Z')-days*86400000).toISOString().slice(0,10);
};
document.querySelector('#start').value=period(30);
document.querySelector('#end').value=period(3);

function display(id,source) {
  const card=say(sources,'article','','card');
  say(card,'h2',titles[id]);
  say(card,'span',states[source.status]??'未知','pill');
  if (reasonText[source.reason]) say(card,'p',reasonText[source.reason],'muted');
  if (source.status!=='ready') return;
  const d=source.data??{};
  if(id==='google'||id==='bing') {
    say(card,'p','展示 '+number(d.total?.impressions)+' · 点击 '+number(d.total?.clicks),'num');
    if (id==='google') say(card,'p','平均位置 '+number(d.total?.position)+' · 可见行 '+number(d.visibleRowCount));
    else {
      say(card,'p','关键词行 '+number(d.visibleRowCount)+'；不推断关键词对应页面。');
      if(d.measured) say(card,'p','站点实测 '+d.measured.startDate+' 至 '+d.measured.endDate,'muted');
      if(d.keywordWindow) say(card,'p','关键词周窗口 '+d.keywordWindow.startDate+' 至 '+d.keywordWindow.endDate,'muted');
      const top=say(card,'ul','');
      for(const q of d.topQueries??[]) say(top,'li',q.query+'：展示 '+number(q.impressions)+'、点击 '+number(q.clicks));
    }
    if(d.truncated||d.queriesTruncated||d.partial) say(card,'p','数据有截断或部分未到齐，不代表零。','muted');
  } else if(id==='gfs'){
    const live=first(d.liveVersion,d.live_version,d.version,d.site?.live_version);
    say(card,'p',live==null?'读取成功，未提供版本':'当前线上 v'+live,'num');
    if(d.release_created_at) say(card,'p','发布记录：'+d.release_created_at+'（UTC）','muted');
    const changes=first(d.changes,d.release?.changes,d.latest?.changes);
    if(typeof changes==='string') say(card,'p',changes);
    if(Array.isArray(changes)) for(const x of changes.slice(0,5)) if(typeof x==='string') say(card,'p',x);
  } else {
    const o=d.overview??d;
    if (o.domain_warning||d.domain_warning) {
      say(card,'p','统计域名未登记，本段数据不可用于判断流量。','muted');return;
    }
    if(Number.isFinite(d.entered)) {
      say(card,'p','干净漏斗：落地 '+number(d.entered)+' → 操作计算器 '+number(d.interacted),'num');
      say(card,'p','操作不代表计算完成或付费。排除 dotqa 的过滤已请求。','muted');
      if(d.low_sample) say(card,'p','样本太小，先不判断转化趋势。','muted');
      if(d.history_quality_notice) say(card,'p','来源附有历史统计异常提示；不将异常段的低事件量视作真实转化下跌。','muted');
      const list=say(card,'ul','');
      for(const r of d.release_rows??[]) say(list,'li',r.release+'：'+number(r.entered)+' → '+number(r.interacted));
    } else say(card,'p','干净访客 '+number(first(o.uvClean,o.uv_clean,d.cleanVisitors))+' · 页面浏览 '+number(o.pv),'num');
    if(o.uv_approx) say(card,'p','访客数为近似估算。','muted');
    const n=first(d.dataNote,d.data_note,o.dataNote,o.data_note);
    if(typeof n==='string') say(card,'p',n,'muted');
    const fl=d.funnel;
    if(fl?.steps?.length) {
      say(card,'h3','已配漏斗');
      const list=say(card,'ol','');
      for(const s of fl.steps) say(list,'li',String(first(s.name,s.label,s.value,'步骤'))+'：'+number(first(s.visitors,s.count)));
    }
  }
}
function render(rows){
  sources.replaceChildren();
  for(const id of Object.keys(titles)) display(id,rows.sources[id]);
  opportunities.hidden=false;
  opportunities.replaceChildren();
  say(opportunities,'h2','Google 关键词机会');
  const a=rows.analysis;
  if (!a) return void say(opportunities,'p','本期没有可分析的 Google 数据。未配置、空样本和零点击是三件事。');
  for(const [k,label] of [['core','核心词'],['longtail','长尾词']]){
    const g=a.groups[k];
    say(opportunities,'p',label+'：'+(g.visible?g.top40+'/'+g.visible+' 平均排名进入前 40（展示 '+number(g.impressions)+'，点击 '+number(g.clicks)+'）':'暂无可见相关查询'));
  }
  say(opportunities,'p','只计算已匹配到目标页并有展示的可见查询，不代表 Google 的全部搜索词。','muted');
  say(opportunities,'h3','11–30 位：先核对页面缺口，再决定改不改');
  if(!a.opportunities.length) say(opportunities,'p','本期没有符合口径的机会，不据此判断页面好坏。','muted');
  const list=say(opportunities,'ul','');
  for(const r of a.opportunities) say(list,'li',r.query+' · '+r.page+' · 排名 '+number(r.position)+' · 展示 '+number(r.impressions)+' · 点击 '+number(r.clicks));
  if(a.mismatches.length){
    say(opportunities,'h3','Google 展示的页面与预期不同');
    const leaks=say(opportunities,'ul','');
    for(const x of a.mismatches) say(leaks,'li',x.query+' · 实际：'+x.page+' · 目标：'+x.targetPage);
  }
}
form.addEventListener('submit',async e=>{
  e.preventDefault();
  const q=Object.fromEntries(new FormData(form));
  btn.disabled=true;sources.replaceChildren();opportunities.hidden=true;status.textContent='读取四个来源…';
  try{
    const res=await fetch('/api/dot/site-snapshot',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(q),signal:AbortSignal.timeout(65000)});
    const value=await res.json();
    if(!res.ok){status.textContent=value.error??'数据总览暂不可用。';return;}
    render(value);status.textContent='统计范围：'+value.window.startDate+' 至 '+value.window.endDate+'（各来源日期口径见上方）';
  }catch{status.textContent='读取超时或服务不可用，请稍后再试。';}finally{btn.disabled=false;}
});
