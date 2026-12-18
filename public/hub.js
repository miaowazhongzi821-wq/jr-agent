/* 站点总表：GFS 访客和版本原生显示；独立数据源保留同页面路由入口。
   不嵌套文档，因此在反向代理禁止嵌入时依然可用。文件后半保留旧嵌入路由兼容助手。 */
'use strict';

// main：那一页的第一屏到哪个元素为止（按顺序找第一个有的）；h：还没量到时先占多高；more：折起来的部分有什么
const HUB_PARTS = [
  { key: 'pano', title: '这一周', sub: '各处的数和前 7 天比、要留意的事', href: (h) => `#/pano/${encodeURIComponent(h.domain)}`, main: ['.pv-watch', '.pv-pulse'], h: 560, more: '访客流向、AI 渠道、Google 和 Bing 对比、客服和项目、页面体检' },
  { key: 'orders', title: '订单', sub: (h) => (h.project ? `项目 ${h.project} 的单` : ''), href: (h) => `#/orders/${encodeURIComponent(h.project || h.domain)}`, main: ['.od-board'], h: 680, more: '流水：一单一张卡片，点开看来源、落地页、付款前做了什么' },
  { key: 'data', title: '数据', sub: (h) => `业务库 ${h.site}`, href: (h) => `#/data/${encodeURIComponent(h.site)}`, main: ['.dm-main'], h: 720, more: '疑点、模型用量、积分和订单、注册来源、模型可用性、失败、每天明细' },
  { key: 'traffic', title: '访客', sub: 'Plausible', href: (h) => `#/traffic/${encodeURIComponent(h.domain)}`, main: ['.ts-main'], h: 600, more: '来源、热门页面、地区、设备' },
  { key: 'ga4', title: 'GA4', sub: '', href: (h) => `#/ga4/${encodeURIComponent(h.domain)}`, main: ['.ga-row1'], h: 640, more: '国家/地区、首次来源、页面、城市、事件、设备、新老用户' },
  { key: 'gsc', title: 'Google 搜索', sub: 'GSC', href: (h) => `#/gsc/${encodeURIComponent(h.domain)}`, main: ['.gs-main'], h: 620, more: '查询词、网页、国家/地区、设备、日期' },
  { key: 'bing', title: 'Bing 搜索', sub: '', href: (h) => `#/bing/${encodeURIComponent(h.domain)}`, main: ['.bg-perf'], h: 640, more: '关键词、网页' },
  { key: 'works', title: '作品', sub: '用户最近生成的', href: (h) => `#/works/${encodeURIComponent(h.site)}`, main: ['.wk-day .wk-w', '.wk-day'], h: 760, more: '更早的作品，按类型、模型、日期筛，点开看大图和提示词' },
];
const HUB_EXT = '<svg class="hub-ext" viewBox="0 0 12 12" aria-hidden="true"><path d="M4.5 2.5h5v5M9.5 2.5 3 9"/></svg>';

const HUB = { domain: null, info: null, seq: 0, sites: null };
const hubPart = (key) => HUB_PARTS.find((p) => p.key === key);
const hubSec = (key) => document.querySelector(`.hub-sec[data-hub="${key}"]`);

// ---------- 外面：总表这一页 ----------

function hubShell(domain) {
  return `<div class="hub" data-domain="${esc(domain)}">
    <a class="ts-home" href="#/overview" title="回到总览：所有站一张表">${DM_MARK}<span><b>inf-agent</b><small>${chev(-1)}总览</small></span></a>
    <header class="ts-top hub-top">
      <div class="ts-who">
        <div class="ts-dd">
          <button class="ts-site" data-hub-sites aria-haspopup="true" aria-expanded="false" title="换一个站">${tvIcon(domain)}<b>${esc(domain)}</b>${TS_ICONS.down}</button>
          <div class="ts-menu ts-sites hub-sites" data-hub-menu hidden></div>
        </div>
        <h1 class="dm-h">总表</h1>
        <span class="dm-sub pv-sub hub-sub"></span>
      </div>
      <div class="ts-ctrl">${tvHideBtn()}</div>
      <nav class="hub-nav" aria-label="跳到"></nav>
    </header>
    <div class="hub-body"><div class="ts-wait">正在看这个站接了哪几样…</div></div>
  </div>`;
}

function hubStop() {
  document.documentElement.classList.remove('hub-lock');
}

