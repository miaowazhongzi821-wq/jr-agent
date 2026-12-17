'use strict';
(() => {
  if (new URLSearchParams(window.location.search).get('embedded') === '1') {
    document.documentElement.classList.add('workspace-embedded');
    let sameOriginHost = false;
    try { sameOriginHost = window.top !== window && window.top.location.origin === window.location.origin; }
    catch { /* Do not navigate cross-origin frame hosts. */ }
    if (sameOriginHost) {
      for (const link of document.querySelectorAll('a[data-workspace-route]')) {
        link.href = ({gfs: '/#/overview?source=gfs', ops: '/#/todos?section=ops', settings: '/#/settings?section=workspace'})[link.dataset.workspaceRoute];
        link.target = '_top';
      }
    }
  }
const $ = (id) => document.getElementById(id);
const el = (tag, value, cls) => { const node = document.createElement(tag); node.textContent = value ?? ''; if (cls) node.className = cls; return node; };
const value = (x) => (typeof x === 'string' || typeof x === 'number') ? String(x) : '';
const record = (x) => x && typeof x === 'object' && !Array.isArray(x);
const list = (x) => Array.isArray(x) ? x.filter(record) : [];
const domain = (x) => value(x.domain ?? x.url);
const title = (x) => value(x.name ?? x.title ?? x.id) || '未命名站点';
const safeUrl = (input) => {
  const raw = value(input).trim();
  if (!raw || /[\s\\]/.test(raw) || raw.startsWith('//')) return null;
  try {
    const url = new URL(/^https?:\/\//i.test(raw) ? raw : 'https://' + raw);
    if (!/^https?:$/.test(url.protocol) || url.username || url.password || !url.hostname.includes('.')) return null;
    return url.href;
  } catch { return null; }
};
const statusLabel = (s) => ({ published:'已发布', live:'已上线', active:'运行中', draft:'草稿', unpublished:'未发布', archived:'已归档', offline:'离线', ready:'就绪', error:'异常' }[s] || '状态未知');
const versionLabel = (x) => record(x) ? value(x.version ?? x.name ?? x.label ?? x.id ?? x.number) : value(x);
const number = (n) => typeof n === 'number' && Number.isFinite(n) && n >= 0 ? new Intl.NumberFormat('zh-CN').format(n) : '—';
const msg = (state) => ({
  not_configured:'尚未配置 GFS 引擎。配置后刷新此页即可查看站点，无需选择本地目录。',
  error:'暂时无法加载 GFS 站点，请稍后重试。',
  empty:'已连接 GFS，但暂未发现站点。',
  partial:'部分引擎未能返回站点。下方为已加载的结果。'
}[state] || '');
const get = async (path, signal) => {
  const r = await fetch(path, {signal, headers:{Accept:'application/json'}});
  const result = await r.json();
  if (!record(result) || (!r.ok && !['not_configured','partial'].includes(result.status))) throw Error();
  return result;
};
let engines = [], sites = [], currentStatus = '', inventoryRequest, detailRequest;
const updateNotice = (message) => { $('notice').textContent = message; $('notice').hidden = !message; };
const metric = (label, n) => {
  const node = el('div', '', 'metric');
  node.append(el('span', label), el('strong', number(n)));
  return node;
};
const render = () => {
  const selected = $('engine').value, query = $('query').value.trim().toLowerCase();
  const match = sites.filter(s => (!selected || value(s.engineId) === selected) &&
    (!query || [title(s), domain(s), value(s.id)].some(v => v.toLowerCase().includes(query))));
  $('groups').replaceChildren();
  const notice = msg(currentStatus) || (!sites.length ? msg('empty') : !match.length ? '没有符合当前筛选条件的站点。' : '');
  updateNotice(notice);
  if (currentStatus === 'partial' && !match.length) $('groups').append(el('p', '没有可显示的站点。', 'muted'));
  if (!match.length) return;
  const grouped = new Map();
  for (const site of match) {
    const id = value(site.engineId);
    if (!grouped.has(id)) grouped.set(id, []);
    grouped.get(id).push(site);
  }
  for (const [id, rows] of grouped) {
    const group = el('section', '', 'group'), head = el('h3', engines.find(e => value(e.id) === id)?.name || id || '未分组');
    head.append(el('span', rows.length + ' 个站点')); group.append(head);
    const grid = el('div', '', 'cards');
    for (const site of rows) {
      const card = el('article', '', 'card');
      const header = el('div', '', 'card-head');
      header.append(el('h4', title(site)), el('span', statusLabel(site.status), 'badge'));
      const href = safeUrl(domain(site));
      const link = href ? el('a', domain(site), 'domain') : el('p', domain(site) || '未提供域名', 'domain muted');
      if (href) { link.href = href; link.target = '_blank'; link.rel = 'noopener noreferrer'; }
      const foot = el('div', '', 'card-foot'), btn = el('button', '查看详情');
      btn.type = 'button'; btn.disabled = !value(site.id) || !value(site.engineId);
      btn.setAttribute('aria-label', '查看 ' + title(site) + ' 的详情');
      btn.addEventListener('click', () => showSite(site));
      foot.append(el('span', '发布版本：' + (site.liveVersion ? 'v' + versionLabel(site.liveVersion) : '—'), 'muted'), btn);
      card.append(header, link, foot); grid.append(card);
    }
    group.append(grid); $('groups').append(group);
  }
};
const reload = async () => {
  inventoryRequest?.abort();
  const request = new AbortController(); inventoryRequest = request;
  const lastEngine = $('engine').value;
  $('reload').disabled = true;
  $('filters').hidden = $('stats').hidden = true;
  $('groups').replaceChildren(); updateNotice('正在加载站点…');
  try {
    const result = await get('/api/gfs/portfolio', request.signal);
    if (request.signal.aborted) return;
    engines = list(result.engines);
    sites = list(result.sites);
    currentStatus = result.status;
    if (currentStatus === 'error' || currentStatus === 'not_configured') {
      updateNotice(msg(currentStatus));
      if (currentStatus === 'not_configured') $('connect').open = true;
      return;
    }
    $('engine').replaceChildren(new Option('全部引擎',''));
    for (const e of engines) if (value(e.id)) $('engine').append(new Option((value(e.name) || value(e.id)) + (e.status === 'unavailable' ? '（暂不可读）' : ''), value(e.id)));
    if (Array.from($('engine').options).some(o => o.value === lastEngine)) $('engine').value = lastEngine;
    $('filters').hidden = !sites.length && !engines.length;
    $('stats').replaceChildren(metric('引擎', engines.length), metric('已加载站点', sites.length),
      metric('有发布版本', sites.filter(s => versionLabel(s.liveVersion)).length));
    $('stats').hidden = false;
    render();
  } catch {
    if (!request.signal.aborted) updateNotice(msg('error'));
  } finally {
    if (inventoryRequest === request) $('reload').disabled = false;
  }
};
const detailStatus = (status) => ({not_configured:'此站点尚未配置访问数据。', empty:'所选期间没有可显示的访问数据。', partial:'仅部分详情可用。', error:'暂时无法加载站点详情，请稍后重试。', unavailable:'此站点的访问数据暂不可用。'}[status] || '');
const showSite = async (site) => {
  detailRequest?.abort();
  const request = new AbortController(); detailRequest = request;
  const panel = $('site-detail');
  $('site-title').textContent = title(site);
  panel.replaceChildren(el('p', '正在加载版本和访问数据…'));
  const dialog = $('site-dialog');
  // The shell grows the iframe with the full inventory. Its viewport center may be
  // outside the visible browser window, so cap and reveal the native dialog there.
  const frame = window.frameElement;
  if (frame) dialog.style.maxHeight = Math.max(180, window.parent.innerHeight - 64) + 'px';
  if (!dialog.open) dialog.showModal();
  if (frame) requestAnimationFrame(() => {
    if (!dialog.open || !frame.isConnected) return;
    const rect = dialog.getBoundingClientRect();
    window.parent.scrollBy(0, frame.getBoundingClientRect().top + rect.top - Math.max(18, (window.parent.innerHeight - rect.height) / 2));
  });
  try {
    const qs = new URLSearchParams({id:value(site.id), engineId:value(site.engineId), period:'7d'});
    const result = await get('/api/gfs/portfolio/site?' + qs, request.signal);
    if (request.signal.aborted) return;
    if (result.status === 'error') throw Error();
    const detail = result.detail ?? result.data ?? result;
    const traffic = detail.pvuv ?? detail.analytics ?? detail.traffic ?? detail.snapshot ?? detail;
    const versions = detail.release ?? detail.versions ?? detail.versionInfo ?? detail.version ?? detail;
    const live = versionLabel(versions.liveVersion ?? versions.live ?? detail.site?.liveVersion ?? site.liveVersion);
    const draft = versionLabel(versions.draftVersion ?? versions.draft ?? versions.latestVersion ?? versions.latest ?? detail.site?.draftVersion ?? site.draftVersion);
    const totals = traffic.totals ?? traffic.summary ?? traffic;
    const pv = totals.pv ?? totals.totalPv ?? totals.pageviews ?? totals.pageViews;
    const uv = totals.uv ?? totals.totalUv ?? totals.visitors ?? totals.uniqueVisitors;
    panel.replaceChildren(el('h3', '访问概况 · 最近 7 天'));
    const metrics = el('div', '', 'stats'); metrics.append(metric('浏览量（PV）', pv), metric('访客数（UV）', uv), metric('已过滤访客（UV）', totals.uvClean), metric('会话数', totals.sessions)); panel.append(metrics);
    const note = detailStatus(traffic.status) || detailStatus(result.status);
    if (note || (pv == null && uv == null && totals.uvClean == null)) panel.append(el('p', note || '未返回访问数据。', 'notice'));
    if (traffic.historyQualityNotice) panel.append(el('p', '历史访问数据可能不完整。', 'notice'));
    panel.append(el('h3', '发布版本'), el('p', live ? 'v' + live : '未返回发布版本。'));
    if (draft) panel.append(el('p', '草稿 / 最新：' + draft));
    if (versions.status && versions.status !== 'ready') panel.append(el('p', '发布记录暂不可用。', 'notice'));
    const released = new Date(versions.releaseCreatedAt ?? '');
    if (!Number.isNaN(released.valueOf())) panel.append(el('p', '版本创建时间：' + new Intl.DateTimeFormat('zh-CN', {dateStyle:'medium', timeStyle:'short', timeZone:'UTC'}).format(released) + ' UTC', 'muted'));
  } catch {
    if (!request.signal.aborted) {
      const retry = el('button', '重试'); retry.addEventListener('click', () => showSite(site));
      panel.replaceChildren(el('p', detailStatus('error'), 'notice'), retry);
    }
  }
};
$('site-close').addEventListener('click', () => $('site-dialog').close());
$('site-dialog').addEventListener('close', () => detailRequest?.abort());
$('engine').addEventListener('change', render);
$('query').addEventListener('input', render);
$('reload').addEventListener('click', reload);
reload();
})();
