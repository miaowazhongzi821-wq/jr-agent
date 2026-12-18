// 总览：#/overview（主导航第二项）。所有站一张总表，一个站一行，最上面一行是全部加起来。点一行进这个站的总表（hub.js）。
// 只显示已配置的数据源的列（服务端在 /api/overview/sites 的 parts 里判好）：没接的 Plausible / GA4 / 业务库等
// 不占列、不拉数、不报错。列序按重要性：访客（GFS 优先）→ 搜索 → 待办 → 业务 → 外链 → 客服。
// 先拿站点名单画出空表，各数据源分开读（/api/overview/part?src=），哪路先回来先填哪几列，慢的不拖别的列；
// 读不到的那几列写“读不到”，指上去看原因。人数随“隐藏人数”藏起来，涨跌照常显示。
// 页面从上到下：页头一句话（只写数）→ 一排指标格（全部加起来，和表里“全部”那行同一套算法；点一格按那列排）→ 表格放在圆角面板里 → 数据说明。
// 站多时（默认按访客/搜索排）表里分“有访客或搜索点击 / 暂无数据”两组，表头钉住，汇总行在最上面。

const OV = { sites: null, parts: {}, enabled: null, seq: 0, fresh: false, showPaused: false,
  range: (() => { try { return ['24h','7d','30d'].includes(localStorage.getItem('jot.ovRange')) ? localStorage.getItem('jot.ovRange') : '24h'; } catch { return '24h'; } })() };
const OV_RANGE_CN = { '24h': '24 小时', '7d': '7 天', '30d': '一个月' };
const OV_PARTS = ['gsc', 'bing', 'links', 'mail', 'project', 'biz', 'traffic', 'gfs', 'ga4']; // 本机的先读，联网的后读

const ovPair = (p) => (p ? [p.now, p.prev] : [null, null]);
// 日均访客：用 7 天的合计除，不用取整过的日均，这样涨跌和项目页、流量页是同一个百分比；写出来时再取整
const ovDaily = (r) => (r.visitors_days ? ovPair(r.visitors_days).map((v) => (v === null || v === undefined ? null : v / 7)) : ovPair(r.visitors));
/**
 * 每列：part 是哪一路数据，get 给出 [这一段, 前一段]（前一段是 null 不写涨跌），text 换个写法（外链写“收录 / 已发”），
 * sub 是第二行的小字（不写涨跌的列用它），tip 是指上去的说明。inv：越少越好（待回邮件、待办）
 */
