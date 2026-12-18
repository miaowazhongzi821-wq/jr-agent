'use strict';
function initOpsDashboard(root, lifetime) {
const $ = id => root.querySelector('#opsv-' + id);
  const str = x => typeof x === 'string' || typeof x === 'number' ? String(x) : '';
  const list = x => Array.isArray(x) ? x.filter(v => v && typeof v === 'object' && !Array.isArray(v)) : [];
  const node = (tag, text, cls) => { const v = document.createElement(tag); v.textContent = str(text); if (cls) v.className = cls; return v; };
  const kinds = new Map([['data','数据采集'], ['rank','排名'], ['keyword','关键词'], ['competitor','竞品'], ['backlink','外链'], ['release','版本发布']]);
  const states = new Map([['planned','已计划'], ['scheduled','已计划'], ['pending','待运行'], ['proposed','待执行'], ['done','已完成'], ['not_run','未运行'], ['not_configured','待配置'], ['unconfigured','待配置'], ['disabled','未启用'], ['paused','已暂停'], ['running','运行中'], ['ok','成功'], ['completed','完成'], ['success','成功'], ['succeeded','成功'], ['partial','部分完成'], ['error','异常'], ['failed','失败'], ['blocked','受阻'], ['stale','数据过期'], ['unverified','待核实'], ['manual','手动运行'], ['unavailable','暂不可用'], ['not_connected','未连接'], ['unknown','未知']]);
  const problems = new Set(['error','failed','blocked','partial','stale','unavailable','not_connected','not_configured','unconfigured']);
  const noticeLabels = new Map([['not_configured','运营数据尚未配置。站点仍可在 GFS 站点总览查看。'], ['error','暂时无法加载运营数据，请刷新重试。'], ['partial','部分运营数据暂不可用。下方仅展示已返回的记录。'], ['empty','当前范围内没有运营数据。']]);
  const dateMs = x => typeof x === 'string' ? Date.parse(x) : NaN;
  const fmt = x => Number.isFinite(dateMs(x)) ? new Intl.DateTimeFormat('zh-CN',{dateStyle:'medium',timeStyle:'short'}).format(new Date(x)) : '';
  const key = x => JSON.stringify([str(x.engineId),str(x.siteId)]);
  const safeLink = raw => {
    if (typeof raw !== 'string' || !/^https?:\/\//i.test(raw) || /[\s\\]/.test(raw)) return null;
    try { const parsed = new URL(raw); return parsed.hostname && !parsed.username && !parsed.password ? parsed.href : null; } catch { return null; }
  };
  const results = item => typeof item.result === 'object' && item.result ? item.result.status ?? item.result.state : item.result;
  let inventory = [], active, siteSelector = $('site');
  const queryParams = new URLSearchParams(location.hash.split('?')[1] || '');
  const requestedEngine = queryParams.get('engineId'), requestedSite = queryParams.get('siteId');
  let requested = /^eng_[A-Za-z0-9_-]{1,100}$/.test(requestedEngine || '') && /^s_[A-Za-z0-9_-]{1,100}$/.test(requestedSite || '') ?
    { engineId:requestedEngine, siteId:requestedSite } : null;
  const notice = text => { $('notice').textContent = text; $('notice').hidden = !text; };
  const showError = (kind) => {
    const demo = document.documentElement.dataset.demo === '1';
    $('error-title').textContent = demo ? '示例里没有运营台账' : kind === 403 ? '没有读取运营数据的权限' : '暂时无法加载运营数据';
    $('error-text').textContent = demo ? '站点运营数据只在你自己的实例里看。任务卡在示例里照常能看。'
      : kind === 403 ? '站点运营需要管理员权限。换管理员账号登录后再来。'
      : '可能是服务刚重启或网络抖了一下。重试一次，还不行就稍后再来。';
    $('retry').hidden = demo || kind === 403; // 示例/无权限重试也没用，不给假按钮
    if (demo) $('reload').hidden = true;
    $('error').hidden = false; notice('');
  };
  $('retry').addEventListener('click', () => { $('error').hidden = true; load(); });
  const empty = text => node('p', text, 'empty');
  function siteLabel(entry) {
    const site = inventory.find(item => key(item) === key(entry));
    return site && (str(site.label) || str(site.domain)) || str(entry.siteId) || '';
  }
  function timelineItem(entry) {
    const card = node('article','','entry');
    const meta = node('p', [kinds.get(entry.kind) || '运营记录',siteLabel(entry),fmt(entry.createdAt)].filter(Boolean).join(' · '), 'hint');
    const heading = node('h3', str(entry.title) || kinds.get(entry.kind) || '未命名记录');
    card.append(meta, heading);
    if (str(entry.summary)) card.append(node('p', entry.summary, 'summary'));
    if (str(entry.releaseVersion)) card.append(node('p','版本：' + str(entry.releaseVersion),'hint'));
    if (states.has(results(entry))) card.append(node('p', '结果：' + states.get(results(entry)), problems.has(results(entry)) ? 'warning' : 'hint'));
    if (Array.isArray(entry.urls)) {
      const refs = node('ul','','refs');
      for (const url of entry.urls) {
        const safe = safeLink(url); if (!safe) continue;
        const li = node('li'); const a = node('a',url); a.href = safe; a.target='_blank'; a.rel='noopener noreferrer';
        li.append(a); refs.append(li);
      }
      if (refs.childElementCount) card.append(refs);
    }
    return card;
  }
  function highlight(label, entry, fallback, problem = false) {
    const card = node('article','',problem ? 'tile needs-attention' : 'tile');
    card.append(node('h3',label));
    if (!entry) { card.append(node('p',fallback,'hint')); return card; }
    card.append(node('strong',str(entry.title) || kinds.get(entry.kind) || '运营记录'));
    const description = [siteLabel(entry),fmt(entry.createdAt),states.get(results(entry))].filter(Boolean).join(' · ');
    if (description) card.append(node('p',description,'hint'));
    return card;
  }
  function jobItem(job) {
    const card = node('article','','tile');
    const state = states.get(job.state ?? job.status);
    card.append(node('h3',str(job.label) || kinds.get(job.kind) || '任务'), node('p',state || '未提供状态',problems.has(job.state) ? 'warning' : 'hint'));
    const schedule = str(job.schedule) || str(job.schedule?.label);
    if (schedule) card.append(node('p','计划：' + schedule));
    return card;
  }
  function setSites(sites) {
    inventory = sites.filter(x => str(x.engineId) && str(x.siteId));
    const selected = siteSelector.value;
    siteSelector.replaceChildren(new Option('全部站点',''));
    for (const item of inventory) {
      const name = str(item.label) || str(item.domain) || str(item.siteId);
      const details = [str(item.domain) !== name ? str(item.domain) : '',str(item.engineId)].filter(Boolean);
      siteSelector.append(new Option(details.length ? name + ' · ' + details.join(' / ') : name, key(item)));
    }
    if (inventory.some(x => key(x) === selected)) siteSelector.value = selected;
    siteSelector.closest('.selector').hidden = !inventory.length;
  }
  function render(result) {
    const entries = list(result.entries).sort((a,b) => (dateMs(b.createdAt)||0) - (dateMs(a.createdAt)||0));
    const jobs = list(result.jobs);
    const ingest = entries.find(x => x.kind === 'data');
    const release = entries.find(x => x.kind === 'release');
    const pending = entries.find(x => results(x) === 'proposed');
    const anomaly = entries.find(x => problems.has(results(x)));
    $('highlights').replaceChildren(
      highlight('等待执行',pending,'暂无待执行任务'),
      highlight('最近采集',ingest,'暂无采集记录'),
      highlight('最近发版',release,'暂无发版记录'),
      highlight('最近异常',anomaly,'当前记录中未见异常',!!anomaly)
    );
    $('history').replaceChildren(...(entries.length ? entries.map(timelineItem) : [empty('当前范围内暂无优化、采集或发布记录。')]));
    $('jobs').replaceChildren(...(jobs.length ? jobs.map(jobItem) : [empty('暂无任务计划。')]));
    $('sections').hidden = false;
  }
  async function load() {
    // 示例里没有运营台账：直接画示例态，不发注定 403 的请求
    if (document.documentElement.dataset.demo === '1') { showError(403); return; }
    active?.abort(); const current = new AbortController(); active = current;
    const initial = requested;
    const chosen = initial || inventory.find(x => key(x) === siteSelector.value);
    const query = chosen ? '?' + new URLSearchParams({engineId:str(chosen.engineId),siteId:str(chosen.siteId)}) : '';
    $('reload').disabled = true; $('sections').hidden = true; $('error').hidden = true; notice('正在加载运营数据…');
    try {
      const response = await fetch('/api/ops/dashboard' + query,{signal:AbortSignal.any([current.signal,lifetime]),cache:'no-store',credentials:'same-origin',headers:{Accept:'application/json'}});
      const result = await response.json();
      if (current.signal.aborted || lifetime.aborted) return;
      if (!result || typeof result !== 'object' || Array.isArray(result)) throw Error();
      if (!response.ok && !['partial','not_configured'].includes(result.status)) throw Object.assign(Error(), { status: response.status });
      if (!chosen || initial) setSites(list(result.sites));
      if (initial && inventory.some(x => key(x) === key(initial))) {
        siteSelector.value = key(initial);
        requested = null;
      }
      if (result.status === 'error') showError();
      else { notice(noticeLabels.get(result.status) || ''); render(result); }
    } catch (e) {
      if (!current.signal.aborted && !lifetime.aborted) showError(e.status);
    } finally {
      if (active === current) $('reload').disabled = false;
    }
  }
  siteSelector.addEventListener('change', () => { requested = null; load(); });
  $('reload').addEventListener('click', load);
  lifetime.addEventListener('abort', () => active?.abort(), {once:true});
  load();
}
