/* #/links/registry：站长查看共享底账。精查与下方列表独立，绝不用当前筛选或当前页判重。 */
'use strict';

const BR_PATH = '/api/backlinks/registry';
const BR_LIMIT = 50;
const BR_STATES = new Map([
  ['historical', '历史记录'], ['reserved', '已占位'], ['submitted', '已提交 · 待审'],
  ['live', '已上线'], ['uncertain', '结果不明'], ['blocked', '禁投'],
]);
let brOwner = false;
const blRegistryEntry = () => brOwner ? '<a class="btn small" href="#/links/registry">联合查重</a>' : '';

// 手机上侧栏子菜单收起，付费和免费页头也提供同一入口。服务端独立核对每次读写权限。
function brSetNav(owner) {
  brOwner = owner;
  const menu = $('#tabs [data-sub="links"]');
  const entry = $('[data-br-entry]');
  if (entry) entry.innerHTML = blRegistryEntry();
  if (!menu) return;
  const link = menu.querySelector('[data-lk="registry"]');
  if (owner && !link) {
    menu.setAttribute('aria-label', '外链');
    menu.insertAdjacentHTML('beforeend', `<a class="sn-subitem" data-lk="registry" href="#/links/registry" title="联合查重：查看历史记录和占位，添加禁投锁">
      <svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="6.8" cy="6.8" r="4.8"/><path d="m10.5 10.5 3.5 3.5M4.8 6.9l1.4 1.4 2.6-3"/></svg><span class="sn-l">联合查重</span></a>`);
  } else if (!owner) link?.remove();
  if (state.route?.name === 'links' && state.route.arg === 'registry') {
    menu.querySelectorAll('[data-lk]').forEach(a => {
      const active = a.dataset.lk === 'registry';
      a.classList.toggle('on', active);
      if (active) a.setAttribute('aria-current', 'page');
      else a.removeAttribute('aria-current');
    });
  }
}

async function blRegistryNav() {
  const route = state.route;
  const auth = await api('/api/auth/me');
  const owner = auth.enabled === true && auth.authed === true && document.documentElement.dataset.demo !== '1' && !state.overview?.setup?.demo;
  if (route === state.route) brSetNav(owner);
  return owner;
}