const OV_COLS = [
  { key: 'signups', part: 'biz', group: 'biz', label: '注册', get: (r) => ovPair(r.signups), tip: (r) => (r.today?.signups != null ? `今天到现在 ${pjNum(r.today.signups)} 个（UTC）` : '') },
  { key: 'gens', part: 'biz', group: 'biz', label: '成功生成', get: (r) => ovPair(r.generations), tip: (r) => [r.success?.now != null && `成功率 ${pjPct(r.success.now)}`, r.active?.now != null && `日均活跃用户 ${pjNum(r.active.now)}`].filter(Boolean).join('，') },
  { key: 'paid', part: 'biz', group: 'biz', label: '已付订单', get: (r) => ovPair(r.paid), tip: (r) => (r.today?.paid != null ? `今天到现在 ${pjNum(r.today.paid)} 单（UTC）` : '') },
  { key: 'visitors', part: 'traffic', group: 'visit', label: 'Plausible', hint: '日均访客', get: ovDaily, tip: (r) => [r.top && `最多来自 ${r.top.name}（${pjPct(r.top.share)}）`, r.bounce?.now != null && `跳出率 ${pjPct(r.bounce.now)}`, r.today != null && `今天到现在 ${pjNum(r.today)} 人`].filter(Boolean).join('，') },
  { key: 'gfs', part: 'gfs', group: 'visit', label: 'GFS', hint: '访客 UV', get: (r) => ovPair(r.uv), sub: (r) => (r.pv?.now != null ? `PV ${pjNum(r.pv.now)}` : ''), tip: (r) => [r.pv?.now != null && `浏览 PV ${pjNum(r.pv.now)}`, r.uv_clean != null && `过滤后访客 ${pjNum(r.uv_clean)}`, r.sessions != null && `会话 ${pjNum(r.sessions)}`].filter(Boolean).join('，') },
  { key: 'ga4', part: 'ga4', group: 'visit', label: 'GA4', hint: '活跃用户', get: (r) => ovPair(r.users), tip: (r) => [r.new_users && `新用户 ${pjNum(r.new_users.now)}`, r.sessions && `会话 ${pjNum(r.sessions.now)}`].filter(Boolean).join('，') },
  { key: 'gsc', part: 'gsc', group: 'search', label: 'Google', hint: '点击', get: (r) => ovPair(r.clicks), tip: (r) => [r.impressions && `展示 ${pjNum(r.impressions.now)}`, r.position?.now != null && `平均排名 ${r.position.now.toFixed(1)}`, r.top && `点得最多的词“${r.top}”`].filter(Boolean).join('，') },
  { key: 'bing', part: 'bing', group: 'search', label: 'Bing', hint: '点击', get: (r) => ovPair(r.clicks), tip: (r) => [r.impressions && `展示 ${pjNum(r.impressions.now)}`, r.top && `点得最多的词“${r.top}”`].filter(Boolean).join('，') },
  {
    key: 'links', part: 'links', group: 'links', label: '收录 / 已发', get: (r) => [r.indexed, null],
    text: (r) => `${tvN(pjNum(r.indexed))}<i class="ov-of">/ ${tvN(pjNum(r.published))}</i>`,
    sub: (r) => (r.problems ? `<span class="ov-warn">${r.problems} 条有毛病</span>` : r.ordered ? `${r.ordered} 条等发` : r.not_indexed ? `${r.not_indexed} 条没收录` : ''),
    tip: (r) => [`买过 ${r.count} 条`, r.ordered && `${r.ordered} 条还在等发`, r.not_indexed && `${r.not_indexed} 条已发还没收录`, r.problems && `${r.problems} 条有毛病`, r.unpaid && `${r.unpaid} 条没付钱`, r.spent_cents != null && `花了 ${dmUsd(r.spent_cents)}`].filter(Boolean).join('，'),
  },
  {
    key: 'mail', part: 'mail', group: 'mail', label: '待回', inv: true, get: (r) => [r.pending, null],
    sub: (r) => (r.week_in ? `这周来信 ${r.week_in}` : ''),
    tip: (r) => [r.boxes.join('、'), r.unread && `${r.unread} 封没读`, r.last_in_at && `最近一封来信 ${new Date(r.last_in_at).toLocaleDateString('zh-CN')}`].filter(Boolean).join('，'),
  },
  {
    key: 'todo', part: 'project', group: 'todo', label: '待办', inv: true, get: (r) => [r.open, null],
    sub: (r) => (r.overdue ? `<span class="ov-warn">过期 ${r.overdue} 件</span>` : r.sites > 1 ? `${r.sites} 个站合用` : r.status && r.status.kind !== 'active' ? esc(r.status.label) : ''),
    tip: (r) => [`项目 ${r.name}${r.sites > 1 ? `（${r.sites} 个站合用这些待办）` : ''}`, r.next && `下一件：${r.next.text}${r.next.due ? `（${gsMD(r.next.due)} 到期）` : ''}`, r.last && `最后一次动是 ${gsMD(r.last)}`].filter(Boolean).join('\n'),
  },
];
// 列序：访客 → 搜索 → 待办 → 业务 → 外链 → 客服（23 个站时先看流量和搜索，业务类的靠后）
const OV_COL_ORDER = ['gfs', 'visitors', 'ga4', 'gsc', 'bing', 'todo', 'signups', 'gens', 'paid', 'links', 'mail'];
OV_COLS.sort((a, b) => OV_COL_ORDER.indexOf(a.key) - OV_COL_ORDER.indexOf(b.key));
const OV_GROUPS = [['visit', '访客'], ['search', '搜索'], ['todo', '项目'], ['biz', '业务'], ['links', '外链'], ['mail', '客服']];
/** 已配置数据源的列；名单还没回来时先按最常见的几路占位（GFS/搜索/待办），不预设 Plausible/GA4 */
const ovEnabled = () => OV.enabled || ['gfs', 'gsc', 'bing', 'project'];
const ovCols = () => OV_COLS.filter((c) => ovEnabled().includes(c.part));
const OV_PART_CN = { biz: '业务库', traffic: 'Plausible', gfs: 'GFS PVUV', ga4: 'GA4', gsc: 'GSC', bing: 'Bing', links: '外链库', mail: '客服邮件', project: '项目和待办' };

/** 某个站在某一路里没有数时，指上去说为什么 */
function ovMissWhy(site, part, p) {
  if (part === 'biz') return site.stats ? `业务库 ${site.stats} 这几天没读到` : '站点档案里没写业务库（stats）';
  if (part === 'traffic') return 'Plausible 里没有这个站';
  if (part === 'gfs') return '这个站不在已选 GFS 站点里';
  if (part === 'ga4') return 'GA4 里没有这个站的媒体资源';
  if (part === 'gsc') return p.missing?.includes(site.domain) ? 'GSC 归档里还没有这个站' : 'GSC 里没有这个站';
  if (part === 'bing') return p.waiting?.includes(site.domain) ? 'Bing 已经接上，还在等第一批数' : 'Bing 归档里没有这个站';
  if (part === 'links') return '没给这个站买过外链';
  if (part === 'mail') return '这个站没有接客服邮箱';
  return '这个站还没归到任何项目里';
}

