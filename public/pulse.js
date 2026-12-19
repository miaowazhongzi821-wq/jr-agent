/* inf-agent Portfolio Pulse (Slice A) — classic browser script exposing window.InfPulse */
(function () {
  'use strict';

  const LS_DAYS = 'inf.pulse.days';
  const LS_THRESHOLD = 'inf.pulse.thresholdPct';
  const LS_STARRED = 'inf.pulse.starred';
  const LS_BOOKMARKS = 'inf.pulse.bookmarks';
  const LS_METRIC = 'inf.pulse.metric';
  const LS_ONLY_STARRED = 'inf.pulse.onlyStarred';

  const ALLOWED_DAYS = [1, 7, 28, 90];
  const METRICS = [
    { key: 'googleClicks', source: 'google', field: 'clicks', label: 'Google 点击', unit: 'clicks', unitLabel: '点击' },
    { key: 'googleImpressions', source: 'google', field: 'impressions', label: 'Google 曝光', unit: 'impressions', unitLabel: '曝光' },
    { key: 'bingClicks', source: 'bing', field: 'clicks', label: 'Bing 点击', unit: 'clicks', unitLabel: '点击' },
    { key: 'bingImpressions', source: 'bing', field: 'impressions', label: 'Bing 曝光', unit: 'impressions', unitLabel: '曝光' },
    { key: 'pvuvUvDailySum', source: 'pvuv', field: 'uvDailySum', label: 'PVUV 每日 UV', unit: 'uv_daily_sum', unitLabel: '每日 UV 累加' },
  ];

  const esc = (s) =>
    String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

  const readJson = (key, fallback) => {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch {
      return fallback;
    }
  };
  const writeJson = (key, val) => {
    try { localStorage.setItem(key, JSON.stringify(val)); } catch { /* ignore quota */ }
  };

  const clampDays = (d) => {
    const n = Number(d);
    return ALLOWED_DAYS.includes(n) ? n : 7;
  };

  const fmtNum = (n) => {
    if (n === null || n === undefined || !Number.isFinite(n)) return '—';
    return Math.abs(n) >= 1000 ? Math.round(n).toLocaleString('en-US') : (Number.isInteger(n) ? String(n) : n.toFixed(1));
  };

  const fmtSigned = (n) => {
    if (n === null || n === undefined || !Number.isFinite(n)) return '—';
    if (n === 0) return '0';
    return (n > 0 ? '+' : '') + fmtNum(n);
  };

  const fmtPct = (pct) => {
    if (pct === null || pct === undefined || !Number.isFinite(pct)) return '—';
    const v = Math.round(pct * 1000) / 10;
    return (v > 0 ? '+' : '') + v + '%';
  };

  const metricMeta = (key) => METRICS.find((m) => m.key === key) || METRICS[0];

  const safeKey = (raw) => {
    const cleaned = String(raw || '')
      .toLowerCase()
      .replace(/[^a-z0-9._:-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 90);
    return cleaned || 'pulse-task';
  };

  const shortDate = (iso) => (typeof iso === 'string' && iso.length >= 10 ? iso.slice(5, 10) : '—');

  function sparkSvg(series, tone) {
    const pts = Array.isArray(series) ? series.filter((p) => p && typeof p.value === 'number' && Number.isFinite(p.value)) : [];
    if (pts.length < 2) return '<span class="inf-pulse-spark-empty">—</span>';
    const w = 78;
    const h = 24;
    const pad = 2;
    const vals = pts.map((p) => p.value);
    const min = Math.min(...vals);
    const max = Math.max(...vals);
    const span = max - min || 1;
    const coords = pts.map((p, i) => {
      const x = pad + (i / (pts.length - 1)) * (w - pad * 2);
      const y = h - pad - ((p.value - min) / span) * (h - pad * 2);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    });
    const stroke = tone === 'up' ? 'var(--pulse-up)' : tone === 'down' ? 'var(--over, #f27d72)' : 'var(--ink-3, #8e8a81)';
    return (
      `<svg class="inf-pulse-spark" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" aria-hidden="true">` +
      `<polyline fill="none" stroke="${stroke}" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" points="${coords.join(' ')}" />` +
      `</svg>`
    );
  }

  function callApi(url, opts) {
    if (typeof window.api === 'function') return window.api(url, opts);
    return fetch(url, {
      method: opts?.method || 'GET',
      headers: opts?.method && opts.method !== 'GET' ? { 'Content-Type': 'application/json' } : undefined,
      body: opts?.body ? JSON.stringify(opts.body) : undefined,
    }).then(async (res) => {
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw Object.assign(new Error(data.error || `请求失败 ${res.status}`), { status: res.status });
      return data;
    });
  }

  function mount(root) {
    if (!root) return;

    const st = {
      days: clampDays(readJson(LS_DAYS, 7)),
      thresholdPct: Math.max(5, Math.min(500, Number(readJson(LS_THRESHOLD, 30)) || 30)),
      metric: METRICS.some((m) => m.key === readJson(LS_METRIC, 'googleClicks')) ? readJson(LS_METRIC, 'googleClicks') : 'googleClicks',
      onlyStarred: Boolean(readJson(LS_ONLY_STARRED, false)),
      starred: new Set(Array.isArray(readJson(LS_STARRED, [])) ? readJson(LS_STARRED, []) : []),
      bookmarks: Array.isArray(readJson(LS_BOOKMARKS, [])) ? readJson(LS_BOOKMARKS, []) : [],
      data: null,
      loading: false,
      error: null,
      selectedDomain: null,
      snapshot: null,
      snapshotLoading: false,
      snapshotError: null,
      proposeState: {}, // domain -> { busy, msg, ok }
      reqSeq: 0,
      snapSeq: 0,
    };

    const saveStarred = () => writeJson(LS_STARRED, [...st.starred]);
    const saveBookmarks = () => writeJson(LS_BOOKMARKS, st.bookmarks.slice(0, 200));

    const isBookmarked = (site, kind, value) =>
      st.bookmarks.some((b) => b.site === site && b.kind === kind && b.value === value);

    function toggleBookmark(site, kind, value) {
      const idx = st.bookmarks.findIndex((b) => b.site === site && b.kind === kind && b.value === value);
      if (idx >= 0) st.bookmarks.splice(idx, 1);
      else st.bookmarks.unshift({ site, kind, value, savedAt: new Date().toISOString() });
      saveBookmarks();
      render();
    }

    function passesThreshold(item) {
      if (!item) return false;
      if (item.pct === null) return true; // 0 -> >0 new activity always visible
      return Math.abs(item.pct * 100) >= st.thresholdPct;
    }

    function filterByStar(list) {
      if (!st.onlyStarred) return list;
      return list.filter((x) => st.starred.has(x.domain));
    }

    async function loadPulse() {
      const seq = ++st.reqSeq;
      st.loading = true;
      st.error = null;
      render();
      try {
        const res = await callApi(`/api/inf/pulse?days=${encodeURIComponent(st.days)}`);
        if (!root.isConnected || seq !== st.reqSeq) return;
        st.data = res;
        st.loading = false;
        render();
      } catch (err) {
        if (!root.isConnected || seq !== st.reqSeq) return;
        st.error = err?.message || '加载失败';
        st.loading = false;
        render();
      }
    }

    async function openSite(domain) {
      if (st.selectedDomain === domain) {
        st.selectedDomain = null;
        st.snapshot = null;
        st.snapshotError = null;
        render();
        return;
      }
      st.selectedDomain = domain;
      st.snapshot = null;
      st.snapshotError = null;
      st.snapshotLoading = true;
      const seq = ++st.snapSeq;
      render();

      const siteObj = (st.data?.sites || []).find((s) => s.domain === domain);
      const endDate =
        siteObj?.google?.settledEnd ||
        siteObj?.bing?.settledEnd ||
        st.data?.sources?.google?.settledEnd ||
        st.data?.sources?.bing?.settledEnd ||
        new Date().toISOString().slice(0, 10);
      const dEnd = new Date(endDate + 'T00:00:00Z');
      const dStart = new Date(dEnd.getTime() - (Math.min(st.days, 90) - 1) * 86_400_000);
      const startDate = dStart.toISOString().slice(0, 10);

      try {
        const qs = `site=${encodeURIComponent(domain)}&start_date=${encodeURIComponent(startDate)}&end_date=${encodeURIComponent(endDate)}`;
        const snap = await callApi(`/api/inf/snapshot?${qs}`);
        if (!root.isConnected || seq !== st.snapSeq) return;
        st.snapshot = snap;
        st.snapshotLoading = false;
        render();
      } catch (err) {
        if (!root.isConnected || seq !== st.snapSeq) return;
        st.snapshotError = err?.message || '站点明细加载失败';
        st.snapshotLoading = false;
        render();
      }
    }

    async function proposeTask(siteDomain, metricKey) {
      const m = metricMeta(metricKey);
      const siteObj = (st.data?.sites || []).find((s) => s.domain === siteDomain);
      const stat = siteObj?.[m.source]?.[m.field];
      const settled = siteObj?.[m.source]?.settledEnd || st.data?.sources?.[m.source]?.settledEnd || 'latest';
      const direction = stat && stat.delta !== null && stat.delta < 0 ? 'drop' : 'check';
      const key = safeKey(`pulse:${siteDomain}:${m.source}:${m.field}:${direction}:${st.days}d:${settled}`);
      const deltaTxt = stat ? `${fmtNum(stat.previous)} → ${fmtNum(stat.current)} (${fmtPct(stat.pct)})` : '异常波动';
      const title = `${siteDomain} ${m.label}${direction === 'drop' ? '下跌复盘' : '波动核查'}（近${st.days}天）`;
      const detail = `站群脉搏发现 ${siteDomain} 的 ${m.label} 出现变化：${deltaTxt}，结算截至 ${settled}。请核查查询词、页面 CTR 与索引状态。`;
      const acceptance = `在 #/site/${siteDomain} 完成根因记录（词/页维度），并明确是否需要改动 TDH、内链或提交补收录。`;

      st.proposeState[siteDomain] = { busy: true, msg: '提交中…', ok: null };
      render();
      try {
        const res = await callApi('/api/inf/propose', {
          method: 'POST',
          body: { site: siteDomain, key, title, detail, acceptance },
        });
        if (!root.isConnected) return;
        if (res.duplicate) {
          st.proposeState[siteDomain] = { busy: false, msg: `已存在待办 #${res.task?.id ?? ''}`.trim(), ok: true };
        } else {
          st.proposeState[siteDomain] = { busy: false, msg: `已创建待办 #${res.task?.id ?? ''}`.trim(), ok: true };
        }
        render();
      } catch (err) {
        if (!root.isConnected) return;
        st.proposeState[siteDomain] = { busy: false, msg: err?.message || '提交失败', ok: false };
        render();
      }
    }

    function renderSourcePill(label, info) {
      if (!info) return '';
      const ok = info.status === 'ready';
      const cov = `${info.archivedSites ?? 0}/${info.totalSites ?? 0} 站`;
      const end = info.settledEnd ? `结算 ${shortDate(info.settledEnd)}` : '未结算';
      return (
        `<span class="inf-pulse-pill ${ok ? 'is-ok' : 'is-warn'}" title="${esc(label)} 最新 ${esc(info.latestDate || '—')} · ${esc(end)}">` +
        `<b>${esc(label)}</b> ${esc(cov)} · ${esc(end)}` +
        `</span>`
      );
    }

    function renderKpiCard(title, metric, note) {
      const m = metric || {};
      const dir = m.delta === null ? 'flat' : m.delta > 0 ? 'up' : m.delta < 0 ? 'down' : 'flat';
      return (
        `<div class="inf-pulse-kpi">` +
        `<div class="inf-pulse-kpi-label">${esc(title)}</div>` +
        `<div class="inf-pulse-kpi-val">${esc(fmtNum(m.current))}</div>` +
        `<div class="inf-pulse-kpi-meta">` +
        `<span class="inf-pulse-delta is-${dir}">${esc(fmtSigned(m.delta))} (${esc(fmtPct(m.pct))})</span>` +
        `<span class="inf-pulse-kpi-prev">前期 ${esc(fmtNum(m.previous))}</span>` +
        `</div>` +
        (note ? `<div class="inf-pulse-kpi-note">${esc(note)}</div>` : '') +
        `</div>`
      );
    }

    function renderBoard(title, items, tone, unitLabel) {
      const maxVal = items.reduce((mx, x) => Math.max(mx, x.current || 0, x.previous || 0), 0) || 1;
      const body = items.length
        ? items
            .map((it) => {
              const prevW = Math.max(2, Math.round(((it.previous || 0) / maxVal) * 100));
              const curW = Math.max(2, Math.round(((it.current || 0) / maxVal) * 100));
              const starred = st.starred.has(it.domain);
              const selected = st.selectedDomain === it.domain;
              return (
                `<div class="inf-pulse-row ${selected ? 'is-selected' : ''}" data-open-site="${esc(it.domain)}" role="button" tabindex="0">` +
                `<div class="inf-pulse-row-top">` +
                `<button type="button" class="inf-pulse-star ${starred ? 'is-on' : ''}" data-star="${esc(it.domain)}" title="${starred ? '取消关注' : '关注站点'}" aria-label="${starred ? '取消关注' : '关注站点'}">★</button>` +
                `<span class="inf-pulse-domain pv-name">${esc(it.domain)}</span>` +
                `<span class="inf-pulse-delta is-${tone}">${esc(fmtSigned(it.delta))} <small>${esc(fmtPct(it.pct))}</small></span>` +
                `</div>` +
                `<div class="inf-pulse-row-mid">` +
                `<div class="inf-pulse-bars" aria-label="前期 ${esc(fmtNum(it.previous))} 到 当前 ${esc(fmtNum(it.current))}">` +
                `<div class="inf-pulse-bar-track"><span class="inf-pulse-bar-prev" style="width:${prevW}%"></span></div>` +
                `<div class="inf-pulse-bar-track"><span class="inf-pulse-bar-cur is-${tone}" style="width:${curW}%"></span></div>` +
                `</div>` +
                `<div class="inf-pulse-pair">${esc(fmtNum(it.previous))} → <b>${esc(fmtNum(it.current))}</b> <small>${esc(unitLabel)}</small></div>` +
                sparkSvg(it.series, tone) +
                `</div>` +
                `</div>`
              );
            })
            .join('')
        : `<div class="inf-pulse-empty-mini">当前阈值（≥${esc(st.thresholdPct)}%）与筛选条件下无上榜站点</div>`;

      return (
        `<section class="inf-pulse-board">` +
        `<div class="inf-pulse-board-head">` +
        `<h3>${esc(title)} <small>${esc(unitLabel)}</small></h3>` +
        `<span class="inf-pulse-count">${items.length}</span>` +
        `</div>` +
        `<div class="inf-pulse-board-list">${body}</div>` +
        `</section>`
      );
    }

    function renderSnapshotDrawer() {
      const domain = st.selectedDomain;
      if (!domain) return '';
      const pState = st.proposeState[domain];
      const activeMeta = metricMeta(st.metric);
      let bodyHtml = '';
      if (st.snapshotLoading) {
        bodyHtml = `<div class="inf-pulse-drawer-state">正在读取 ${esc(domain)} 明细…</div>`;
      } else if (st.snapshotError) {
        bodyHtml = `<div class="inf-pulse-drawer-state is-err">${esc(st.snapshotError)}</div>`;
      } else if (st.snapshot) {
        const g = st.snapshot.sources?.google;
        const b = st.snapshot.sources?.bing;
        const renderTable = (label, sourceKey, kind, rows) => {
          if (!Array.isArray(rows) || !rows.length) {
            return `<div class="inf-pulse-subblock"><h4>${esc(label)}</h4><p class="inf-pulse-muted">当前窗口暂无数据</p></div>`;
          }
          const trs = rows
            .slice(0, 6)
            .map((r) => {
              const saved = isBookmarked(domain, `${sourceKey}-${kind}`, r.key);
              return (
                `<tr>` +
                `<td class="inf-pulse-td-key" title="${esc(r.key)}">${esc(r.key)}</td>` +
                `<td>${esc(fmtNum(r.clicks))}</td>` +
                `<td>${esc(fmtNum(r.impressions))}</td>` +
                `<td>${r.position ? esc(String(r.position)) : '—'}</td>` +
                `<td><button type="button" class="inf-pulse-bm ${saved ? 'is-on' : ''}" data-bm-site="${esc(domain)}" data-bm-kind="${esc(sourceKey + '-' + kind)}" data-bm-val="${esc(r.key)}">${saved ? '已收藏' : '收藏'}</button></td>` +
                `</tr>`
              );
            })
            .join('');
          return (
            `<div class="inf-pulse-subblock">` +
            `<h4>${esc(label)}</h4>` +
            `<table class="inf-pulse-table"><thead><tr><th>对象</th><th>点击</th><th>曝光</th><th>排名</th><th></th></tr></thead><tbody>${trs}</tbody></table>` +
            `</div>`
          );
        };
        bodyHtml =
          `<div class="inf-pulse-drawer-grid">` +
          renderTable('Google 热门查询词', 'google', 'query', g?.data?.topQueries) +
          renderTable('Google 热门页面', 'google', 'page', g?.data?.topPages) +
          renderTable('Bing 热门查询词（周）', 'bing', 'query', b?.data?.topQueries) +
          renderTable('Bing 热门页面（周）', 'bing', 'page', b?.data?.topPages) +
          `</div>`;
      }

      return (
        `<aside class="inf-pulse-drawer" aria-label="站点下钻明细">` +
        `<div class="inf-pulse-drawer-head">` +
        `<div>` +
        `<h3 class="pv-name">${esc(domain)}</h3>` +
        `<p class="inf-pulse-muted">当前指标：${esc(activeMeta.label)} · 近 ${esc(st.days)} 天已结算窗口</p>` +
        `</div>` +
        `<div class="inf-pulse-drawer-actions">` +
        `<button type="button" class="btn primary small" data-propose="${esc(domain)}" ${pState?.busy ? 'disabled' : ''}>转为待办</button>` +
        `<a class="btn small" href="#/site/${encodeURIComponent(domain)}">打开站点页</a>` +
        `<button type="button" class="btn small" data-close-drawer>关闭</button>` +
        `</div>` +
        `</div>` +
        (pState?.msg ? `<div class="inf-pulse-propose-msg ${pState.ok === false ? 'is-err' : 'is-ok'}">${esc(pState.msg)}</div>` : '') +
        bodyHtml +
        `</aside>`
      );
    }

    function render() {
      const data = st.data;
      const activeMeta = metricMeta(st.metric);
      const incompleteDate = data?.sources?.google?.incompleteDate;

      let contentHtml = '';
      if (st.loading && !data) {
        contentHtml = `<div class="inf-pulse-state">正在计算站群脉搏（只读本地归档）…</div>`;
      } else if (st.error) {
        contentHtml =
          `<div class="inf-pulse-state is-err">` +
          `<p>${esc(st.error)}</p>` +
          `<button type="button" class="btn small" data-retry>重试</button>` +
          `</div>`;
      } else if (!data || data.status === 'not_configured') {
        contentHtml =
          `<div class="inf-pulse-state">` +
          `<b>尚未配置站群归档数据源</b>` +
          `<p>请先完成站点清单与 GSC / Bing / GFS 本地归档同步，再回来查看站群脉搏。</p>` +
          `</div>`;
      } else if (data.status === 'empty') {
        contentHtml =
          `<div class="inf-pulse-state">` +
          `<b>归档中暂无可比较的数据</b>` +
          `<p>站点已配置（${esc(data.summary?.totalSites ?? 0)} 个），但当前时间窗内无日度归档行。</p>` +
          `</div>`;
      } else {
        const gainersRaw = filterByStar(data.gainers?.[st.metric] || []);
        const declinersRaw = filterByStar(data.decliners?.[st.metric] || []);
        const gainers = gainersRaw.filter(passesThreshold);
        const decliners = declinersRaw.filter(passesThreshold);
        const missingList = filterByStar(data.missing || []);
        const siteRows = filterByStar(data.sites || []);

        const s = data.summary || {};
        const kpiHtml =
          `<div class="inf-pulse-kpis">` +
          renderKpiCard('Google 点击', s.googleClicks, '单位：clicks（已剔除未完成尾日）') +
          renderKpiCard('Google 曝光', s.googleImpressions, '单位：impressions') +
          renderKpiCard('Bing 点击', s.bingClicks, '单位：clicks（独立口径）') +
          renderKpiCard('Bing 曝光', s.bingImpressions, '单位：impressions') +
          renderKpiCard('PVUV 每日 UV 累加', s.pvuvUvDailySum, '非跨天去重人数（uv_daily_sum）') +
          `<div class="inf-pulse-kpi is-muted">` +
          `<div class="inf-pulse-kpi-label">收益</div>` +
          `<div class="inf-pulse-kpi-val">${esc(s.revenue?.label || '待接入')}</div>` +
          `<div class="inf-pulse-kpi-note">暂未接入支付/广告收益源</div>` +
          `</div>` +
          `</div>`;

        const metricTabsHtml = METRICS.map(
          (m) =>
            `<button type="button" class="inf-pulse-tab ${st.metric === m.key ? 'is-on' : ''}" data-metric="${esc(m.key)}">${esc(m.label)}</button>`,
        ).join('');

        const controlsHtml =
          `<div class="inf-pulse-controls">` +
          `<div class="inf-pulse-tabs" role="tablist" aria-label="切换指标单位">${metricTabsHtml}</div>` +
          `<div class="inf-pulse-filters">` +
          `<label class="inf-pulse-thresh">波动阈值 ≥ <input type="number" min="5" max="500" step="5" value="${esc(st.thresholdPct)}" data-threshold aria-label="波动百分比阈值"> %</label>` +
          `<button type="button" class="inf-pulse-toggle ${st.onlyStarred ? 'is-on' : ''}" data-only-starred>仅看关注 (${st.starred.size})</button>` +
          `<button type="button" class="btn small" data-retry>刷新</button>` +
          `</div>` +
          `</div>`;

        const boardsHtml =
          `<div class="inf-pulse-boards">` +
          renderBoard('增长榜', gainers, 'up', activeMeta.unitLabel) +
          renderBoard('下跌榜', decliners, 'down', activeMeta.unitLabel) +
          `</div>`;

        const missingHtml = missingList.length
          ? `<section class="inf-pulse-missing">` +
            `<div class="inf-pulse-missing-head"><h3>缺归档 ≠ 零曝光</h3><span>${missingList.length} 站</span></div>` +
            `<div class="inf-pulse-missing-list">` +
            missingList
              .map(
                (m) =>
                  `<span class="inf-pulse-missing-chip pv-name" data-open-site="${esc(m.domain)}">` +
                  `${esc(m.domain)} <small>缺 ${esc((m.missingSources || []).join(' / '))}</small>` +
                  `</span>`,
              )
              .join('') +
            `</div>` +
            `</section>`
          : '';

        const sitesTableHtml = siteRows.length
          ? `<section class="inf-pulse-sites">` +
            `<div class="inf-pulse-sites-head"><h3>全站快照（点击行展开下钻）</h3><span>${siteRows.length} 站</span></div>` +
            `<div class="inf-pulse-table-wrap"><table class="inf-pulse-table is-sites">` +
            `<thead><tr><th></th><th>站点</th><th>Google 点击</th><th>Google 曝光</th><th>Bing 点击</th><th>PVUV 每日 UV</th><th>状态</th></tr></thead>` +
            `<tbody>` +
            siteRows
              .map((row) => {
                const gc = row.google?.clicks;
                const gi = row.google?.impressions;
                const bc = row.bing?.clicks;
                const pv = row.pvuv?.uvDailySum;
                const starred = st.starred.has(row.domain);
                const selected = st.selectedDomain === row.domain;
                const hi = (row.alerts || []).filter((a) => a.severity === 'high' || a.severity === 'medium');
                const badge = hi.length
                  ? `<span class="inf-pulse-badge is-warn">${esc(hi.length)} 告警</span>`
                  : row.missingSources?.length
                  ? `<span class="inf-pulse-badge is-info">缺 ${esc(row.missingSources.length)}</span>`
                  : `<span class="inf-pulse-badge is-ok">正常</span>`;
                const cell = (m) =>
                  m && m.current !== null
                    ? `${esc(fmtNum(m.current))} <small class="inf-pulse-inline-pct ${m.pct > 0 ? 'is-up' : m.pct < 0 ? 'is-down' : ''}">${esc(fmtPct(m.pct))}</small>`
                    : '<span class="inf-pulse-muted">—</span>';
                return (
                  `<tr class="${selected ? 'is-selected' : ''}" data-open-site="${esc(row.domain)}">` +
                  `<td><button type="button" class="inf-pulse-star ${starred ? 'is-on' : ''}" data-star="${esc(row.domain)}" aria-label="关注">★</button></td>` +
                  `<td class="inf-pulse-domain pv-name">${esc(row.domain)}</td>` +
                  `<td>${cell(gc)}</td>` +
                  `<td>${cell(gi)}</td>` +
                  `<td>${cell(bc)}</td>` +
                  `<td>${cell(pv)}</td>` +
                  `<td>${badge}</td>` +
                  `</tr>`
                );
              })
              .join('') +
            `</tbody></table></div></section>`
          : '';

        const bookmarksHtml = st.bookmarks.length
          ? `<section class="inf-pulse-bookmarks">` +
            `<div class="inf-pulse-missing-head"><h3>已收藏查询词 / 页面</h3><span>${st.bookmarks.length}</span></div>` +
            `<div class="inf-pulse-missing-list">` +
            st.bookmarks
              .slice(0, 12)
              .map(
                (b) =>
                  `<span class="inf-pulse-missing-chip">` +
                  `<b class="pv-name">${esc(b.site)}</b> · ${esc(b.value)} ` +
                  `<button type="button" class="inf-pulse-x" data-bm-site="${esc(b.site)}" data-bm-kind="${esc(b.kind)}" data-bm-val="${esc(b.value)}" aria-label="移除收藏">×</button>` +
                  `</span>`,
              )
              .join('') +
            `</div></section>`
          : '';

        contentHtml =
          kpiHtml +
          controlsHtml +
          boardsHtml +
          renderSnapshotDrawer() +
          missingHtml +
          sitesTableHtml +
          bookmarksHtml +
          `<p class="inf-pulse-basis">${esc(data.basis || '')}</p>`;
      }

      const dayBtns = ALLOWED_DAYS.map(
        (d) =>
          `<button type="button" class="${st.days === d ? 'on' : ''}" data-days="${d}">${d}天</button>`,
      ).join('');

      root.innerHTML =
        `<div class="inf-pulse-wrap">` +
        `<div class="inf-pulse-pv-notice">展示模式已开启：站点域名、查询词与明细已隐藏。</div>` +
        `<header class="inf-pulse-head">` +
        `<div class="inf-pulse-title-group">` +
        `<h2>站群脉搏</h2>` +
        `<div class="inf-pulse-pills">` +
        (data?.sources ? renderSourcePill('Google', data.sources.google) : '') +
        (data?.sources ? renderSourcePill('Bing', data.sources.bing) : '') +
        (data?.sources ? renderSourcePill('PVUV', data.sources.pvuv) : '') +
        (incompleteDate ? `<span class="inf-pulse-pill is-warn">GSC 已剔除 ${esc(shortDate(incompleteDate))} 起未完成尾日</span>` : '') +
        `<span class="inf-pulse-pill">收益：待接入</span>` +
        `</div>` +
        `</div>` +
        `<div class="seg inf-pulse-days" role="group" aria-label="时间范围">${dayBtns}</div>` +
        `</header>` +
        contentHtml +
        `</div>`;
    }

    root.addEventListener('click', (e) => {
      const daysBtn = e.target.closest('[data-days]');
      if (daysBtn) {
        const next = clampDays(daysBtn.getAttribute('data-days'));
        if (next !== st.days) {
          st.days = next;
          writeJson(LS_DAYS, next);
          st.selectedDomain = null;
          st.snapshot = null;
          loadPulse();
        }
        return;
      }

      const retryBtn = e.target.closest('[data-retry]');
      if (retryBtn) {
        loadPulse();
        return;
      }

      const metricBtn = e.target.closest('[data-metric]');
      if (metricBtn) {
        st.metric = metricBtn.getAttribute('data-metric');
        writeJson(LS_METRIC, st.metric);
        render();
        return;
      }

      const onlyBtn = e.target.closest('[data-only-starred]');
      if (onlyBtn) {
        st.onlyStarred = !st.onlyStarred;
        writeJson(LS_ONLY_STARRED, st.onlyStarred);
        render();
        return;
      }

      const starBtn = e.target.closest('[data-star]');
      if (starBtn) {
        e.stopPropagation();
        const domain = starBtn.getAttribute('data-star');
        if (st.starred.has(domain)) st.starred.delete(domain);
        else st.starred.add(domain);
        saveStarred();
        render();
        return;
      }

      const bmBtn = e.target.closest('[data-bm-site]');
      if (bmBtn) {
        e.stopPropagation();
        toggleBookmark(
          bmBtn.getAttribute('data-bm-site'),
          bmBtn.getAttribute('data-bm-kind'),
          bmBtn.getAttribute('data-bm-val'),
        );
        return;
      }

      const proposeBtn = e.target.closest('[data-propose]');
      if (proposeBtn) {
        proposeTask(proposeBtn.getAttribute('data-propose'), st.metric);
        return;
      }

      if (e.target.closest('[data-close-drawer]')) {
        st.selectedDomain = null;
        st.snapshot = null;
        st.snapshotError = null;
        render();
        return;
      }

      const openEl = e.target.closest('[data-open-site]');
      if (openEl) {
        openSite(openEl.getAttribute('data-open-site'));
      }
    });

    root.addEventListener('change', (e) => {
      const th = e.target.closest('[data-threshold]');
      if (th) {
        const val = Math.max(5, Math.min(500, Number(th.value) || 30));
        st.thresholdPct = val;
        writeJson(LS_THRESHOLD, val);
        render();
      }
    });

    root.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        const openEl = e.target.closest('[data-open-site]');
        if (openEl && !e.target.closest('button')) {
          e.preventDefault();
          openSite(openEl.getAttribute('data-open-site'));
        }
      }
    });

    render();
    loadPulse();
  }

  window.InfPulse = { mount };
})();