async function renderHub(domain) {
  state.route = { name: 'site', arg: domain };
  setTab('overview');
  const seq = ++HUB.seq;
  hubStop();
  HUB.domain = domain;
  HUB.info = null;
  view.innerHTML = hubShell(domain);
  tvIconBind();
  scrollTo({ top: 0 });
  const root = $('.hub');
  const body = $('.hub-body', root);
  const exactHash = location.hash;
  const hashQuery = new URLSearchParams(exactHash.split('?')[1] || '');
  const params = new URLSearchParams({ domain });
  const scoped = hashQuery.has('gfsEngine') || hashQuery.has('gfsSite');
  if (scoped) {
    params.set('engineId', hashQuery.get('gfsEngine') ?? '');
    params.set('siteId', hashQuery.get('gfsSite') ?? '');
  }
  const html = document.documentElement;
  const current = () => root.isConnected && seq === HUB.seq && location.hash === exactHash &&
    state.route?.name === 'site' && state.route.arg === domain;
  let controller, loaded = false;
  const lifecycle = new MutationObserver(sync);
  function sync() {
    const menu = $('[data-hub-menu]',root);
    if (!current()) { controller?.abort(); menu?.gfsReadController?.abort(); lifecycle.disconnect(); return; }
    if (html.classList.contains('pv-on')) {
      menu?.gfsReadController?.abort();
      menu.hidden = true;
      menu.replaceChildren();
      $('[data-hub-sites]',root).setAttribute('aria-expanded','false');
    }
    if (scoped && html.classList.contains('pv-on')) {
      controller?.abort();
      controller = undefined;
      HUB.info = null;
      loaded = false;
      $('.hub-sub',root).replaceChildren();
      $('.hub-nav',root).replaceChildren();
      body.innerHTML = '<p class="pj-note">展示模式已开启。关闭后可查看这个 GFS 站点。</p>';
      return;
    }
    if (!controller && !loaded) void load();
  }
  async function load() {
    const next = new AbortController();
    controller = next;
    body.innerHTML = '<div class="ts-wait">正在看这个站接了哪几样…</div>';
    try {
      const response = await fetch('/api/site/hub?' + params, { credentials:'same-origin', cache:'no-store',
        signal:next.signal, headers:{Accept:'application/json'} });
      const info = await response.json();
      if (!current() || next.signal.aborted) return;
      if (!response.ok || !info || typeof info !== 'object' ||
          (scoped && (info.gfs?.engineId !== params.get('engineId') || info.gfs?.siteId !== params.get('siteId')))) throw Error();
      HUB.info = info;
      loaded = true;
      hubPaint();
    } catch {
      if (!current() || next.signal.aborted) return;
      body.innerHTML = '<div class="empty"><b>打不开这个站</b>请核对访问权限或重试。 <button type="button" class="text-btn">重试</button></div>';
      $('button',body).addEventListener('click', () => { if (current() && !controller) sync(); });
    } finally { if (controller === next) controller = undefined; }
  }
  lifecycle.observe(view, { childList:true });
  lifecycle.observe(html, { attributes:true, attributeFilter:['class'] });
  sync();
}

function hubPaint() {
  const h = HUB.info;
  const root = $('.hub');
  if (!h || !root) return;
  const sharedDomain = h.gfsRemoteAmbiguous === true;
  $('.hub-sub', root).innerHTML = sharedDomain ? '' : [
    h.status === 'paused' && '<span class="pv-paused">暂停了</span>',
    h.tag_line?.length && `<span class="pv-tags">${h.tag_line.map((x) => `<i>${esc(x)}</i>`).join('')}</span>`,
    h.project && `项目 <a href="#/projects/${encodeURIComponent(h.project)}" title="这个项目的待办、记录、提交">${esc(h.project)}</a>`,
    h.site && `<a href="#/users/${encodeURIComponent(h.domain)}" title="谁注册了、剩多少积分、付没付钱，每次付款成没成功">注册用户和付款记录</a>`,
    `<a href="#/audit" title="这个站该有的样子，逐项核对">审查清单</a>`,
  ].filter(Boolean).join(' · ');
  const on = (p) => p.key === 'pano' || (h.parts?.[p.key]?.on !== false && !h.parts?.[p.key]?.hidden);
  const parts = sharedDomain ? [] : HUB_PARTS.filter(on);
  const off = sharedDomain ? [] : HUB_PARTS.filter((p) => !on(p) && !h.parts?.[p.key]?.hidden);
  const gfsTab = h.gfs ? '<button type="button" class="gfs-project-private" data-hub-gfs-go>GFS 访客与版本</button>' : '';
  $('.hub-nav', root).innerHTML = gfsTab + parts.map((p) => `<button type="button" data-hub-go="${p.key}">${esc(p.title)}</button>`).join('');
  $('.hub-body', root).innerHTML = hubPrioritiesHtml(h) + hubTaskHtml(h) + hubStatusHtml(h) + (h.gfs ? `<section class="hub-sec gfs-project-private" data-hub="gfs-native" aria-label="GFS 访客与版本">
    <div class="hub-sh"><h2>GFS 访客与版本<small>PVUV · ${esc(h.gfs.engineLabel || 'GFS 引擎')}</small></h2>
      <span class="hub-acts"><label>时间 <select aria-label="GFS 统计时间范围" data-hub-gfs-period><option value="7d">最近 7 天</option><option value="30d">最近 30 天</option></select></label></span></div>
    <div class="kb-list" data-hub-gfs-data></div></section>` : '') + parts.map((p) => hubSecHtml(p, h)).join('')
    + (off.length ? `<p class="pv-none hub-none"><b>没接的</b>${off.map((p) => `<span>${esc(p.title)}：${esc(h.parts[p.key].why || '没接')}</span>`).join('')}</p>` : '')
    + (sharedDomain ? '<p class="pj-note hub-foot">此域名对应多个站点。这里只显示已选 GFS 站点的数据，不把同域数据源归给它。</p>' : '<p class="pj-note hub-foot">各数据源口径独立。点击「打开」进入对应页面查看数据、筛选和明细。</p>');
  hubMountTask(root, h);
  if (h.gfs) hubMountGfs(root, h.gfs, h);
}