const ovSortNow = () => {
  const cols = ovCols();
  try {
    const v = JSON.parse(localStorage.getItem('jot.ovSort') || 'null');
    if (v && cols.some((c) => c.key === v.key)) return { key: v.key, asc: Boolean(v.asc) };
  } catch {}
  // 默认按访客排：GFS 优先，其次 Plausible、搜索点击
  const key = ['gfs', 'visitors', 'gsc', 'bing', 'ga4', 'todo'].find((k) => cols.some((c) => c.key === k)) || cols[0]?.key || 'gfs';
  return { key, asc: false };
};
/** 上次排好的顺序：数据还没回来时先照这个排，回来以后不会整张表跳一下 */
const ovLastOrder = () => {
  try {
    const v = JSON.parse(localStorage.getItem('jot.ovOrder') || '[]');
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
};

async function renderOverviewBoard({ fresh = false } = {}) {
  state.route = { name: 'overview' };
  setTab('overview');
  const seq = ++OV.seq;
  OV.fresh = fresh;
  if (!$('.ov-page')) {
    view.innerHTML = `<div class="ov-page">
      <div class="page-head"><div class="ph-title"><h1>总览</h1></div><p class="lede ov-lede">正在读取站点名单…</p></div>
      <div class="dv-bar tv-tbar">
        <div class="tv-left"></div>
        <div class="tv-tools"><span class="ov-range" role="group" aria-label="时间范围">${['24h','7d','30d'].map((r) => `<button type="button" data-ov-range="${r}" class="${OV.range === r ? 'on' : ''}" aria-pressed="${OV.range === r}">${OV_RANGE_CN[r]}</button>`).join('')}</span><span class="ov-state" aria-live="polite"></span>${tvHideBtn()}<button class="text-btn" data-ov-refresh>刷新</button></div>
      </div>
      <section class="kb ov-board" aria-label="全部加起来">${ovTiles([])}</section>
      <div class="kb-sec ov-sec"><h2>各站<small class="ov-n"></small></h2><span class="grow"></span>
        <span class="ov-scroll-hint" hidden>表格可横向滚动 →</span>
        <label class="tv-search"><svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="7" cy="7" r="4.5"/><path d="m10.5 10.5 3 3"/></svg><input type="search" data-tv-q placeholder="按 / 搜索站点或项目" aria-label="搜索站点或项目" autocomplete="off"></label>
      </div>
      <div class="ov-panel"><div class="ov-wrap"></div></div>
      <div class="kb-empty" data-tv-none hidden>没有匹配的站点，换个词试试，或清除搜索。</div>
      <details class="kb-foot ov-foot"><summary>数据说明</summary><p class="ov-foot-t"></p></details>
    </div>`;
    ovBind();
  }
  let list;
  try {
    list = await api('/api/overview/sites');
  } catch (e) {
    if (seq === OV.seq && $('.ov-page')) {
      $('.ov-board').innerHTML = '';
      $('.ov-wrap').innerHTML = `<div class="empty ov-empty"><b>读不到站点名单</b><span>${esc(e.message)}</span><button type="button" class="btn small" data-ov-retry>重试</button></div>`;
    }
    return;
  }
  if (seq !== OV.seq || state.route?.name !== 'overview' || state.route.workspacePanel) return;
  OV.sites = list.sites;
  OV.gfsStatus = list.gfsStatus;
  OV.enabled = Array.isArray(list.parts) ? list.parts : OV_PARTS;
  OV.stale = OV.partsRange === OV.range && Object.keys(OV.parts).length > 0;
  if (!OV.stale) OV.parts = {};
  OV.partsRange = OV.range;
  if (!OV.sites.length && OV.gfsStatus === 'loading' && (OV.retry = (OV.retry || 0) + 1) <= 5) {
    $('.ov-lede').textContent = '正在读取 GFS 站点名单…';
    setTimeout(() => { if (seq === OV.seq && state.route?.name === 'overview') renderOverviewBoard({ fresh }); }, 2000);
    return;
  }
  OV.retry = 0;
  if (!OV.sites.length) {
    const unavailable = ['partial', 'unavailable', 'loading'].includes(OV.gfsStatus);
    $('.ov-lede').textContent = unavailable ? 'GFS 站点暂未读齐，不代表没有站点。' : '站点名单暂为空。';
    $('.ov-board').innerHTML = '';
    $('.ov-wrap').innerHTML = unavailable
      ? '<div class="empty ov-empty"><b>暂未读到站点</b><span>GFS 站点还没读齐，不代表没有站点。</span><a class="btn small" href="#/connect?to=sites">核对连接</a></div>'
      : '<div class="empty ov-empty"><b>还没有可显示的站点</b><span>添加本地站点，或选中已连接的 GFS 站点，这里就会有数。</span><span><a class="btn small primary" href="#/connect?to=sites">去接数据</a> <a class="btn small" href="#/settings?section=workspace">选 GFS 站点</a></span></div>';
    return;
  }
  ovPaint();
  // 只拉已配置的各路（没接的 Plausible/GA4 等不拉、不报错），回来一路填一路
  OV.pending = new Set(OV_PARTS.filter((k) => OV.enabled.includes(k)));
  ovLede(OV.sites.filter((x) => x.status === 'live'), OV.sites.filter((x) => x.status === 'paused'));
  for (const src of OV.pending) {
    api(`/api/overview/part?src=${src}&range=${OV.range}${fresh ? '&fresh=1' : ''}`)
      .then((p) => p, (e) => ({ src, status: 'error', why: e.message }))
      .then((p) => {
        if (seq !== OV.seq || state.route?.name !== 'overview' || state.route.workspacePanel) return;
        OV.parts[src] = p;
        OV.pending?.delete(src);
        ovPaint();
      });
  }
}

function ovBind() {
  const input = $('.ov-page [data-tv-q]');
  input.addEventListener('input', ovFilter);
  input.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Escape') return;
    input.value = '';
    ovFilter();
    input.blur();
  });
  $('.ov-range').addEventListener('click', (ev) => {
    const b = ev.target.closest('[data-ov-range]');
    if (!b || b.dataset.ovRange === OV.range) return;
    OV.range = b.dataset.ovRange;
    try { localStorage.setItem('jot.ovRange', OV.range); } catch {}
    $('.ov-range').querySelectorAll('[data-ov-range]').forEach((x) => {
      x.classList.toggle('on', x.dataset.ovRange === OV.range);
      x.setAttribute('aria-pressed', String(x.dataset.ovRange === OV.range));
    });
    renderOverviewBoard();
  });
  $('[data-ov-refresh]').addEventListener('click', (ev) => {
    ev.target.disabled = true;
    renderOverviewBoard({ fresh: true });
  });
  // 点表头或上面的指标格：按那一列排，再点一下倒过来
  const sortBy = (key) => {
    const cur = ovSortNow();
    const next = { key, asc: cur.key === key ? !cur.asc : false };
    try {
      localStorage.setItem('jot.ovSort', JSON.stringify(next));
    } catch {}
    ovPaint();
  };
  $('.ov-board').addEventListener('click', (ev) => {
    const t = ev.target.closest('[data-ov-sort]');
    if (t) sortBy(t.dataset.ovSort);
  });
  const wrap = $('.ov-wrap');
  const scrollHint = () => {
    const can = wrap.scrollWidth - wrap.clientWidth - wrap.scrollLeft > 24;
    wrap.closest('.ov-panel')?.classList.toggle('can-scroll', can);
    const hint = $('.ov-scroll-hint');
    if (hint) hint.hidden = !can; // 提示在表头行，滚到底自动消失，不盖数据
  };
  wrap.addEventListener('scroll', scrollHint, { passive: true });
  addEventListener('resize', scrollHint);
  OV.scrollHint = scrollHint;
  wrap.addEventListener('click', (ev) => {
    const th = ev.target.closest('[data-ov-sort]');
    if (th) {
      sortBy(th.dataset.ovSort);
      return;
    }
    if (ev.target.closest('[data-ov-retry]')) { renderOverviewBoard({ fresh: true }); return; }
    if (ev.target.closest('[data-ov-paused]')) {
      OV.showPaused = !OV.showPaused;
      ovPaint();
      return;
    }
    // 点一行的空处也进总表（站名本身是链接）
    const tr = ev.target.closest('tr[data-href]');
    if (tr && !ev.target.closest('a')) location.hash = tr.dataset.href;
  });
}