// 只传主机名，不把 URL 的参数、片段、路径写入请求或禁投记录。
function brHost(value) {
  const input = value.trim();
  if (!input || input.length > 500 || /[\s\\<>\p{Cc}\p{Cf}]/u.test(input)) return '';
  const authority = input.replace(/^https?:\/\//i, '').split(/[/?#]/, 1)[0];
  if (!authority || /[:@%]/.test(authority)) return '';
  try {
    const url = new URL(/^https?:\/\//i.test(input) ? input : `https://${input}`);
    const host = url.hostname.replace(/^(?:www\.)+/, '').replace(/\.$/, '');
    if (host.length > 116 || /\.(?:localhost|local|lan|internal|onion|invalid|test|example)$/.test(host) || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/.test(host)) return '';
    return host;
  } catch { return ''; }
}

function brTable(items) {
  const headers = ['目标站点', '目录域名', '状态', '记录人', '更新时间', '备注'];
  const rows = items.map(item => {
    const status = BR_STATES.has(item.status) ? item.status : 'unknown';
    const date = new Date(item.updatedAt);
    const when = item.updatedAt && Number.isFinite(date.getTime()) ? date.toLocaleString('zh-CN', {
      timeZone: DISPLAY_TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }) : '—';
    const cells = [
      `<b>${esc(item.site || item.siteId)}</b><small>${esc(item.engineId)} · ${esc(item.siteId)}</small>`,
      esc(item.source), `<span class="br-tag ${status}">${BR_STATES.get(status) || '未知 · 勿重投'}</span>`,
      esc(item.actor || '—'), esc(when), esc(item.note || '—'),
    ];
    return `<tr>${cells.map((cell, i) => `<td data-label="${headers[i]}"><div>${cell}</div></td>`).join('')}</tr>`;
  });
  return `<table class="dm-t br-table"><thead><tr>${headers.map(h => `<th scope="col">${h}</th>`).join('')}</tr></thead><tbody>${rows.join('')}</tbody></table>`;
}

async function blRenderRegistry() {
  const route = state.route;
  let stopped = false;
  const current = () => !stopped && state.route === route;
  const unavailable = message => {
    if (!current()) return;
    stopped = true;
    view.innerHTML = `<div class="empty bl-empty" role="alert"><b>${message}</b>暂不能判断是否重复，请勿投递。<div><a href="#/links" class="btn small">返回外链</a> <button class="btn small" data-br-retry>重试</button></div></div>`;
    $('[data-br-retry]').onclick = () => renderLinks('registry');
  };
  const denied = () => {
    if (!current()) return;
    brSetNav(false);
    unavailable('仅已登录的站长可查看');
  };
  const badHistory = '本站历史底表异常，无法判断是否重复，请停投并核对原记录。';
  const badGlobal = '部分站点的历史底表异常，无法查询全站台账，记录总数未知。请先选择单个站点精查或筛选，切勿据此投递。';
  const failure = (error, node, message) => {
    if (!current()) return;
    if ([401, 403, 'forbidden', 'denied'].includes(error?.status) || error?.reason === 'ops_site_not_allowed') return denied();
    if (error?.status === 'not_configured') return unavailable('联合查重未配置');
    if (!node) return unavailable('加载联合台账失败');
    if (error?.reason === 'invalid_backlink_history') message = node === list && !filters.siteId ? badGlobal : badHistory;
    node.innerHTML = `<p class="br-warn" role="alert">${message}</p>`;
  };
  const read = async params => {
    const data = await api(`${BR_PATH}?${new URLSearchParams({ limit: BR_LIMIT, offset: 0, ...params })}`);
    if (data.status !== 'ready') throw Object.assign(new Error('registry unavailable'), { status: data.status, reason: data.reason });
    if (!Array.isArray(data.sites) || !Array.isArray(data.items) || !Number.isSafeInteger(data.total) || data.total < data.items.length) throw new Error('invalid registry');
    return data;
  };
  view.innerHTML = '<div class="empty bl-empty" role="status">正在核对访问权限…</div>';
  let initial, sites;
  try {
    if (!await blRegistryNav()) return denied();
    if (!current()) return;
    view.innerHTML = '<div class="empty bl-empty" role="status">正在读取联合台账…</div>';
    try {
      initial = await read({});
      sites = initial.sites;
    } catch (error) {
      if (!current()) return;
      if (error.reason !== 'invalid_backlink_history') throw error;
      // 仅拿授权目录，不能把它当成没有历史记录的查询结果。
      const catalog = await api(`${BR_PATH}?scope=sites`);
      if (catalog.status !== 'ready' || !Array.isArray(catalog.sites)) return failure(catalog);
      sites = catalog.sites;
    }
  } catch (error) { return failure(error); }
  if (!current()) return;
  if (!sites.length) return unavailable('暂无可查的授权站点');
  const options = sites.map((site, i) => `<option value="${i}">${esc(site.domain || site.label || site.siteId)} · ${esc(site.engineId)} / ${esc(site.siteId)}</option>`).join('');
  const states = [...BR_STATES].map(([k, label]) => `<option value="${k}">${label}</option>`).join('');
  const scope = site => ({ engineId: site.engineId, siteId: site.siteId });
  view.innerHTML = `<div class="bl-page br-page">
    <div class="page-head bl-head"><div class="ph-title"><h1>联合查重</h1></div><p class="lede">仅查已授权站点的历史底表、占位和回执。禁投锁不计作投递。</p>
      <div class="bl-acts-top"><a class="btn small" href="#/links">付费外链</a><a class="btn small" href="#/links/free">免费外链</a></div></div>
    <section class="kb-list br-check" aria-label="精确查重">
      <form class="br-fields" data-br-check>
        <label class="bl-f">目标站点<select data-br-target required><option value="">选择站点</option>${options}</select></label>
        <label class="bl-f">目录域名或网址<input data-br-source required maxlength="500" placeholder="例如 directory.example.org/submit" autocomplete="off" spellcheck="false" inputmode="url"></label>
        <button class="btn primary" type="submit">精确查重</button>
      </form>
      <p class="br-help">按站点和目录主机名查全部状态，不受下方筛选影响。忽略 www、路径和参数；旧域、别名和代填表单须另核原品牌。</p>
      <div data-br-result aria-live="polite"></div>
    </section>
    <p class="br-help">未命中不代表可投。还须核对本地台账和历史任务，信息不全或冲突时停投。新投前占位和回执由 AGY 使用绑定身份的 MCP 完成，本页不向外部提交。</p>
    <div class="kb-sec bl-sec"><h2>联合台账</h2><span class="grow"></span><span class="br-zone">时间：${esc(DISPLAY_TZ)}</span></div>
    <form class="br-fields br-filters" data-br-filter>
      <label class="bl-f">站点<select data-br-site><option value="">全部授权站点</option>${options}</select></label>
      <label class="bl-f">状态<select data-br-status><option value="">全部状态</option>${states}</select></label>
      <label class="bl-f">关键词<input type="search" data-br-query maxlength="120" placeholder="模糊搜索台账" autocomplete="off"></label>
      <button class="btn" type="submit">筛选 / 刷新</button>
    </form>
    <div data-br-list class="kb-list br-list" aria-live="polite"></div>
  </div>`;

  const list = $('[data-br-list]');
  let listSeq = 0, checkSeq = 0, filters = {}, writing = false;
  function showList(data, offset) {
    const { total, items } = data;
    const range = items.length ? `${offset + 1}–${offset + items.length} / 共 ${total} 条` : `共 ${total} 条`;
    list.innerHTML = `${items.length ? brTable(items) : '<p class="empty bl-empty">当前范围没有记录，请用上方精确查重核对。</p>'}
      <div class="br-pager"><span>${range}</span><button class="btn small" data-br-prev ${offset ? '' : 'disabled'}>上一页</button><button class="btn small" data-br-next ${offset + items.length < total ? '' : 'disabled'}>下一页</button></div>`;
    $('[data-br-prev]').onclick = () => loadList(Math.max(0, offset - BR_LIMIT));
    $('[data-br-next]').onclick = () => loadList(offset + BR_LIMIT);
  }
  async function loadList(offset = 0) {
    const seq = ++listSeq;
    list.innerHTML = '<p class="empty bl-empty">正在刷新…</p>';
    try {
      const data = await read({ ...filters, offset });
      if (current() && seq === listSeq) showList(data, offset);
    } catch (error) { if (seq === listSeq) failure(error, list, '刷新失败，请重新筛选。'); }
  }
  $('[data-br-filter]').onsubmit = event => {
    event.preventDefault();
    const site = sites[$('[data-br-site]').value];
    const status = $('[data-br-status]').value;
    const q = $('[data-br-query]').value.trim();
    filters = { ...(site ? scope(site) : {}), ...(status ? { status } : {}), ...(q ? { q } : {}) };
    return loadList();
  };
  if (initial) showList(initial, 0);
  else failure(null, list, badGlobal);

  const target = $('[data-br-target]'), source = $('[data-br-source]'), result = $('[data-br-result]');
  target.onchange = source.oninput = () => { ++checkSeq; result.innerHTML = ''; };
  $('[data-br-check]').onsubmit = async event => {
    event.preventDefault();
    if (!current() || writing) return;
    const seq = ++checkSeq;
    const site = sites[target.value], host = brHost(source.value);
    if (!site || !host) return failure(null, result, '请选择站点，填写有效的目录域名或 HTTP(S) 网址。');
    const valid = () => current() && seq === checkSeq && sites[target.value] === site && brHost(source.value) === host;
    const key = { ...scope(site), source: host };
    const label = `${site.domain || site.label || site.siteId} × ${host}`;
    result.innerHTML = '<p>正在查全部状态…</p>';
    try {
      const data = await read(key);
      if (!valid()) return;
      const checked = data.sites.find(s => s.engineId === site.engineId && s.siteId === site.siteId);
      if (!checked) return denied();
      const coverage = checked.hasIndex === true ? '已含导入的历史底表。' : '<strong class="br-warn">缺少已确认的历史导入，不可直接新投。</strong>';
      if (data.total) {
        result.innerHTML = `<p class="br-warn"><b>${esc(label)}</b> 已有记录，勿重投。请核对原回执。${coverage}</p>${brTable(data.items)}`;
        return;
      }
      result.innerHTML = `<p><b>${esc(label)}</b> 在联合台账中未命中，仍需核对本地记录。${coverage}</p>
        <details><summary>添加禁投锁</summary>
          <form class="br-fields br-hold" data-br-hold><label class="bl-f">禁投原因（请勿填写网址、邮箱或凭据）<input data-br-note required maxlength="500" autocomplete="off"></label>
            <button class="btn" type="submit">确认禁投</button></form>
          <p class="br-warn" role="alert" data-br-note-error></p>
        </details>`;
      $('[data-br-hold]').onsubmit = async ev => {
        ev.preventDefault();
        if (!valid() || writing) return;
        const note = $('[data-br-note]').value.trim();
        const hint = $('[data-br-note-error]');
        hint.textContent = '';
        if (!note || note.length > 500 || /[<>\p{Cc}\p{Cf}]|https?:\/\/|\S+@\S+|\bBearer\s+\S|\b(?:api[-_ ]?key|authorization|secret|password|credential|cookie|token)\s*[:=]/iu.test(note)) {
          hint.textContent = '请输入 1 至 500 字的纯文本原因，不要填写网址、邮箱或凭据。';
          return;
        }
        if (!window.confirm(`确认将 ${label} 设为禁投？只写入共享台账，不向外部提交。现有记录不会被覆盖，本页无法解锁。`)) return;
        writing = true;
        target.disabled = source.disabled = true;
        result.innerHTML = '<p>正在添加禁投锁…</p>';
        try {
          const receipt = await api(`${BR_PATH}/hold`, { method: 'POST', body: { ...key, note } });
          if (!valid()) return;
          const duplicate = receipt.reason === 'backlink_already_locked' || (receipt.status === 'ready' && receipt.duplicate === true);
          const item = receipt.item;
          const added = receipt.status === 'ready' && receipt.duplicate === false && receipt.acquired === false && item?.status === 'blocked'
            && item.engineId === key.engineId && item.siteId === key.siteId && item.source === key.source;
          if (!duplicate && !added) return failure(receipt, result, receipt.reason === 'invalid_backlink_change' ? '请核对域名及禁投原因后重新查重。' : '未能确认写入结果，请重新查重，不要重复操作。');
          result.innerHTML = `<p><b>${esc(label)}</b> ${duplicate ? '已有记录，未新增或覆盖。' : '已加禁投锁，未向外部提交。'}</p>`;
          await loadList();
        } catch (error) {
          if (valid()) failure(error, result, error.status === 400 ? '禁投原因须为纯文本，不含网址、邮箱或凭据。请重新查重。' : '未能确认写入结果，请重新查重，不要重复操作。');
        } finally {
          ++checkSeq;
          writing = false;
          target.disabled = source.disabled = false;
        }
      };
    } catch (error) { if (valid()) failure(error, result, '查重失败，请勿投递。请稍后重新查重。'); }
  };
}