// These prompts are based on saved outcomes only, never on inferred traffic or rankings.
function hubPriorityItems(h, gfsRead = null, now = Date.now()) {
  const items = [];
  const push = (rank,title,evidence,label,href) => items.push({rank,title,evidence,label,href});
  const day = value => {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}(?:$|T)/.test(value)) return null;
    const time = Date.parse(value);
    return Number.isFinite(time) ? value.slice(0,10) : null;
  };
  const moment = value => day(value) && value.includes('T') ? new Date(value).toLocaleString('zh-CN',{hour12:false,month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'}) : day(value);
  if (gfsRead) {
    const checked = moment(gfsRead.at);
    const detail = [gfsRead.period === '30d' ? '最近 30 天' : '最近 7 天', checked && `页面读取 ${checked}（本地时间）`].filter(Boolean).join(' · ');
    if (gfsRead.state === 'unavailable') push(2,'重试 GFS 访客读取',detail + '，暂未取得数据，不计为 0。','重新读取');
    if (gfsRead.state === 'empty') push(6,'检查 GFS 访客统计',detail + '，没有返回可用指标，不计为 0。','查看访客统计');
  }
  if (!h.gfsRemoteAmbiguous) for (const [source,title,maxAge] of [['gsc','Google 搜索',7],['bing','Bing 搜索',14]]) {
    const ev = h.search?.[source];
    if (!ev || ev.stage === 'demo') continue;
    const archived = day(ev.latest_data_date), checked = moment(ev.checked_at);
    const archiveRoute = `#/${source}/${encodeURIComponent(h.domain)}`;
    const connect = '#/connect?' + new URLSearchParams({to:source});
    const facts = [checked && `最近检查 ${checked}（本地时间）`, archived && `归档截至 ${archived}`].filter(Boolean).join(' · ');
    const explain = text => facts ? `${text} · ${facts}` : text;
    if (ev.stage === 'authorization_failed') push(0,`修复${title}授权`,explain('最近一次授权未通过。'),'检查连接',connect);
    else if (ev.stage === 'sync_failed' || ev.stage === 'check_failed') push(1,`排查${title}失败`,explain(ev.stage === 'sync_failed'?'最近同步未成功。':'最近连接检查未成功。'),'检查连接',connect);
    else if (ev.stage === 'unmatched') push(2,`核对${title}站点匹配`,explain('站点尚未匹配，不能归属搜索数据。'),'检查站点匹配',connect);
    else if (archived && Date.parse(archived+'T00:00:00Z') < Math.floor(now/864e5)*864e5 - maxAge*864e5) {
      push(3,`复核${title}归档更新`,`归档截至 ${archived}，距今超过 ${maxAge} 天。不是实时搜索排名。`,'打开此站归档',archiveRoute);
    } else if (ev.stage === 'not_configured') {
      push(5,`按需连接${title}`,explain('未配置独立同步凭据。'),'打开连接设置',connect);
    } else if (ev.stage === 'waiting_archive' && !archived) {
      push(6,`核对${title}首批归档`,explain('还没有可读归档，不代表搜索量为 0。'),'检查同步状态',connect);
    }
  }
  const collection = h.ops?.registered && h.gfs && h.ops.latestCollection;
  if (collection?.result === 'blocked') {
    const date = moment(collection.at);
    const link = '#/todos?' + new URLSearchParams({section:'ops',engineId:h.gfs.engineId,siteId:h.gfs.siteId});
    push(2,'查看最近受阻的采集',date ? `运营记录：${date} UTC` : '运营记录显示受阻，未返回时间。','打开此站运营记录',link);
  }
  return items.sort((a,b) => a.rank-b.rank).slice(0,3);
}
function hubPrioritiesPaint(node, h, gfsRead) {
  const items = hubPriorityItems(h,gfsRead);
  node.innerHTML = items.length ? `<ul>${items.map(item => `<li><b>${esc(item.title)}</b><span>${esc(item.evidence)} · ${item.href
    ? `<a href="${esc(item.href)}">${esc(item.label)}</a>`
    : `<button type="button" class="text-btn" data-hub-priority-action="${item.rank === 2 ? 'retry' : 'pvuv'}">${esc(item.label)}</button>`}</span></li>`).join('')}</ul>`
    : '<p class="pj-note">现有记录没有足够证据提示优先事项。可在下方查看数据状态或直接记下一件事。</p>';
}
function hubPrioritiesHtml(h) {
  const root = document.createElement('div');
  hubPrioritiesPaint(root,h);
  return `<section class="hub-sec hub-status ${h.gfs ? 'gfs-project-private' : ''}" aria-label="优先事项">
    <div class="hub-sh"><h2>优先事项</h2></div><div data-hub-priorities>${root.innerHTML}</div></section>`;
}

function hubStatusHtml(h) {
  const labels = { not_configured:'未配置独立同步凭证', authorization_failed:'授权失败', sync_failed:'最近一次同步失败',
    check_failed:'最近连接检查失败', unmatched:'尚未匹配到站点', waiting_archive:'等待首批数据',
    archive_only:'有本地归档，实时授权及同步未确认', unverified:'尚未验证数据接入', demo:'示例数据' };
  const hasGfs = Boolean(h.gfs);
  const row = (name, source) => {
    const ev = h.search?.[source];
    const ambiguous = h.gfsRemoteAmbiguous;
    const href = ambiguous ? '' : ev?.latest_data_date || h.parts?.[source]?.on === true
      ? `#/${source}/${encodeURIComponent(h.domain)}` : `#/connect?to=${source}`;
    return `<li><b>${href ? `<a href="${href}">${name}</a>` : name}</b>
      <span>${esc(ambiguous ? '同域有多个站，不混用归档' : labels[ev?.stage] || '尚未验证')}${ev?.latest_data_date ? ` · 归档截至 ${esc(ev.latest_data_date)}` : ''}</span></li>`;
  };
  let ops = '';
  if (h.ops?.registered && h.gfs) {
    const link = '#/todos?' + new URLSearchParams({section:'ops', engineId:h.gfs.engineId, siteId:h.gfs.siteId});
    const record = h.ops.latestCollection;
    const result = {done:'完成',blocked:'受阻'}[record?.result];
    ops = `<li><b><a href="${link}">运营记录</a></b><span>${result ? `最近采集：${result} · ${esc(String(record.at).slice(0, 10))} UTC` : '没有采集记录'} </span></li>`;
  }
  return `<section class="hub-sec hub-status ${hasGfs ? 'gfs-project-private' : ''}" aria-label="数据和发版状态">
    <div class="hub-sh"><h2>数据和发版状态</h2></div>
    <ul>${hasGfs ? '<li><b><button type="button" class="text-btn" data-hub-status-go="pvuv">PVUV 访问数据</button></b><span data-hub-status-pvuv>正在核对</span></li><li><b><button type="button" class="text-btn" data-hub-status-go="release">GFS 上线版本</button></b><span data-hub-status-release>正在核对</span></li>' : ''}
    ${row('Google 搜索', 'gsc')}${row('Bing 搜索', 'bing')}${ops}</ul>
  </section>`;
}

function hubTaskHtml(h) {
  if (h.demo) return '';
  const label = h.gfs ? `${h.domain} · ${h.gfs.engineLabel || h.gfs.engineId}` : h.domain;
  return `<section class="hub-sec hub-task ${h.gfs ? 'gfs-project-private' : ''}" aria-label="记下一件事">
    <div class="hub-sh"><h2>记下一件事</h2><small>${esc(label)}</small></div>
    <form data-hub-task>
      <label class="hub-task-field">待办内容<input name="title" required maxlength="180" placeholder="例如：核对首页的搜索点击"></label>
      <button type="submit" class="btn small">保存到待办</button>
    </form>
    <p class="pj-note" data-hub-task-result role="status" aria-live="polite">只保存到 inf-agent，不会调用 AI 或改动网站。</p>
  </section>`;
}

function hubMountTask(root, h) {
  const form = $('[data-hub-task]', root);
  if (!form) return;
  const field = form.elements.title, button = $('button', form), message = $('[data-hub-task-result]', root);
  let saving = false, requestId, submitted;
  const makeId = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join('');
  const allowed = () => root.isConnected && HUB.info === h &&
    (!h.gfs || !document.documentElement.classList.contains('pv-on'));
  form.addEventListener('submit', async e => {
    e.preventDefault();
    if (saving || !allowed()) return;
    const title = field.value.trim();
    if (!title) { message.textContent = '请写下待办内容。'; field.focus(); return; }
    if (!requestId || title !== submitted) { requestId = makeId(); submitted = title; }
    saving = true;
    button.disabled = true;
    field.readOnly = true;
    message.textContent = '正在保存…';
    try {
      const args = { domain: h.domain, ...(h.gfs && { engineId: h.gfs.engineId, siteId: h.gfs.siteId }), title, requestId };
      const data = await api('/api/site/task', { method: 'POST', body: args });
      if (!/^T-\d{4,}$/.test(data.id) || data.site?.engineId !== args.engineId || data.site?.siteId !== args.siteId ||
          (data.site?.domain || '').replace(/^www\./, '') !== h.domain.replace(/^www\./, '')) throw Error('未确认保存，请重试。');
      requestId = null;
      if (!allowed()) return;
      field.value = '';
      const link = document.createElement('a');
      link.href = '#/todos?' + new URLSearchParams({ task: data.id });
      link.textContent = '打开这件待办';
      message.replaceChildren('已保存 · ', link);
    } catch (err) {
      if (allowed()) message.textContent = err?.status < 500 ? err.message : '未确认保存。内容已保留，可以重试。';
    } finally {
      saving = false;
      field.readOnly = false;
      button.disabled = false;
    }
  });
}

function hubMountGfs(root, gfs, hub) {
  const node = $('[data-hub-gfs-data]', root);
  const period = $('[data-hub-gfs-period]', root);
  const section = node.closest('[data-hub="gfs-native"]');
  const html = document.documentElement;
  let request;
  const pvuvStatus = $('[data-hub-status-pvuv]', root);
  const releaseStatus = $('[data-hub-status-release]', root);
  const showStatus = (t, r) => { pvuvStatus.textContent = t; releaseStatus.textContent = r; };
  for (const b of root.querySelectorAll('[data-hub-status-go]')) b.addEventListener('click', () => {
    const target = section.querySelector('[data-hub-jump="' + b.dataset.hubStatusGo + '"]') || section;
    target.scrollIntoView({ block: 'center' });
  });
  const priority = $('[data-hub-priorities]',root);
  const allowed = () => root.isConnected && !html.classList.contains('pv-on');
  priority.addEventListener('click', e => {
    const action = e.target.closest('[data-hub-priority-action]')?.dataset.hubPriorityAction;
    if (!allowed()) return;
    if (action === 'retry') sync(true);
    if (action === 'pvuv') section.scrollIntoView({block:'center'});
  });
  function clear() {
    request?.abort();
    request = null;
    node.replaceChildren();
  }
  async function sync(force = false) {
    if (!root.isConnected) { clear(); lifecycle.disconnect(); return; }
    if (!allowed()) { clear(); return; }
    if (!force && request) return;
    clear();
    const next = new AbortController();
    request = next;
    hubPrioritiesPaint(priority,hub);
    showStatus('正在核对', '正在核对');
    node.innerHTML = '<p class="pj-hidden" role="status">正在读取 GFS 的访问数据和发布版本…</p>';
    const params = new URLSearchParams({ id: gfs.siteId, engineId: gfs.engineId, period: period.value });
    try {
      const response = await fetch('/api/gfs/portfolio/site?' + params, { signal: next.signal, cache: 'no-store', credentials: 'same-origin', headers: { Accept: 'application/json' } });
      const data = await response.json();
      if (!allowed() || next.signal.aborted) return;
      if (data.reason === 'gfs_authorization_failed') {
        showStatus('GFS 授权被拒', '无法核对');
        node.innerHTML = '<p class="pj-hidden" role="status">GFS 拒绝读取凭据，本次没有读取到 PVUV。<a href="#/settings?section=workspace">核对 GFS 连接</a></p>';
        return;
      }
      if (!response.ok || data.status === 'error' || data.site?.id !== gfs.siteId ||
          data.site?.engineId !== gfs.engineId) throw Error();
      const t = data.pvuv, r = data.release;
      const n = (v) => Number.isSafeInteger(v) && v >= 0 ? tvN(pjNum(v)) : '—';
      const iso = (v) => typeof v === 'string' && Number.isFinite(Date.parse(v)) ? esc(v.slice(0, 10)) : '';
      const live = r?.status === 'ready' && Number.isSafeInteger(r.liveVersion) ? r.liveVersion : null;
      const usable = t?.status === 'ready' && ['pv','uv','uvClean','sessions'].some(k => Number.isSafeInteger(t[k]) && t[k] >= 0);
      const readState = usable ? 'ready' : t?.status === 'ready' || t?.reason === 'pvuv_metrics_unavailable' ? 'empty' : 'unavailable';
      hubPrioritiesPaint(priority,hub,{state:readState,period:period.value,at:new Date().toISOString()});
      showStatus(t?.status === 'ready' && Number.isSafeInteger(t.pv) ? '有返回当前窗口数据' : '当前窗口数据未读到',
        live === null ? '未读到上线版本' : `v${live}`);
      const history = Array.isArray(r?.history) ? r.history.filter((x) => Number.isSafeInteger(x.version)) : [];
      node.innerHTML = `<div class="pj-lrow">
        <div data-hub-jump="pvuv"><b>PVUV 访问统计</b><span>${t?.status === 'ready' ? `浏览 ${n(t.pv)} · 访客 ${n(t.uv)} · 干净访客 ${n(t.uvClean)} · 会话 ${n(t.sessions)}` : t?.reason === 'pvuv_domain_not_registered' ? '当前域名没登记到 PVUV，流量可能未计入，不当作 0。' : t?.reason === 'gfs_site_scope_unconfirmed' ? '无法确认引擎和站点的匹配，不混用其他站的数据。' : '这个窗口的 PVUV 数据未读到。'}${t?.historyQualityNotice ? ' · 历史统计可能不完整。' : ''}</span></div>
        <div data-hub-jump="release"><b>已发布版本</b><span>${live === null ? '未读到发布版本' : `v${esc(live)}${iso(r.releaseCreatedAt) ? ` · ${iso(r.releaseCreatedAt)} UTC` : ''}`}</span></div>
      </div>
      ${history.length ? `<details><summary class="pj-hidden">最近 ${history.length} 条版本记录</summary>${history.map((v) => `<div class="pj-lrow"><div><b>v${esc(v.version)}${v.version === live ? ' · 线上版本' : ''}</b><span>${iso(v.createdAt) ? `${iso(v.createdAt)} UTC` : '未返回时间'}</span></div></div>`).join('')}</details>` : ''}
      <p class="pj-hidden">PVUV 是 GFS 访问数据，不是 Plausible、GA4 或搜索点击。缺失值不按 0 计算。</p>`;
    } catch {
      if (!allowed() || next.signal.aborted) return;
      hubPrioritiesPaint(priority,hub,{state:'unavailable',period:period.value,at:new Date().toISOString()});
      showStatus('暂时读不到', '暂时读不到');
      node.innerHTML = '<p class="pj-hidden" role="status">GFS 访问与版本暂时读不到，其他已连接的数据源不受影响。 <button class="text-btn" type="button">重试</button></p>';
      $('button', node).addEventListener('click', () => sync(true));
    }
  }
  const lifecycle = new MutationObserver(() => sync());
  lifecycle.observe(html, { attributes: true, attributeFilter: ['class'] });
  lifecycle.observe(view, { childList: true });
  period.addEventListener('change', () => sync(true));
  $('[data-hub-gfs-go]', root)?.addEventListener('click', () => section.scrollIntoView({ block: 'start' }));
  sync();
}

function hubSecHtml(p, h) {
  const sub = typeof p.sub === 'function' ? p.sub(h) : p.sub;
  const unconfirmed = p.key !== 'pano' && h.parts?.[p.key]?.on !== true;
  return `<section class="hub-sec" data-hub="${p.key}" aria-label="${esc(p.title)}">
    <div class="hub-sh">
      <h2>${esc(p.title)}${sub ? `<small>${esc(sub)}</small>` : ''}</h2>
      <span class="hub-acts"><a class="text-btn" href="${p.href(h)}" aria-label="打开${esc(p.title)}">打开${HUB_EXT}</a></span>
    </div>
    <p class="pj-note hub-source-note">${unconfirmed ? '连接状态未确认。' : ''}${esc(p.more)}</p>
  </section>`;
}

// A domain is not a GFS site identity. Native overview rows can omit or
// collapse shared domains, so a scoped switcher uses the same saved selection
// and fresh inventory intersection as Projects; no per-site detail fan-out.
async function hubSitesMenu(menu) {
  const url=location.hash, seq=HUB.seq, query=new URLSearchParams(url.split('?')[1] || '');
  menu.gfsReadController?.abort();
  const controller=new AbortController();
  menu.gfsReadController=controller;
  const current=()=>!controller.signal.aborted && menu.isConnected && !menu.hidden && url===location.hash && seq===HUB.seq;
  const masked=()=>document.documentElement.classList.contains('pv-on');
  const fallback='<a href="#/projects">返回项目列表选择站点</a>';
  const scoped=query.has('gfsEngine') || query.has('gfsSite');
  const g=HUB.info?.gfs;
  if (masked()) {menu.innerHTML=fallback;return;}
  menu.innerHTML='<div class="ts-mnote">正在读取站点…</div>';
  const read=async path=>{
    const res=await fetch(path,{signal:controller.signal,cache:'no-store',credentials:'same-origin',headers:{Accept:'application/json'}});
    if (!current() || masked() || !res.ok) throw Error();
    return res.json();
  };
  const exact=(s)=>s?.gfs && /^eng_[\w-]{1,100}$/.test(s.gfs.engineId) && /^s_[\w-]{1,100}$/.test(s.gfs.siteId);
  const draw=(domain,href,title,note,selected)=>`<a href="${esc(href)}"${selected?' aria-current="page"':''}>${tvIcon(domain)}<span>${esc(title)}</span>${note?`<small>${esc(note)}</small>`:''}</a>`;
  try {
    let links=[];
    if (scoped || g) {
      const settings=await read('/api/workspace/settings');
      if (!current() || masked()) return;
      if (selectedGfsProjects(settings,null).unavailable) {
        const portfolio=await read('/api/gfs/portfolio');
        if (!current() || masked()) return;
        const {rows}=selectedGfsProjects(settings,portfolio);
        links=rows.filter(s=>s.domain).sort((a,b)=>a.label.localeCompare(b.label,'zh-CN')).map(s=>
          draw(s.domain,pjGfsHref(s),s.label,`${s.engineLabel} · ${s.domain}`,s.engineId===g?.engineId && s.siteId===g?.siteId && s.domain===HUB.domain));
      }
    } else {
      const {sites}=await read('/api/overview/sites');
      if (!current() || masked()) return;
      const safe=(Array.isArray(sites)?sites:[]).filter(s=>typeof s?.domain==='string' && /^(?:[a-z0-9-]+\.)+[a-z0-9-]+$/i.test(s.domain));
      const counts=new Map();for(const s of safe)counts.set(s.domain,(counts.get(s.domain)||0)+1);
      for(const s of safe.sort((a,b)=>a.domain.localeCompare(b.domain))) {
        if (exact(s)) links.push(draw(s.domain,pjGfsHref({...s.gfs,domain:s.domain}),s.gfs.name || s.domain,s.gfs.engineLabel,false));
        else if (!s.gfs && !s.gfsOnly && s.gfsRemoteAmbiguous!==true && counts.get(s.domain)===1) links.push(draw(s.domain,'#/site/'+encodeURIComponent(s.domain),s.domain,s.project,s.domain===HUB.domain));
      }
    }
    if (!current() || masked()) return;
    menu.innerHTML=links.join('')+fallback;
    tvIconBind(menu);
  } catch {
    if (current()) menu.innerHTML=(masked() ? '' : '<div class="ts-mnote">站点身份暂未核实。</div>')+fallback;
  }
}

document.addEventListener('click', (ev) => {
  const root = ev.target.closest?.('.hub');
  const menu = $('[data-hub-menu]');
  if (menu && !menu.hidden && !ev.target.closest('[data-hub-menu], [data-hub-sites]')) {
    menu.hidden = true;
    $('[data-hub-sites]')?.setAttribute('aria-expanded', 'false');
  }
  if (!root) return;
  const sites = ev.target.closest('[data-hub-sites]');
  if (sites) {
    const open = menu.hidden;
    menu.hidden = !open;
    sites.setAttribute('aria-expanded', String(open));
    if (open) hubSitesMenu(menu);
    return;
  }
  if (ev.target.closest('[data-hub-menu] a')) {
    menu.hidden = true;
    return;
  }
  const go = ev.target.closest('[data-hub-go]');
  if (go) {
    const sec = hubSec(go.dataset.hubGo);
    if (!sec) return;
    sec.scrollIntoView({ block: 'start', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  }
});

document.addEventListener('keydown', (ev) => {
  if (ev.key !== 'Escape') return;
  const menu = $('[data-hub-menu]');
  if (menu && !menu.hidden) {
    menu.hidden = true;
    $('[data-hub-sites]')?.focus();
  }
});

// ---------- 里面：嵌在总表里的那一页 ----------

const HUB_E = { base: null, hash: '' };
const hubPost = (m) => parent.postMessage({ jrEmbed: EMBED, ...m }, location.origin);
const hubLeaving = (r) => Boolean(HUB_E.base) && (r.name !== HUB_E.base.name || (r.arg || '') !== (HUB_E.base.arg || ''));

/** navigate() 先问这里：换到别的页（名字或站点不同）就交给外面开，这里退回原来的地址，不画 */
function hubEmbedLeave(r) {
  if (!HUB_E.base) HUB_E.base = { name: r.name, arg: r.arg };
  if (!hubLeaving(r)) {
    HUB_E.hash = location.hash;
    return false;
  }
  hubPost({ type: 'go', hash: location.hash });
  history.replaceState(null, '', HUB_E.hash);
  return true;
}

function hubEmbedMeasure() {
  const y = scrollY;
  const full = Math.ceil(view.getBoundingClientRect().bottom + y);
  let main = 0;
  for (const sel of hubPart(EMBED)?.main || []) {
    const el = document.querySelector(sel);
    if (!el || el.offsetHeight < 40) continue;
    if (!el.querySelector('.ts-wait, .gs-wait')) main = Math.ceil(el.getBoundingClientRect().bottom + y + 14);
    break;
  }
  return { full, main };
}

function hubEmbedInit() {
  // 这一页在外面是整页高、自己不滚。scrollIntoView 和 focus 会顺着把外面的框和整页一起带着滚，拦下来：
  // 跳到某一节的（block: 'start'，比如点柱子跳到那天的流水）交给外面滚；只是让东西露在眼前的，不用管
  Element.prototype.scrollIntoView = function (o) {
    if (o?.block !== 'start') return;
    hubPost({ type: 'reveal', y: this.getBoundingClientRect().top + scrollY });
  };
  const focus = HTMLElement.prototype.focus;
  HTMLElement.prototype.focus = function (o) {
    return focus.call(this, { ...(o && typeof o === 'object' ? o : {}), preventScroll: true });
  };
  // 量高度：内容变了就量一次（不用 requestAnimationFrame：不在眼前的 iframe 可能不给）
  let last = '';
  let t = 0;
  const report = () => {
    t = 0;
    const m = hubEmbedMeasure();
    const k = `${m.full}/${m.main}`;
    if (k === last) return;
    last = k;
    hubPost({ type: 'size', ...m });
  };
  const soon = () => {
    t ||= setTimeout(report, 60);
  };
  new ResizeObserver(soon).observe(view);
  new MutationObserver(soon).observe(view, { childList: true, subtree: true });
  // 抽屉、大图、详情弹窗开着没有
  let ov = false;
  const ovCheck = () => {
    const on = Boolean(document.querySelector('#drawer.on, .ts-modal, .wk-lb'));
    if (on === ov) return;
    ov = on;
    hubPost({ type: 'overlay', on });
  };
  new MutationObserver(ovCheck).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
  // 去别的页的链接交给外面开（点之前就拦下，不留一条历史）
  document.addEventListener('click', (ev) => {
    const a = ev.target.closest?.('a[href^="#/"]');
    if (!a || a.target === '_blank') return;
    const hash = a.getAttribute('href');
    const raw = hash.replace(/^#\/?/, '').split('?')[0];
    const seg = raw.split('/').filter(Boolean).map((s) => {
      try {
        return decodeURIComponent(s);
      } catch {
        return s;
      }
    });
    if (!hubLeaving({ name: seg[0] || 'home', arg: seg[1] })) return;
    ev.preventDefault();
    ev.stopPropagation();
    hubPost({ type: 'go', hash });
  }, true);
  addEventListener('message', (ev) => {
    if (ev.source !== parent || ev.origin !== location.origin || ev.data?.jrHub !== 'scroll') return;
    scrollTo(0, Number(ev.data.y) || 0);
  });
  // 外面拨了隐藏人数、换了深浅色，这里跟着变
  addEventListener('storage', (ev) => {
    if (ev.key === 'jot.tvHide') {
      const on = ev.newValue === '1';
      document.documentElement.classList.toggle('tv-hide', on);
      document.querySelectorAll('[data-tv-title]').forEach((el) => (on ? el.removeAttribute('title') : el.setAttribute('title', el.dataset.tvTitle)));
    } else if (ev.key === THEME_KEY) applyTheme(ev.newValue);
  });
}