function ovFilter() {
  const q = ($('.ov-page [data-tv-q]')?.value || '').trim().toLowerCase();
  let shown = 0;
  view.querySelectorAll('.ov-table tr[data-q]').forEach((tr) => {
    tr.hidden = Boolean(q) && !tr.dataset.q.includes(q);
    if (!tr.hidden) shown++;
  });
  // 分组行：下面没有可见的站就一起藏起来
  view.querySelectorAll('.ov-table tr[data-ov-group]').forEach((gr) => {
    let any = false;
    for (let n = gr.nextElementSibling; n && !n.dataset.ovGroup && !n.classList.contains('ov-fold'); n = n.nextElementSibling) {
      if (n.dataset.q && !n.hidden) { any = true; break; }
    }
    gr.hidden = !any;
  });
  const none = $('.ov-page [data-tv-none]');
  if (none) none.hidden = !q || shown > 0;
}

/** 一格：这路还在读、读不到、这个站没接、或者数加涨跌 */
function ovCell(site, col) {
  const p = OV.parts[col.part];
  const td = (cls, html, tip = '') => `<td class="ov-c ${cls}"${tip ? tvTitle(tip) : ''}>${html}</td>`;
  if (!p) return td('ov-wait', '<i></i>');
  if (p.status !== 'ok') return td('ov-na', p.status === 'error' ? '<span class="ov-bad">读不到</span>' : '–', `${OV_PART_CN[col.part]}：${p.why}`);
  const r = p.rows?.[site.domain];
  if (!r) return td('ov-na', col.part === 'bing' && p.waiting?.includes(site.domain) ? '<small>等数</small>' : '–', ovMissWhy(site, col.part, p));
  if (r.error) return td('ov-na', '<span class="ov-bad">读不到</span>', `${OV_PART_CN[col.part]}：${r.error}`);
  const [now, prev] = col.get(r);
  const val = col.text ? col.text(r) : now === null || now === undefined ? '–' : tvN(gsBig(Math.round(now)));
  const delta = prev === null || prev === undefined || now === null || now === undefined ? '' : gsDelta({ inv: col.inv }, now, prev);
  const sub = col.sub ? col.sub(r) : '';
  const tip = col.tip ? col.tip(r) : '';
  const zero = !col.text && !now && !prev;
  return td(zero ? 'ov-zero' : '', `<b>${val}</b>${delta || sub ? `<span class="ov-s">${delta || sub}</span>` : ''}`, tip);
}

/**
 * 一列全部加起来：只加读到了的站；前一段要每个站都有数才给（不然涨跌不准，prev 是 null）。待办按项目去重（几个站合用一个项目）。
 * 还没回来是 { wait }，这一路读不到是 { na, why }；rows 是加进来的那些行，指标格拿它再加别的数
 */
