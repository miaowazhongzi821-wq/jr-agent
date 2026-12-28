/* 站点日历（#/calendar）：按月查看各站每天真实做了什么，支持按站点、动作类型与执行 Agent 筛选。
   默认只看「已执行」动作，主卡片直白展示中文结论，原始日志收纳进展开区。
   classic script，挂在 window.InfSiteCalendar.mount(root, ym) */
(function () {
  'use strict';

  const TYPES = [
    { key: 'launch', label: '上线', desc: '新站首次发布上线', colorVar: 'var(--cal-launch)' },
    { key: 'release', label: '发版', desc: '改站或更新后发布新版本', colorVar: 'var(--cal-release)' },
    { key: 'backlink', label: '外链', desc: '发布免费/付费外链或复查存活', colorVar: 'var(--cal-backlink)' },
    { key: 'video', label: '视频', desc: '制作或发布海外推广视频', colorVar: 'var(--cal-video)' },
    { key: 'card', label: '任务结单', desc: '完成并关闭一张待办任务卡', colorVar: 'var(--cal-card)' },
    { key: 'research', label: '研究', desc: '竞品对比、关键词或流量分析', colorVar: 'var(--cal-research)' },
    { key: 'qa', label: 'QA', desc: '实测网站电脑端与手机端体验', colorVar: 'var(--cal-qa)' },
    { key: 'other', label: '其他', desc: '流量异常监测等其他动作', colorVar: 'var(--cal-other)' },
  ];
  const TYPE_MAP = Object.fromEntries(TYPES.map((t) => [t.key, t]));

  const AGENT_STYLE = {
    huangdou: { color: 'var(--ag-huangdou)', short: '豆' },
    landun: { color: 'var(--ag-landun)', short: '蓝' },
    antigravity: { color: 'var(--ag-antigravity)', short: 'AGY' },
    dun: { color: 'var(--ag-dun)', short: 'Dun' },
    owner: { color: 'var(--ag-owner)', short: '站' },
    codex: { color: 'var(--ag-codex)', short: 'Cdx' },
    claude: { color: 'var(--ag-claude)', short: 'Cld' },
    system: { color: 'var(--ag-system)', short: 'GFS' },
    master: { color: 'var(--ag-master)', short: '主' },
    unknown: { color: 'var(--ag-unknown)', short: '?' },
  };

  const AGENT_SOURCE_CN = {
    recorded: '已记录',
    audit: '审计关联',
    task: '任务关联',
    inferred: '文本推断',
    unknown: '未标记',
  };

  const PENDING_RESULT_CN = {
    proposed: '待执行',
    blocked: '受阻未成',
    open: '未完成',
    watching: '观察中',
    testing: '实验中',
  };

  const CUSTOM_PALETTE = ['#e11d48', '#0284c7', '#16a34a', '#9333ea', '#ca8a04', '#0891b2'];

  const pad = (n) => String(n).padStart(2, '0');

  function currentYm() {
    const now = new Date();
    return `${now.getFullYear()}-${pad(now.getMonth() + 1)}`;
  }

  function shiftMonth(ym, delta) {
    const [y, m] = ym.split('-').map(Number);
    const d = new Date(y, m - 1 + delta, 1);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
  }

  function fmtMonthTitle(ym) {
    const [y, m] = ym.split('-').map(Number);
    return `${y} 年 ${m} 月`;
  }

  function fmtDayHeading(dateStr) {
    const [, m, d] = dateStr.split('-').map(Number);
    return `${m} 月 ${d} 日`;
  }

  function shortSiteName(domain, label) {
    if (!domain || domain === 'all') return label || '全站';
    return domain.split('.')[0] || domain;
  }

  function friendlySiteDisplay(e) {
    if (!e.site || e.site === 'all') return '全站';
    if (e.siteLabel && e.siteLabel.toLowerCase() !== e.site.toLowerCase()) {
      return `${e.siteLabel}（${e.site}）`;
    }
    return e.site;
  }

  function agentStyle(key, label) {
    if (AGENT_STYLE[key]) return AGENT_STYLE[key];
    let hash = 0;
    const s = String(key || label || '');
    for (let i = 0; i < s.length; i++) hash = ((hash << 5) - hash + s.charCodeAt(i)) | 0;
    const color = CUSTOM_PALETTE[Math.abs(hash) % CUSTOM_PALETTE.length];
    const short = String(label || key || '?').trim().slice(0, 3);
    return { color, short };
  }

  function safeHref(raw) {
    if (typeof raw !== 'string' || !/^https?:\/\//i.test(raw.trim())) return null;
    try {
      const u = new URL(raw.trim());
      if (!u.hostname || u.username || u.password) return null;
      return u.href;
    } catch {
      return null;
    }
  }

  function el(tag, attrs, ...children) {
    const node = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v === undefined || v === null || v === false) continue;
        if (k === 'class') node.className = String(v);
        else if (k === 'text') node.textContent = String(v);
        else if (k === 'value') node.value = String(v);
        else if (k === 'style' && typeof v === 'string') node.setAttribute('style', v);
        else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2).toLowerCase(), v);
        else if (v === true) node.setAttribute(k, '');
        else node.setAttribute(k, String(v));
      }
    }
    for (const c of children) {
      if (c === undefined || c === null || c === false) continue;
      node.append(c instanceof Node ? c : document.createTextNode(String(c)));
    }
    return node;
  }

  let mountSeq = 0;

  async function mount(root, initialYm) {
    if (!root) return;
    const seq = ++mountSeq;
    const state = {
      ym: /^\d{4}-(0[1-9]|1[0-2])$/.test(initialYm || '') ? initialYm : currentYm(),
      siteFilter: '',
      agentFilter: '',
      offTypes: new Set(),
      includePending: false,
      selectedDate: '',
      expandedIds: new Set(),
      loading: false,
      error: '',
      data: null,
    };

    const isStale = () => !root.isConnected || seq !== mountSeq;

    function filteredEvents() {
      const list = Array.isArray(state.data?.events) ? state.data.events : [];
      return list.filter((e) => {
        if (state.offTypes.has(e.type)) return false;
        if (state.siteFilter && e.site !== state.siteFilter) return false;
        if (state.agentFilter && e.agentKey !== state.agentFilter) return false;
        return true;
      });
    }

    function pickDefaultDate(data) {
      const ym = data?.month || state.ym;
      const today = data?.today || '';
      if (state.selectedDate && state.selectedDate.startsWith(`${ym}-`)) return state.selectedDate;
      if (today && today.startsWith(`${ym}-`)) return today;
      const evs = Array.isArray(data?.events) ? data.events : [];
      if (evs.length) return evs[0].date;
      return `${ym}-01`;
    }

    async function load(forceRefresh = false) {
      if (document.documentElement.dataset.demo === '1') {
        state.error = '示例模式下不展示真实站点日历，请回到你自己的实例查看。';
        state.data = null;
        render();
        return;
      }
      state.loading = true;
      state.error = '';
      render();
      try {
        const qs = new URLSearchParams({ month: state.ym });
        if (state.includePending) qs.set('includePending', '1');
        if (forceRefresh) qs.set('refresh', '1');
        const data = await api(`/api/inf/site-calendar?${qs.toString()}`);
        if (isStale()) return;
        state.data = data;
        state.selectedDate = pickDefaultDate(data);
      } catch (e) {
        if (isStale()) return;
        state.error = e?.message || '站点日历加载失败，请稍后重试。';
      } finally {
        if (!isStale()) {
          state.loading = false;
          render();
        }
      }
    }

    function goMonth(nextYm) {
      state.ym = nextYm;
      state.selectedDate = '';
      state.expandedIds.clear();
      const targetHash = `#/calendar/${nextYm}`;
      if (location.hash !== targetHash) {
        history.replaceState(null, '', targetHash);
      }
      load(false);
    }

    function resetFilters() {
      state.siteFilter = '';
      state.agentFilter = '';
      state.offTypes.clear();
      render();
    }

    function renderEventCard(e) {
      const tInfo = TYPE_MAP[e.type] || TYPE_MAP.other;
      const agStyle = agentStyle(e.agentKey, e.agentLabel);
      const isOpen = state.expandedIds.has(e.id);
      const pendingLabel = e.executed === false
        ? (PENDING_RESULT_CN[e.result] || '未执行/空跑')
        : '';
      const sourceText = AGENT_SOURCE_CN[e.agentSource] || '已记录';
      const plainSummary = String(e.summary || e.detail || '').replace(/\s+/g, ' ').trim();
      const hasRawLog = Boolean((e.detail && e.detail !== plainSummary) || (e.rawTitle && e.rawTitle !== e.title));

      const card = el('article', {
        class: `inf-cal-ev-card ${isOpen ? 'is-open' : ''} ${e.executed === false ? 'is-pending' : ''}`,
      });
      const rowBtn = el('button', {
        type: 'button',
        class: 'inf-cal-ev-row',
        'aria-expanded': isOpen ? 'true' : 'false',
        onClick: () => {
          if (state.expandedIds.has(e.id)) state.expandedIds.delete(e.id);
          else state.expandedIds.add(e.id);
          render();
        },
      },
        el('span', { class: 'inf-cal-ev-type', style: `--type-color:${tInfo.colorVar}`, title: tInfo.desc, text: tInfo.label }),
        el('div', { class: 'inf-cal-ev-body' },
          el('div', { class: 'inf-cal-ev-top' },
            el('span', { class: 'inf-cal-ev-title', text: e.title }),
            el('span', {
              class: 'inf-cal-ev-agent',
              style: `--ag-color:${agStyle.color}`,
              title: `执行 Agent：${e.agentLabel}（${sourceText}）`,
            },
              el('span', { class: 'inf-cal-ev-agent-dot' }),
              e.agentLabel,
            ),
            e.releaseVersion ? el('span', { class: 'inf-cal-ev-status', text: `v${e.releaseVersion}` }) : null,
            pendingLabel ? el('span', { class: `inf-cal-ev-status ${e.result === 'blocked' ? 'is-blocked' : ''}`, text: pendingLabel }) : null,
            e.time ? el('span', { class: 'inf-cal-ev-time', text: e.time }) : null,
          ),
          el('div', { class: 'inf-cal-ev-sub' },
            el('span', { class: 'inf-cal-ev-site', text: friendlySiteDisplay(e) }),
            plainSummary ? ` · ${plainSummary}` : '',
          ),
        ),
        el('span', { class: 'inf-cal-ev-chev', 'aria-hidden': 'true', text: '›' }),
      );
      card.append(rowBtn);

      if (isOpen) {
        const links = el('div', { class: 'inf-cal-ev-links' });
        if (e.site && e.site !== 'all') {
          links.append(el('a', { class: 'inf-cal-ev-link', href: `#/site/${encodeURIComponent(e.site)}`, text: '站点总表 ↗' }));
        }
        if (e.taskId) {
          links.append(el('a', { class: 'inf-cal-ev-link', href: '#/todos', text: `任务 ${e.taskId} ↗` }));
        }
        if (e.source === 'growth') {
          links.append(el('a', { class: 'inf-cal-ev-link', href: '#/growth', text: '增长中心 ↗' }));
        }
        for (const u of (e.urls || [])) {
          const href = safeHref(u);
          if (!href) continue;
          links.append(el('a', {
            class: 'inf-cal-ev-link',
            href,
            target: '_blank',
            rel: 'noopener noreferrer',
            text: u.replace(/^https?:\/\//, '').slice(0, 48),
          }));
        }

        const rawDetails = hasRawLog
          ? el('details', { class: 'inf-cal-raw-box' },
              el('summary', { text: '查看 Agent 原始记录（技术明细）' }),
              e.rawTitle ? el('div', { class: 'inf-cal-raw-title', text: `原标题：${e.rawTitle}` }) : null,
              e.detail ? el('pre', { class: 'inf-cal-raw-pre', text: e.detail }) : null,
            )
          : null;

        const detailBox = el('div', { class: 'inf-cal-ev-detail' },
          plainSummary ? el('p', { class: 'inf-cal-ev-detail-text', text: plainSummary }) : null,
          el('div', { class: 'inf-cal-ev-meta' },
            el('span', { text: `类型：${tInfo.label}（${tInfo.desc}）` }),
            el('span', { text: `执行 Agent：${e.agentLabel}（${sourceText}）` }),
            el('span', { text: `来源：${e.sourceLabel || e.source}` }),
            el('span', { text: `时间：${e.date}${e.time ? ' ' + e.time : ''}` }),
          ),
          rawDetails,
          links.childElementCount ? links : null,
        );
        card.append(detailBox);
      }
      return card;
    }

    function render() {
      const wrap = el('section', { class: 'inf-cal' });
      wrap.append(el('div', {
        class: 'inf-cal-private-note',
        text: '展示模式已开启：站点日历包含站群域名与执行细节，关闭左下角展示模式后可见。',
      }));

      const content = el('div', { class: 'inf-cal-private' });

      // 1. 顶部月度导航与刷新
      const head = el('header', { class: 'inf-cal-head' },
        el('div', { class: 'inf-cal-nav' },
          el('button', {
            type: 'button',
            class: 'inf-cal-nav-btn',
            title: '上个月',
            'aria-label': '上个月',
            text: '‹',
            onClick: () => goMonth(shiftMonth(state.ym, -1)),
          }),
          el('h1', { class: 'inf-cal-month-title', text: fmtMonthTitle(state.ym) }),
          el('button', {
            type: 'button',
            class: 'inf-cal-nav-btn',
            title: '下个月',
            'aria-label': '下个月',
            text: '›',
            onClick: () => goMonth(shiftMonth(state.ym, 1)),
          }),
        ),
        el('div', { class: 'inf-cal-head-actions' },
          state.ym !== (state.data?.today?.slice(0, 7) || currentYm())
            ? el('button', {
                type: 'button',
                class: 'inf-cal-today-btn',
                text: '回到本月',
                onClick: () => goMonth(state.data?.today?.slice(0, 7) || currentYm()),
              })
            : null,
          el('button', {
            type: 'button',
            class: 'inf-cal-refresh-btn',
            disabled: state.loading,
            text: state.loading ? '刷新中…' : '↻ 刷新',
            onClick: () => load(true),
          }),
        ),
      );
      content.append(head);

      if (state.error) {
        content.append(el('div', { class: 'inf-cal-empty' },
          el('strong', { text: '暂时无法加载站点日历' }),
          state.error,
        ));
        wrap.append(content);
        root.replaceChildren(wrap);
        return;
      }

      if (!state.data && state.loading) {
        content.append(el('div', { class: 'inf-cal-empty' },
          el('strong', { text: '正在整理本月已执行的站群动作…' }),
          '正在汇总发版、外链、视频、任务结单、体验巡检与研究记录。',
        ));
        wrap.append(content);
        root.replaceChildren(wrap);
        return;
      }

      const data = state.data || { events: [], sites: [], agents: [], typeCounts: {}, today: '', hiddenPendingCount: 0 };
      const visible = filteredEvents();

      const siteCountMap = new Map();
      const agentCountMap = new Map();
      for (const e of visible) {
        if (e.site && e.site !== 'all') siteCountMap.set(e.site, (siteCountMap.get(e.site) || 0) + 1);
        agentCountMap.set(e.agentKey, (agentCountMap.get(e.agentKey) || 0) + 1);
      }
      const preTypeCounts = Object.fromEntries(TYPES.map((t) => [t.key, 0]));
      const preAgentCounts = new Map();
      for (const e of (data.events || [])) {
        const siteOk = !state.siteFilter || e.site === state.siteFilter;
        const typeOk = !state.offTypes.has(e.type);
        const agentOk = !state.agentFilter || e.agentKey === state.agentFilter;
        if (siteOk && agentOk) preTypeCounts[e.type] = (preTypeCounts[e.type] || 0) + 1;
        if (siteOk && typeOk) preAgentCounts.set(e.agentKey, (preAgentCounts.get(e.agentKey) || 0) + 1);
      }

      const topSiteEntry = [...siteCountMap.entries()].sort((a, b) => b[1] - a[1])[0] || null;
      const topAgentEntry = [...agentCountMap.entries()]
        .filter(([k]) => k !== 'unknown' && k !== 'system')
        .sort((a, b) => b[1] - a[1])[0] || [...agentCountMap.entries()].sort((a, b) => b[1] - a[1])[0] || null;
      const agentLabelOf = (k) => (data.agents || []).find((a) => a.key === k)?.label || k;

      const hasActiveFilter = Boolean(state.siteFilter || state.agentFilter || state.offTypes.size);

      // 2. 汇总条
      const statsRow = el('div', { class: 'inf-cal-stats' },
        el('span', { class: 'inf-cal-total' },
          hasActiveFilter ? '当前筛选共 ' : (state.includePending ? '本月共 ' : '本月已执行 '),
          el('strong', { text: String(visible.length) }),
          ' 个动作',
        ),
        topSiteEntry
          ? el('span', null,
              '最活跃站点：',
              el('button', {
                type: 'button',
                class: 'inf-cal-stat-link',
                text: topSiteEntry[0],
                title: '点击仅看该站点',
                onClick: () => {
                  state.siteFilter = state.siteFilter === topSiteEntry[0] ? '' : topSiteEntry[0];
                  render();
                },
              }),
              ` ${topSiteEntry[1]} 次`,
            )
          : null,
        topAgentEntry
          ? el('span', null,
              '最活跃 Agent：',
              el('button', {
                type: 'button',
                class: 'inf-cal-stat-link',
                text: agentLabelOf(topAgentEntry[0]),
                title: '点击仅看该 Agent',
                onClick: () => {
                  state.agentFilter = state.agentFilter === topAgentEntry[0] ? '' : topAgentEntry[0];
                  render();
                },
              }),
              ` ${topAgentEntry[1]} 次`,
            )
          : null,
      );
      content.append(statsRow);

      if (data.dataNote) {
        content.append(el('p', { class: 'inf-cal-note', text: data.dataNote }));
      }

      // 3. 筛选区：站点 + 已执行开关 + Agent + 8 类动作色标
      const siteSelect = el('select', {
        class: 'inf-cal-select',
        'aria-label': '按站点筛选',
        onChange: (ev) => {
          state.siteFilter = ev.target.value;
          render();
        },
      });
      const allSites = Array.isArray(data.sites) ? data.sites : [];
      siteSelect.append(el('option', { value: '', text: `全部站点（${allSites.length} 个）` }));
      for (const s of allSites) {
        const display = s.label && s.label.toLowerCase() !== s.domain.toLowerCase()
          ? `${s.label} · ${s.domain}`
          : s.domain;
        const label = s.count > 0 ? `${display}（${s.count}）` : display;
        siteSelect.append(el('option', { value: s.domain, text: label }));
      }
      siteSelect.value = state.siteFilter;

      const pendingToggle = (data.hiddenPendingCount > 0 || state.includePending)
        ? el('button', {
            type: 'button',
            class: `inf-cal-reset-btn ${state.includePending ? 'is-on' : ''}`,
            title: '默认只看已执行的动作；开启后可查看待执行、受阻或无产出的例行巡检',
            text: state.includePending
              ? '✓ 正在显示未执行/空跑（点此仅看已执行）'
              : `查看未执行/受阻（${data.hiddenPendingCount}）`,
            onClick: () => {
              state.includePending = !state.includePending;
              load(false);
            },
          })
        : null;

      const agentBar = el('div', { class: 'inf-cal-agent-bar', role: 'group', 'aria-label': '按执行 Agent 筛选' });
      const totalPreAgent = [...preAgentCounts.values()].reduce((a, b) => a + b, 0);
      agentBar.append(el('button', {
        type: 'button',
        class: `inf-cal-agent-pill ${!state.agentFilter ? 'is-active' : ''}`,
        style: '--pill-color: var(--ink-2)',
        onClick: () => { state.agentFilter = ''; render(); },
      },
        '全部 Agent',
        el('span', { class: 'inf-cal-pill-count', text: String(totalPreAgent) }),
      ));
      for (const a of (data.agents || [])) {
        const cnt = preAgentCounts.get(a.key) || 0;
        const st = agentStyle(a.key, a.label);
        const isActive = state.agentFilter === a.key;
        const isDim = Boolean(state.agentFilter && !isActive);
        agentBar.append(el('button', {
          type: 'button',
          class: `inf-cal-agent-pill ${isActive ? 'is-active' : ''} ${isDim ? 'is-dim' : ''}`,
          style: `--pill-color:${st.color}`,
          title: `只看 ${a.label} 的已执行动作`,
          onClick: () => {
            state.agentFilter = isActive ? '' : a.key;
            render();
          },
        },
          el('span', { class: 'inf-cal-agent-dot' }),
          a.label,
          el('span', { class: 'inf-cal-pill-count', text: String(cnt) }),
        ));
      }

      const typeBar = el('div', { class: 'inf-cal-type-bar', role: 'group', 'aria-label': '按动作类型开关' });
      for (const t of TYPES) {
        const isOff = state.offTypes.has(t.key);
        typeBar.append(el('button', {
          type: 'button',
          class: `inf-cal-type-pill ${isOff ? 'is-off' : ''}`,
          style: `--type-color:${t.colorVar}`,
          title: `${t.label}：${t.desc}`,
          'aria-pressed': isOff ? 'false' : 'true',
          onClick: () => {
            if (state.offTypes.has(t.key)) state.offTypes.delete(t.key);
            else state.offTypes.add(t.key);
            render();
          },
        },
          el('span', { class: 'inf-cal-type-dot' }),
          t.label,
          el('span', { class: 'inf-cal-pill-count', text: String(preTypeCounts[t.key] || 0) }),
        ));
      }

      const filters = el('div', { class: 'inf-cal-filters' },
        el('div', { class: 'inf-cal-filter-row' },
          el('span', { class: 'inf-cal-filter-label', text: '站点' }),
          siteSelect,
          pendingToggle,
          hasActiveFilter
            ? el('button', { type: 'button', class: 'inf-cal-reset-btn', text: '重置筛选', onClick: resetFilters })
            : null,
        ),
        el('div', { class: 'inf-cal-filter-row' },
          el('span', { class: 'inf-cal-filter-label', text: 'Agent' }),
          agentBar,
        ),
        typeBar,
      );
      content.append(filters);

      // 4. 周一至周日月历格子
      const [y, m] = state.ym.split('-').map(Number);
      const firstDow = (new Date(y, m - 1, 1).getDay() + 6) % 7;
      const daysInMonth = new Date(y, m, 0).getDate();
      const byDate = new Map();
      for (const e of visible) {
        if (!byDate.has(e.date)) byDate.set(e.date, []);
        byDate.get(e.date).push(e);
      }

      const board = el('div', { class: 'inf-cal-board' });
      const weekdays = el('div', { class: 'inf-cal-weekdays' },
        ...['周一', '周二', '周三', '周四', '周五', '周六', '周日'].map((w, idx) =>
          el('div', { class: `inf-cal-dow ${idx >= 5 ? 'is-weekend' : ''}`, text: w }),
        ),
      );
      board.append(weekdays);

      const grid = el('div', { class: 'inf-cal-grid' });
      for (let i = 0; i < firstDow; i++) {
        grid.append(el('div', { class: 'inf-cal-cell is-empty', 'aria-hidden': 'true' }));
      }
      for (let d = 1; d <= daysInMonth; d++) {
        const dateKey = `${y}-${pad(m)}-${pad(d)}`;
        const dayEvs = byDate.get(dateKey) || [];
        const isToday = dateKey === data.today;
        const isSelected = dateKey === state.selectedDate;

        const tags = el('div', { class: 'inf-cal-tags' });
        for (const ev of dayEvs.slice(0, 3)) {
          const tInfo = TYPE_MAP[ev.type] || TYPE_MAP.other;
          const agSt = agentStyle(ev.agentKey, ev.agentLabel);
          tags.append(el('div', {
            class: 'inf-cal-chip',
            style: `--type-color:${tInfo.colorVar}`,
            title: `[${tInfo.label}] ${friendlySiteDisplay(ev)} · ${ev.title}（${ev.agentLabel}）`,
          },
            el('span', { class: 'inf-cal-chip-dot' }),
            el('span', { class: 'inf-cal-chip-text', text: shortSiteName(ev.site, ev.siteLabel) }),
            ev.agentKey !== 'unknown'
              ? el('span', { class: 'inf-cal-chip-ag', style: `--ag-color:${agSt.color}`, text: agSt.short })
              : null,
          ));
        }

        const dots = el('div', { class: 'inf-cal-dots', 'aria-hidden': 'true' },
          ...dayEvs.slice(0, 8).map((ev) => {
            const tInfo = TYPE_MAP[ev.type] || TYPE_MAP.other;
            return el('i', { style: `--type-color:${tInfo.colorVar}` });
          }),
        );

        const cell = el('button', {
          type: 'button',
          class: `inf-cal-cell ${isToday ? 'is-today' : ''} ${isSelected ? 'is-selected' : ''}`,
          'aria-label': `${dateKey}，${dayEvs.length} 个已执行动作`,
          onClick: () => {
            state.selectedDate = dateKey;
            render();
            const panel = root.querySelector('.inf-cal-day-panel');
            if (panel) panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
          },
        },
          el('div', { class: 'inf-cal-day-row' },
            el('span', { class: 'inf-cal-day-num', text: String(d) }),
            dayEvs.length > 0 ? el('span', { class: 'inf-cal-day-total', text: `${dayEvs.length}` }) : null,
          ),
          tags,
          dayEvs.length > 3 ? el('div', { class: 'inf-cal-more', text: `+${dayEvs.length - 3} 个动作` }) : null,
          dots,
        );
        grid.append(cell);
      }

      const tail = (firstDow + daysInMonth) % 7;
      if (tail > 0) {
        for (let i = 0; i < 7 - tail; i++) {
          grid.append(el('div', { class: 'inf-cal-cell is-empty', 'aria-hidden': 'true' }));
        }
      }
      board.append(grid);
      content.append(board);

      // 5. 选中日期的当日已执行动作明细
      const activeDate = state.selectedDate || pickDefaultDate(data);
      const dayEvents = byDate.get(activeDate) || [];
      const dayAgentCounts = new Map();
      for (const e of dayEvents) {
        const prev = dayAgentCounts.get(e.agentKey) || { key: e.agentKey, label: e.agentLabel, count: 0 };
        prev.count += 1;
        dayAgentCounts.set(e.agentKey, prev);
      }

      const dayPanel = el('section', { class: 'inf-cal-day-panel', 'aria-label': '当日动作明细' });
      const dayAgentsWrap = el('div', { class: 'inf-cal-day-agents' });
      for (const item of [...dayAgentCounts.values()].sort((a, b) => b.count - a.count)) {
        const st = agentStyle(item.key, item.label);
        dayAgentsWrap.append(el('button', {
          type: 'button',
          class: `inf-cal-agent-pill ${state.agentFilter === item.key ? 'is-active' : ''}`,
          style: `--pill-color:${st.color}`,
          title: `点击按 ${item.label} 筛选`,
          onClick: () => {
            state.agentFilter = state.agentFilter === item.key ? '' : item.key;
            render();
          },
        },
          el('span', { class: 'inf-cal-agent-dot' }),
          item.label,
          el('span', { class: 'inf-cal-pill-count', text: String(item.count) }),
        ));
      }

      dayPanel.append(
        el('div', { class: 'inf-cal-day-head' },
          el('div', { class: 'inf-cal-day-title-wrap' },
            el('h2', { class: 'inf-cal-day-title', text: fmtDayHeading(activeDate) }),
            activeDate === data.today ? el('span', { class: 'inf-cal-today-tag', text: '今天' }) : null,
            el('span', { class: 'inf-cal-day-sub', text: `${dayEvents.length} 个已执行动作` }),
          ),
          dayAgentsWrap.childElementCount ? dayAgentsWrap : null,
        ),
      );

      if (!dayEvents.length) {
        dayPanel.append(el('div', { class: 'inf-cal-empty' },
          el('strong', { text: `${activeDate} 暂无已执行的动作` }),
          hasActiveFilter ? '可以点上方「重置筛选」查看当天全部已执行记录。' : '点击日历中有记录的日期查看详细动作与执行 Agent。',
        ));
      } else {
        const listEl = el('div', { class: 'inf-cal-ev-list' }, ...dayEvents.map(renderEventCard));
        dayPanel.append(listEl);
      }

      content.append(dayPanel);
      wrap.append(content);
      root.replaceChildren(wrap);
    }

    await load(false);
  }

  window.InfSiteCalendar = { mount };
})();
