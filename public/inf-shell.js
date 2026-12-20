/* inf-agent C-mode workspace shell helpers (classic script, uses global api/esc) */
(function () {
  'use strict';

  const escapeHtml = (s) => String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

  const PERM_LABEL = {
    read: '只读',
    contribute: '协作提议（Muse）',
    write: '可写',
    all_business: '全部业务权限',
    full: '全部业务权限',
    dun_url: 'Dot 专用链接（Dun）',
    custom: '独立授权',
  };

  function fmtTime(iso) {
    if (!iso) return '尚未使用';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '时间未知';
    return d.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
  }

  function applyGfsNav(isGfs) {
    const mainNav = document.querySelector('#tabs .inf-main-nav');
    const extraNav = document.querySelector('#tabs .inf-nav-extra');
    if (!mainNav || !extraNav) return;
    if (!isGfs || mainNav.dataset.infMode === 'gfs') return;
    mainNav.dataset.infMode = 'gfs';

    const byTab = (tab) => document.querySelector(`#tabs a[data-tab="${tab}"]`);
    const rename = (el, label, title) => {
      if (!el) return;
      const span = el.querySelector('.sn-l');
      if (span) span.textContent = label;
      if (title) el.title = title;
    };

    const home = byTab('home');
    const overview = byTab('overview');
    const todos = byTab('todos');
    const lessons = byTab('lessons');
    const settings = byTab('settings');
    const traffic = byTab('traffic');
    const trafficSub = document.querySelector('#tabs [data-sub="traffic"]');

    rename(home, '经营总览', '经营总览：核心指标、涨跌榜、自选关注与待决策');
    rename(overview, '站点管理', '站点管理：站点档案、数据详情、发布历史');
    rename(todos, '任务中心', '任务中心：收件箱、待审批、执行中、运营台账');
    rename(lessons, '知识中心', '知识中心：经验卡、SOP 与 Muse 提交的候选经验');
    rename(settings, '系统设置', '系统设置：数据源、MCP 令牌、侧栏与系统更新');

    // Create AI 团队 and 增长中心 links once
    let team = byTab('team');
    if (!team) {
      team = document.createElement('a');
      team.className = 'sn-item';
      team.dataset.tab = 'team';
      team.href = '#/team';
      team.title = 'AI 团队：Muse 与 Agent 令牌、最近活动与接入提示词';
      team.innerHTML = '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="5.8" cy="5.8" r="2.2"/><circle cx="11" cy="6.6" r="1.7"/><path d="M1.8 13c.4-2.2 2-3.5 4-3.5s3.6 1.3 4 3.5M10.2 10.2c1.8 0 3.3 1 3.8 2.8"/></svg><span class="sn-l">AI 团队</span>';
    }
    let growth = byTab('growth');
    if (!growth) {
      growth = document.createElement('a');
      growth.className = 'sn-item';
      growth.dataset.tab = 'growth';
      growth.href = '#/growth';
      growth.title = '增长中心：竞品情报、产品体验 QA、增长实验与外链入口';
      growth.innerHTML = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 12.5h11M4 10l3-3 2.3 2.1L12.5 5"/><path d="M10.2 5h2.3v2.3"/></svg><span class="sn-l">增长中心</span>';
    }

    // Move legacy traffic into 更多 without deleting its sub-items
    if (traffic && traffic.parentElement === mainNav) {
      extraNav.insertBefore(traffic, extraNav.firstChild);
      if (trafficSub) extraNav.insertBefore(trafficSub, traffic.nextSibling);
    }

    // Reorder primary 7 modules
    [home, overview, todos, team, lessons, growth, settings].forEach((el) => {
      if (el) mainNav.appendChild(el);
    });

    // Add quick link to legacy composer/notes inside 更多 if absent
    if (!extraNav.querySelector('[data-inf-legacy-home]')) {
      const legacy = document.createElement('a');
      legacy.className = 'sn-item';
      legacy.dataset.infLegacyHome = '1';
      legacy.href = '#/home?legacy=1';
      legacy.title = '工作记录与随手记（原首页）';
      legacy.innerHTML = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 3h10v10H3z"/><path d="M5.5 6h5M5.5 8.5h5M5.5 11h3"/></svg><span class="sn-l">工作记录</span>';
      extraNav.appendChild(legacy);
    }
  }

  let homeSummarySeq = 0;
  async function mountHomeSummary(container, prefetchedOverview = null) {
    if (!container || !container.isConnected) return;
    const seq = ++homeSummarySeq;
    container.innerHTML = `<div class="inf-shell-strip inf-shell-private">
      <div class="inf-shell-card"><h3><span>AI 团队最近活动</span><a href="#/team" class="inf-shell-muted">管理</a></h3><div class="inf-shell-list" data-inf-team-body><div class="inf-shell-muted">正在读取…</div></div></div>
      <div class="inf-shell-card"><h3><span>需要你决策</span><a href="#/todos" class="inf-shell-muted">全部待办</a></h3><div class="inf-shell-list" data-inf-decision-body><div class="inf-shell-muted">正在读取…</div></div></div>
    </div>`;
    const teamBody = container.querySelector('[data-inf-team-body]');
    const decisionBody = container.querySelector('[data-inf-decision-body]');

    // 两张卡片各自独立到达并渲染，慢请求不拖快卡片
    api('/api/workspace/mcp-tokens').then((res) => {
      if (!container.isConnected || seq !== homeSummarySeq || !teamBody) return;
      const tokens = Array.isArray(res?.tokens) ? res.tokens : null;
      if (!tokens) {
        teamBody.innerHTML = '<div class="inf-shell-muted">暂无法读取 MCP 令牌状态</div>';
        return;
      }
      const active = tokens.filter((t) => t.status === 'active');
      if (!active.length) {
        teamBody.innerHTML = '<div class="inf-shell-muted">尚未创建独立 Agent 令牌。<a href="#/settings?section=workspace">前往配置</a></div>';
        return;
      }
      teamBody.innerHTML = active.slice(0, 5).map((t) => {
        const label = t.agentLabel ? `${t.name} · ${t.agentLabel}` : t.name;
        const cap = t.capabilitySummary || PERM_LABEL[t.permission] || t.permission;
        const timeBadge = t.lastCallAt
          ? '最近调用 ' + fmtTime(t.lastCallAt)
          : (t.lastUsedAt ? '最近认证 ' + fmtTime(t.lastUsedAt) : '尚未使用');
        return `<div class="inf-shell-row"><span>${escapeHtml(label)} <span class="inf-shell-muted">${escapeHtml(cap)}</span></span><span class="inf-shell-badge">${escapeHtml(timeBadge)}</span></div>`;
      }).join('') + '<div class="inf-shell-muted" style="margin-top:6px;">说明：最近调用指实际工具执行时间，最近认证仅表示接口握手；不代表外部定时任务持续在线。</div>';
    }).catch(() => {
      if (!container.isConnected || seq !== homeSummarySeq || !teamBody) return;
      teamBody.innerHTML = '<div class="inf-shell-muted">暂无法读取 MCP 令牌状态</div>';
    });

    const ovP = prefetchedOverview ? Promise.resolve(prefetchedOverview) : api('/api/overview').catch(() => null);
    const growthP = api('/api/inf/growth').catch(() => null);
    const paintDecision = (ov, growth) => {
      if (!container.isConnected || seq !== homeSummarySeq || !decisionBody) return;
      const proposedTasks = ov?.todos?.proposed?.length ?? null;
      const candidateLessons = ov?.lessons ? ((ov.lessons.candidate || 0) + (ov.lessons.doubted || 0)) : null;
      const openGrowth = growth?.status === 'ready' ? (growth?.counts?.open ?? 0) : null;
      decisionBody.innerHTML = [
        `<div class="inf-shell-row"><a href="#/todos">待审批任务</a><span class="inf-shell-badge ${proposedTasks ? 'warn' : ''}">${proposedTasks === null ? '暂不可用' : proposedTasks + ' 件'}</span></div>`,
        `<div class="inf-shell-row"><a href="#/lessons">待审核经验 / SOP</a><span class="inf-shell-badge ${candidateLessons ? 'warn' : ''}">${candidateLessons === null ? '暂不可用' : candidateLessons + ' 条'}</span></div>`,
        `<div class="inf-shell-row"><a href="#/growth">增长中心待处理</a><span class="inf-shell-badge ${openGrowth ? 'ok' : ''}">${openGrowth === null ? '暂不可用' : openGrowth + ' 条'}</span></div>`,
        '<div class="inf-shell-row"><a href="#/team">查看 Muse 接入提示词</a><span class="inf-shell-badge">A / B 两份</span></div>'
      ].join('');
    };
    let latestOv = prefetchedOverview || null;
    let latestGrowth = null;
    ovP.then((ov) => { latestOv = ov; paintDecision(latestOv, latestGrowth); });
    growthP.then((g) => { latestGrowth = g; paintDecision(latestOv, latestGrowth); });
  }

  async function mountTeam(root) {
    if (!root) return;
    root.innerHTML = `<div class="inf-team-page">
      <div class="page-head"><div class="ph-title"><h1>AI 团队</h1></div><p class="lede">管理 Muse 与其他 Agent 的令牌、职责分工与接入提示词。新令牌默认授予全部业务权限，可随时吊销或编辑；站点生产发布与高危动作仍保留审批/互验边界。</p></div>
      <div class="inf-team-grid">
        <div class="inf-shell-card">
          <h3><span>Muse 1 · SEO 增长运营</span><span class="inf-shell-badge">contribute</span></h3>
          <div class="inf-shell-list">
            <div class="inf-shell-muted">职责：晨间学习（含哥飞论坛公开/已授权内容）、已结算数据巡检、异常分析、关键词机会、T+7/14 实验复测。</div>
            <div class="inf-shell-muted">边界：可提待办、提候选经验、提增长观察；不能审批、不能发布、不能改老页 TDH。</div>
          </div>
        </div>
        <div class="inf-shell-card">
          <h3><span>Muse 2 · 推广与体验运营</span><span class="inf-shell-badge">contribute</span></h3>
          <div class="inf-shell-list">
            <div class="inf-shell-muted">职责：晨间学习、免费外链复检/初筛（复用共享台账）、竞品观察、产品体验测试、T+1 独立浏览器验收。</div>
            <div class="inf-shell-muted">边界：零付费、遇验证码/登录墙即停、不自动发 Reddit、游戏 Wiki 不做视频和社媒。</div>
          </div>
        </div>
        <div class="inf-shell-card">
          <h3><span>Antigravity · 工程执行</span><span class="inf-shell-badge ok">受审批执行</span></h3>
          <div class="inf-shell-list">
            <div class="inf-shell-muted">职责：接短证据单，核查冻结期/回滚点/AdSense 配置后执行建站与改造，写回版本号。</div>
            <div class="inf-shell-muted">操作：<a href="#/settings?section=workspace">前往「MCP 访问」生成/吊销令牌</a></div>
          </div>
        </div>
      </div>
      <div class="inf-shell-card inf-shell-private">
        <h3><span>已配置的 Agent 令牌（脱敏列表）</span><a href="#/settings?section=workspace" class="btn small">配置令牌</a></h3>
        <div id="infTeamTokens" class="inf-shell-list"><div class="inf-shell-muted">正在读取令牌…</div></div>
      </div>
      <div class="inf-shell-card">
        <h3><span>Muse 接入与建任务提示词（可直接复制）</span><span class="inf-shell-muted">不包含真实令牌</span></h3>
        <div class="inf-home-actions" style="margin-bottom:8px;">
          <button type="button" class="btn small" data-guide-role="A">查看 Muse 1 提示词</button>
          <button type="button" class="btn small" data-guide-role="B">查看 Muse 2 提示词</button>
          <button type="button" class="btn small primary" id="infGuideCopy" hidden>复制当前提示词</button>
          <span class="inf-shell-muted" id="infGuideMsg" role="status"></span>
        </div>
        <div class="inf-guide-box">
          <pre id="infGuideContent" class="inf-guide-pre">点击上方按钮加载对应 Muse 的接入提示词。</pre>
        </div>
      </div>
    </div>`;

    const tokensBox = root.querySelector('#infTeamTokens');
    const guidePre = root.querySelector('#infGuideContent');
    const copyBtn = root.querySelector('#infGuideCopy');
    const msgEl = root.querySelector('#infGuideMsg');
    let currentGuideText = '';

    root.querySelectorAll('[data-guide-role]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const role = btn.getAttribute('data-guide-role');
        msgEl.textContent = '加载中…';
        try {
          const data = await api(`/api/inf/guide?role=${encodeURIComponent(role)}`);
          if (!root.isConnected) return;
          currentGuideText = String(data?.content || '');
          guidePre.textContent = currentGuideText || '提示词为空';
          copyBtn.hidden = !currentGuideText;
          msgEl.textContent = `已加载 Muse ${role === 'A' ? '1' : '2'} 提示词`;
        } catch {
          if (!root.isConnected) return;
          msgEl.textContent = '加载失败，请确认服务端已包含 docs/muse-a.md 与 docs/muse-b.md';
        }
      });
    });

    copyBtn.addEventListener('click', async () => {
      if (!currentGuideText) return;
      try {
        await navigator.clipboard.writeText(currentGuideText);
        msgEl.textContent = '已复制到剪贴板';
      } catch {
        msgEl.textContent = '复制失败，请手动全选文本框复制';
      }
    });

    try {
      const data = await api('/api/workspace/mcp-tokens');
      if (!root.isConnected) return;
      const list = Array.isArray(data?.tokens) ? data.tokens : [];
      if (!list.length) {
        tokensBox.innerHTML = '<div class="inf-shell-muted">暂无独立令牌。请在「MCP 访问」页按 Agent 身份和连接方式生成。</div>';
      } else {
        tokensBox.innerHTML = list.map((t) => {
          const agentText = t.agentLabel || '未绑定';
          const transportText = t.transport === 'url' ? 'URL 链接' : 'Bearer';
          const capText = t.capabilitySummary || PERM_LABEL[t.permission] || t.permission;
          return (
          `<div class="inf-shell-row">
            <div><strong>${escapeHtml(t.name)}</strong> <span class="inf-shell-muted">(${escapeHtml(agentText)} · ${escapeHtml(transportText)} · ${escapeHtml(t.prefix || '')}…)</span></div>
            <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;">
              <span class="inf-shell-badge">${escapeHtml(capText)}</span>
              <span class="inf-shell-badge ${t.status === 'active' ? 'ok' : 'warn'}">${escapeHtml(t.status === 'active' ? '有效' : t.status)}</span>
              <span class="inf-shell-muted">${escapeHtml(t.lastCallAt ? '调用 ' + fmtTime(t.lastCallAt) : (t.lastUsedAt ? '认证 ' + fmtTime(t.lastUsedAt) : '尚未使用'))}</span>
            </div>
          </div>`
          );
        }).join('') + '<div class="inf-shell-muted" style="margin-top:4px;">注：最近使用时间仅表示历史上访问过接口，不代表定时任务持续运行。</div>';
      }
    } catch {
      if (!root.isConnected) return;
      tokensBox.innerHTML = '<div class="inf-shell-muted">暂时无法读取令牌列表。</div>';
    }
  }

  window.InfShell = {
    applyGfsNav,
    mountHomeSummary,
    mountTeam
  };
})();