function ovSum(col, sites) {
  const p = OV.parts[col.part];
  if (!p) return { wait: true };
  if (p.status !== 'ok') return { na: true, why: p.why || '' };
  const seen = new Set();
  const out = { now: 0, prev: 0, n: 0, rows: [] };
  let hasPrev = true;
  for (const s of sites) {
    const r = p.rows?.[s.domain];
    if (!r || r.error) continue;
    if (col.part === 'project') {
      if (seen.has(r.name)) continue;
      seen.add(r.name);
    }
    const [a, b] = col.get(r);
    if (a === null || a === undefined) continue;
    out.n++;
    out.now += a;
    if (b === null || b === undefined) hasPrev = false;
    else out.prev += b;
    out.rows.push(r);
  }
  if (!hasPrev) out.prev = null;
  return out;
}
const ovAdd = (rows, pick) => rows.reduce((a, r) => a + (Number(pick(r)) || 0), 0);

/** 全部加起来那一行 */
function ovTotal(col, sites) {
  const t = ovSum(col, sites);
  if (t.wait) return '<td class="ov-c ov-wait"><i></i></td>';
  if (t.na || !t.n) return '<td class="ov-c ov-na">–</td>';
  const val = col.key === 'links' ? `${tvN(pjNum(t.now))}<i class="ov-of">/ ${tvN(pjNum(ovAdd(t.rows, (r) => r.published)))}</i>` : tvN(gsBig(Math.round(t.now)));
  const delta = t.prev !== null && !col.text && col.part !== 'mail' && col.part !== 'project' ? gsDelta({ inv: col.inv }, t.now, t.prev) : '';
  const sub = !delta && col.key === 'gfs' ? `PV ${pjNum(ovAdd(t.rows, (r) => r.pv?.now))}` : '';
  return `<td class="ov-c"><b>${val}</b>${delta || sub ? `<span class="ov-s">${delta || sub}</span>` : ''}</td>`;
}

/** Google、Bing 两路合成一格“搜索点击”：两路都回来才写，有一路读不到就只算读到的那路 */
function ovSearchSum(sites) {
  const en = ovEnabled();
  const g = en.includes('gsc') ? ovSum(OV_COLS.find((c) => c.key === 'gsc'), sites) : { na: true, disabled: true, why: '' };
  const b = en.includes('bing') ? ovSum(OV_COLS.find((c) => c.key === 'bing'), sites) : { na: true, disabled: true, why: '' };
  if (g.wait || b.wait) return { wait: true };
  const ok = [g, b].filter((t) => !t.na);
  if (!ok.length) return { na: true, why: [g.why, b.why].filter(Boolean).join('；') };
  return {
    now: ok.reduce((a, t) => a + t.now, 0),
    prev: ok.every((t) => t.prev !== null) ? ok.reduce((a, t) => a + t.prev, 0) : null,
    n: ok.reduce((a, t) => a + t.n, 0),
    rows: [],
    g,
    b,
  };
}

/**
 * 上面一排指标格：和“全部”那行同一套加法。六格一开始就画好，这一路还没回来的先放一条灰条、小字和进度条也占着位置，回来了版面不跳。
 * 点一格按那一列排（和点表头一样）
 */
function ovTiles(live) {
  const sort = ovSortNow();
  const N = (n) => tvN(kbN(Math.round(n)));
  const prevTxt = (t) => (t.prev !== null ? `前一段 <b>${N(Math.round(t.prev))}</b>` : '');
  const en = ovEnabled();
  // 访客格只放一路：GFS 优先，没 GFS 才 Plausible / GA4；其余格按已配置的来，没接的不占格、不报错
  const visitorDef = en.includes('gfs')
    ? [['gfs', `${OV_RANGE_CN[OV.range]}访客`, (t) => ({
        sub: [`PV <b>${N(ovAdd(t.rows, (r) => r.pv?.now))}</b>`, `<b>${t.rows.filter((r) => (r.uv?.now || 0) > 0).length}</b> 个站有访客`].join(' · '),
        tip: `GFS PVUV 近 ${OV_RANGE_CN[OV.range]}访客 UV 合计（各站相加，同一人去几个站算几次）`,
      })]]
    : en.includes('traffic')
      ? [['visitors', '日均访客', (t) => ({ sub: prevTxt(t) || '暂无前 7 天对比', tip: `Plausible 日均访客；今天到现在 ${kbN(ovAdd(t.rows, (r) => r.today))} 人` })]]
      : en.includes('ga4')
        ? [['ga4', 'GA4 活跃用户', (t) => ({ sub: prevTxt(t) || `最近 ${OV_RANGE_CN[OV.range]}`, tip: 'GA4 活跃用户合计' })]]
        : [];
  const defs = [
    ...visitorDef,
    ...(en.includes('gsc') || en.includes('bing') ? [['gsc', '搜索点击', (t) => {
      const one = (name, x) => (x.disabled ? null : x.na ? `${name} 读不到` : `${name} <b>${N(x.now)}</b>`);
      const chg = (x) => (x.na || x.prev === null ? '' : `，比前一段 ${x.now >= x.prev ? '多' : '少'} ${kbPct(Math.abs(x.now - x.prev), x.prev)}%`);
      const parts = [['Google', t.g], ['Bing', t.b]].filter(([, x]) => !x.disabled);
      return {
        sub: parts.map(([name, x]) => one(name, x)).join(' · '),
        tip: `${parts.map(([name]) => name).join('、')} 加起来的点击。${parts.map(([name, x]) => `${name} ${x.na ? '读不到' : `${kbN(x.now)}${chg(x)}`}`).join('；')}`,
      };
    }]] : []),
    ...(en.includes('project') ? [['todo', '待办', (t) => {
      const over = ovAdd(t.rows, (r) => r.overdue);
      return {
        tone: over ? 'now' : t.now ? '' : 'dim',
        sub: [over ? `<span class="over">过期 ${N(over)} 件</span>` : '没有过期的', `<b>${t.rows.filter((r) => (r.open || 0) > 0).length}</b> 个项目有待办`].join(' · '),
        tip: '各项目没做完的待办（几个站合用一个项目的只算一次）',
      };
    }]] : []),
    ...(en.includes('biz') ? [
      ['signups', '注册', (t) => ({ sub: [prevTxt(t), `今天 <b>${N(ovAdd(t.rows, (r) => r.today?.signups))}</b>`].filter(Boolean).join(' · ') })],
      ['paid', '已付订单', (t) => ({ sub: [prevTxt(t), `今天 <b>${N(ovAdd(t.rows, (r) => r.today?.paid))}</b>`].filter(Boolean).join(' · ') })],
    ] : []),
    ...(en.includes('links') ? [['links', '外链收录', (t) => {
      const pub = ovAdd(t.rows, (r) => r.published);
      const bad = ovAdd(t.rows, (r) => r.problems);
      const wait = ovAdd(t.rows, (r) => r.ordered);
      return {
        value: `${N(t.now)}<small>/ ${N(pub)}</small>`,
        meter: kbPct(t.now, pub),
        sub: [`收录率 <b>${kbPct(t.now, pub)}%</b>`, bad && `<span class="over">${bad} 条有毛病</span>`, !bad && wait && `等发 ${wait}`].filter(Boolean).join(' · '),
        tip: `买过的外链里，Google 收录了几条 / 已经发出来几条${wait ? `；还有 ${wait} 条等发` : ''}`,
      };
    }, { meter: 0 }]] : []),
    ...(en.includes('mail') ? [['mail', '待回客服', (t) => ({
      tone: t.now ? 'now' : 'dim',
      sub: [`这周来信 <b>${N(ovAdd(t.rows, (r) => r.week_in))}</b>`, `没读 ${N(ovAdd(t.rows, (r) => r.unread))}`].join(' · '),
      tip: '各站客服邮箱里等着回的会话',
    })]] : []),
  ].slice(0, 6);
  return kbTiles(defs.map(([key, label, build, hold = {}]) => {
    const col = OV_COLS.find((c) => c.key === key);
    const base = { label, act: `data-ov-sort="${key}"`, on: sort.key === key };
    const how = `点一下，下面的表按这列排`;
    const t = !live.length ? { wait: true } : key === 'gsc' ? ovSearchSum(live) : ovSum(col, live);
    const src = key === 'gsc' ? ['gsc', 'bing'].filter((k) => en.includes(k)).map((k) => OV_PART_CN[k]).join('、') : OV_PART_CN[col.part];
    if (t.wait) return { ...base, ...hold, value: '<i class="ov-tw"></i>', sub: '<i class="ov-tw s"></i>', tip: `还在读${src}` };
    if (t.na) return { ...base, ...hold, value: '–', tone: 'dim', sub: `<span class="over">读不到</span> ${esc(src)}`, tip: `${src}：${t.why}` };
    if (!t.n) return { ...base, ...hold, value: '–', tone: 'dim', sub: '没有站接了这一路', tip: how };
    const { tip, ...x } = build(t);
    const chg = t.prev !== null && !col.inv ? kbChg(t.now, t.prev) : '';
    // 提示里带人数：和表格一样挂 data-tv-title，“隐藏人数”开着时不挂 title
    return { ...base, value: N(Math.round(t.now)), chg, ...x, act: `${base.act}${tvTitle([tip, how].filter(Boolean).join('。'))}` };
  }));
}

function ovSortVal(site, key) {
  const col = OV_COLS.find((c) => c.key === key);
  const p = OV.parts[col.part];
  const r = p?.status === 'ok' ? p.rows?.[site.domain] : null;
  if (!r || r.error) return null;
  const v = col.get(r)[0];
  return v === null || v === undefined ? null : v;
}

function ovSorted(sites, { remember = false } = {}) {
  const { key, asc } = ovSortNow();
  const col = OV_COLS.find((c) => c.key === key);
  const last = ovLastOrder();
  const at = (d) => {
    const i = last.indexOf(d);
    return i < 0 ? 1e6 : i;
  };
  // 这一列的数还没回来：照上次的顺序；上次也没有，有业务库的站在前、再按域名
  if (!OV.parts[col.part]) return [...sites].sort((a, b) => at(a.domain) - at(b.domain) || Boolean(b.stats) - Boolean(a.stats) || a.domain.localeCompare(b.domain));
  // 没有数的总排在最后；数一样的按次要的几列（GFS 访客、Google 点击、Plausible）分先后
  const tie = (a, b) => {
    for (const k of ['gfs', 'gsc', 'visitors', 'bing']) {
      if (k === key || !ovCols().some((c) => c.key === k)) continue;
      const d = (ovSortVal(b, k) ?? -1) - (ovSortVal(a, k) ?? -1);
      if (d) return d;
    }
    return a.domain.localeCompare(b.domain);
  };
  const out = [...sites].sort((a, b) => {
    const x = ovSortVal(a, key);
    const y = ovSortVal(b, key);
    if (x === null || y === null) return (x === null) - (y === null) || tie(a, b);
    return (asc ? x - y : y - x) || tie(a, b);
  });
  if (remember) {
    try {
      localStorage.setItem('jot.ovOrder', JSON.stringify(out.map((s) => s.domain)));
    } catch {}
  }
  return out;
}

function ovRow(s) {
  const href = `#/site/${encodeURIComponent(s.domain)}`;
  const q = esc(`${s.domain} ${s.project || ''} ${s.stats || ''} ${s.type || ''} ${s.aliases.join(' ')}`.toLowerCase());
  const meta = [s.project && s.project !== s.domain && esc(s.project), s.status === 'paused' && '<span class="ov-paused-tag">暂停</span>',
    s.status === 'unpublished' && '<span class="ov-paused-tag">尚未确认上线</span>',
    s.gfs && `<span class="gfs-project-private">GFS${s.gfs.engineLabel && s.gfs.engineLabel !== 'GFS 引擎' ? ` ${esc(s.gfs.engineLabel)}` : ''}${s.gfs.liveVersion ? ` · v${esc(s.gfs.liveVersion)}` : ''}</span>`].filter(Boolean).join(' · ');
  return `<tr data-href="${href}" data-q="${q}"${s.gfsOnly ? ' class="gfs-project-private"' : ''}>
    <th class="ov-ic"><a href="${href}" title="看 ${esc(s.domain)} 的总表" aria-label="看 ${esc(s.domain)} 的总表">${tvIcon(s.domain)}</a></th>
    <th scope="row" class="ov-site"><a href="${href}" title="看 ${esc(s.domain)} 的总表"><span><b>${esc(s.domain)}${s.type ? `<i class="ov-type">${esc(s.type)}</i>` : ''}</b>${meta ? `<small>${meta}</small>` : ''}</span></a></th>
    ${ovCols().map((c) => ovCell(s, c)).join('')}
  </tr>`;
}

/** 这个站近 7 天有没有访客或搜索点击（只看已配置且读到了的路） */
function ovHasTraffic(site) {
  const checks = [['gfs', (r) => r.uv?.now], ['traffic', (r) => r.visitors_days?.now ?? r.visitors?.now], ['ga4', (r) => r.users?.now], ['gsc', (r) => r.clicks?.now], ['bing', (r) => r.clicks?.now]];
  return checks.some(([part, pick]) => {
    if (!ovEnabled().includes(part)) return false;
    const r = OV.parts[part]?.status === 'ok' ? OV.parts[part].rows?.[site.domain] : null;
    return r && !r.error && (pick(r) || 0) > 0;
  });
}
/** 流量几路都读完了（或读不到已定性）才分组，免得边读边跳组 */
function ovTrafficSettled() {
  const parts = ['gfs', 'traffic', 'ga4', 'gsc', 'bing'].filter((k) => ovEnabled().includes(k));
  return parts.length > 0 && parts.every((k) => OV.parts[k]) && parts.some((k) => OV.parts[k].status === 'ok');
}

function ovPaint() {
  const wrap = $('.ov-wrap');
  if (!wrap || !OV.sites) return;
  const live = OV.sites.filter((s) => s.status === 'live');
  const paused = OV.sites.filter((s) => s.status === 'paused');
  const unpublished = OV.sites.filter((s) => s.status === 'unpublished');
  const sort = ovSortNow();
  const cols = ovCols();
  const groups = OV_GROUPS.filter(([g]) => cols.some((c) => c.group === g))
    .map(([g, label]) => `<th colspan="${cols.filter((c) => c.group === g).length}" scope="colgroup">${label}</th>`).join('');
  const heads = cols.map((c) => {
    const p = OV.parts[c.part];
    const win = p?.status === 'ok' && p.window ? p.window : '';
    const on = sort.key === c.key;
    const tip = `${c.label}${c.hint ? `（${c.hint}）` : ''}${win ? `：${win}` : ''}。点一下按这列排，再点一下倒过来`;
    return `<th scope="col" data-ov-sort="${c.key}" class="${on ? 'on' : ''}" title="${esc(tip)}"${on ? ` aria-sort="${sort.asc ? 'ascending' : 'descending'}"` : ''}><span>${esc(c.label)}${on ? `<i>${sort.asc ? '↑' : '↓'}</i>` : ''}</span>${c.hint ? `<small>${esc(c.hint)}</small>` : ''}</th>`;
  }).join('');
  const total = `<tr class="ov-total"><th class="ov-ic"></th><th scope="row" class="ov-site"><span><b>全部</b><small>${live.length} 个在运营的站合计</small></span></th>${cols.map((c) => ovTotal(c, live)).join('')}</tr>`;
  const pausedRows = paused.length
    ? `<tr class="ov-fold"><td colspan="${cols.length + 2}"><button type="button" class="text-btn" data-ov-paused aria-expanded="${OV.showPaused}">${OV.showPaused ? '收起' : '看看'}暂停的 ${paused.length} 个站</button></td></tr>${OV.showPaused ? ovSorted(paused).map(ovRow).join('') : ''}`
    : '';
  // 站多且按访客/搜索排时分两组：有数据的在前，暂无访客/搜索数据的收成一组（仍逐行显示，不折叠）
  const sorted = ovSorted(live, { remember: true });
  let liveRows = sorted.map(ovRow).join('');
  if (live.length >= 8 && ['gfs', 'visitors', 'ga4', 'gsc', 'bing'].includes(sort.key) && ovTrafficSettled()) {
    const active = sorted.filter(ovHasTraffic);
    const quiet = sorted.filter((x) => !ovHasTraffic(x));
    if (active.length && quiet.length) {
      const groupRow = (label, n) => `<tr class="ov-group-row" data-ov-group><td colspan="${cols.length + 2}">${label}<small>${n} 个站</small></td></tr>`;
      liveRows = `${groupRow('有访客或搜索点击', active.length)}${active.map(ovRow).join('')}${groupRow('暂无访客 / 搜索数据', quiet.length)}${quiet.map(ovRow).join('')}`;
    }
  }
  const keepX = wrap.scrollLeft || 0;
  const keepY = wrap.scrollTop || 0;
  wrap.innerHTML = `<table class="ov-table">
    <thead><tr class="ov-g"><th class="ov-ic-h"></th><th></th>${groups}</tr><tr class="ov-h"><th class="ov-ic-h" scope="col"><span class="ov-sr">图标</span></th><th scope="col">站点<small>点一行看总表</small></th>${heads}</tr></thead>
    <tbody>${total}${liveRows}${unpublished.map(ovRow).join('')}${pausedRows}</tbody>
  </table>`;
  wrap.scrollLeft = keepX;
  wrap.scrollTop = keepY;
  OV.scrollHint?.();
  tvIconBind(wrap);
  ovFilter();
  const board = $('.ov-board');
  if (board) board.innerHTML = ovTiles(live);
  const n = $('.ov-n');
  if (n) n.textContent = paused.length ? `${live.length} 个在运营 · ${paused.length} 个暂停` : String(live.length);
  ovLede(live, paused);
}

/** 页头一句话（只写数：几个站、过期的待办、有毛病的外链）和最下面收起来的说明（各列是哪几天） */
function ovLede(live, paused) {
  const P = OV.parts;
  const waiting = OV.pending ? [...OV.pending] : OV_PARTS.filter((k) => ovEnabled().includes(k) && !P[k]);
  const failed = OV_PARTS.filter((k) => ovEnabled().includes(k) && P[k] && P[k].status === 'error');
  const st = $('.ov-state');
  if (st) {
    const totalParts = OV_PARTS.filter((k) => ovEnabled().includes(k)).length;
    st.classList.toggle('busy', waiting.length > 0);
    st.textContent = waiting.length
      ? `${OV.stale ? '更新中' : '还在读'}（${totalParts - waiting.length}/${totalParts} 路）：${waiting.map((k) => OV_PART_CN[k]).join('、')}`
      : failed.length ? `读不到：${failed.map((k) => OV_PART_CN[k]).join('、')}` : '';
    if (!waiting.length) OV.stale = false;
  }
  if (!waiting.length) {
    const b = $('[data-ov-refresh]');
    if (b) b.disabled = false;
  }
  const sum = (part, pick, dedupe = false) => {
    const p = P[part];
    if (p?.status !== 'ok') return null;
    const seen = new Set();
    let n = 0;
    for (const s of live) {
      const r = p.rows?.[s.domain];
      if (!r || r.error) continue;
      if (dedupe) {
        if (seen.has(r.name)) continue;
        seen.add(r.name);
      }
      n += pick(r) || 0;
    }
    return n;
  };
  const over = sum('project', (r) => r.overdue, true);
  const bad = sum('links', (r) => r.problems);
  const lede = $('.ov-lede');
  if (lede) {
    const active = ovTrafficSettled() ? live.filter(ovHasTraffic).length : null;
    lede.innerHTML = [
      `<b>${live.length}</b> 个站在运营${paused.length ? `、${paused.length} 个暂停` : ''}`,
      `最近 ${OV_RANGE_CN[OV.range]}`,
      active !== null && `<b>${active}</b> 个站有访客或搜索点击`, 
      ['partial', 'unavailable', 'loading'].includes(OV.gfsStatus) && 'GFS 暂未读齐',
      over && `<b class="over">${pjNum(over)}</b> 件待办过期`,
      bad && `<b class="over">${pjNum(bad)}</b> 条外链有毛病`,
    ].filter(Boolean).join(' · ');
  }
  const foot = $('.ov-foot-t');
  if (foot) {
    const wins = OV_PARTS.filter((k) => ovEnabled().includes(k) && P[k]?.status === 'ok' && P[k].window).map((k) => `${OV_PART_CN[k]} ${P[k].window}`);
    const en = ovEnabled();
    foot.textContent = `各列用自己数据源的日子：${wins.length ? wins.join('；') : '读完了写在这里'}。${en.includes('biz') ? '业务库按 UTC 分天。' : ''}${en.includes('traffic') || en.includes('ga4') ? 'Plausible、GA4 按站点时区。' : ''}${en.includes('gsc') ? 'GSC 按天段用补完数的日子，24 小时用按小时归档。' : ''}箭头和紧挨着的前一段比。上面的格子和“全部”那行一样，只加读到了的站，待办按项目去重（几个站合用一个项目的只算一次）。没配置的数据源不在这里出现；“–”是这个站没接这一路，指上去看为什么。点一行看这个站的总表。`;
  }
}
