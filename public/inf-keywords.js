/* 新词情报池（#/keywords）：classic script, exposes window.InfKeywords.mount(root). */
'use strict';

(function () {
  const DEFAULT_LIMIT = 50;

  const STATUS_LABELS = {
    discovered: '待 SEO 复核',
    seo_review: 'SEO 复核中',
    product_qa: '待产品实测',
    owner_review: '待站长裁决',
    needs_evidence: '待补证据',
    approved_new: '已批准独立建站',
    attached_site: '已挂靠现有站',
    rejected: '已淘汰',
  };

  const TERMINAL_STATUSES = new Set(['approved_new', 'attached_site', 'rejected']);

  const OWNER_LABELS = {
    dun: 'Dun（找词）',
    huangdou: 'SEO 复核阶段',
    landun: '产品 QA 阶段',
    owner: '站长裁决',
    '': '无',
  };

  function reviewerLabelOf(item) {
    if (item && typeof item.suggested_reviewer === 'string' && item.suggested_reviewer) {
      return item.suggested_reviewer;
    }
    return OWNER_LABELS[item && item.next_owner] || (item && item.next_owner) || '无';
  }

  const SEO_CLASS_LABELS = {
    unknown: '待定',
    a_fresh: '🟢 真新词 A',
    b_aged: '🟡 老词 B',
    crowded: '🔴 拥挤/红海',
  };

  const DECISION_LABELS = {
    approve_new_site: '批准独立建站',
    attach_existing: '挂靠现有站',
    reject: '淘汰归档',
    reopen: '重开复核',
  };

  const VERDICT_LABELS = {
    pass_to_qa: '通过交产品实测',
    to_owner: '提交站长裁决',
    need_more_evidence: '待补充证据',
    reject_candidate: '建议淘汰',
  };

  const CATEGORY_OPTIONS = [
    ['game', '游戏'],
    ['tool', '工具'],
    ['meme', '梗词'],
    ['wiki', '游戏 Wiki'],
    ['saas', 'AI / SaaS'],
    ['other', '其他'],
  ];

  const METRIC_FIELDS = [
    { key: 'kd', label: 'KD', type: 'number' },
    { key: 'monthly_volume', label: '月搜量', type: 'volume' },
    { key: 'new_pages_90d', label: '90天新页数', type: 'number' },
    { key: 'rd_0_5_count', label: 'RD0-5页数', type: 'number' },
    { key: 'fresh_low_rd_count', label: '新且低RD交集数', type: 'number' },
    { key: 'top10_weakest_age_days', label: '最弱站龄', type: 'days' },
    { key: 'niche_site_age_days', label: '专门站龄（天）', type: 'days' },
    { key: 'trend', label: '趋势', type: 'text' },
  ];

  function el(tag, attrs, ...children) {
    const node = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v === undefined || v === null || v === false) continue;
        if (k === 'class') node.className = String(v);
        else if (k === 'text') node.textContent = String(v);
        else if (k === 'value') node.value = String(v);
        else if (k.startsWith('on') && typeof v === 'function') {
          node.addEventListener(k.slice(2).toLowerCase(), v);
        } else if (v === true) {
          node.setAttribute(k, '');
        } else {
          node.setAttribute(k, String(v));
        }
      }
    }
    for (const c of children) {
      if (c === undefined || c === null || c === false) continue;
      node.append(c instanceof Node ? c : document.createTextNode(String(c)));
    }
    return node;
  }

  function safeHref(raw) {
    if (typeof raw !== 'string' || !raw.trim()) return '';
    try {
      const u = new URL(raw.trim());
      if (u.protocol !== 'https:') return '';
      if (u.username || u.password) return '';
      return u.href;
    } catch {
      return '';
    }
  }

  function fmtTime(iso) {
    if (!iso || typeof iso !== 'string') return '';
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return iso;
    try {
      return new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' }).format(new Date(ms));
    } catch {
      return iso.slice(0, 16).replace('T', ' ');
    }
  }

  function callApi(url, opts) {
    if (typeof window.api === 'function') return window.api(url, opts);
    return Promise.reject(new Error('全局 api() 未就绪'));
  }

  function makeDiscoverKey(keyword) {
    const slug = String(keyword || '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 40) || 'kw';
    const rand = Math.random().toString(36).slice(2, 6);
    return `ui-${slug}-${Date.now().toString(36)}-${rand}`;
  }

  function mergeMetrics(target, src) {
    if (!src || typeof src !== 'object') return;
    for (const [k, v] of Object.entries(src)) {
      if (v === undefined || v === null || v === '') continue;
      target[k] = v;
    }
  }

  function latestMetricsOf(item) {
    const merged = {};
    if (Array.isArray(item.evidence)) {
      for (const ev of item.evidence) {
        if (!ev || ev.is_current_round === false) continue;
        mergeMetrics(merged, ev.metrics);
      }
    }
    if (Array.isArray(item.reviews)) {
      for (const rv of item.reviews) {
        if (!rv || rv.is_current_round === false) continue;
        mergeMetrics(merged, rv.metrics);
      }
    }
    mergeMetrics(merged, item && item.metrics);
    return merged;
  }

  function formatMetricValue(field, raw) {
    if (field.type === 'text') {
      if (typeof raw === 'string' && raw.trim()) return raw.trim();
      return '未测/未知';
    }
    if (typeof raw === 'number' && Number.isFinite(raw)) {
      if (field.type === 'volume') return raw.toLocaleString('en-US');
      if (field.type === 'days') return `${raw} 天`;
      return String(raw);
    }
    return '未测/未知';
  }

  function hasAnyMetric(m) {
    if (!m || typeof m !== 'object') return false;
    return METRIC_FIELDS.some((f) => {
      const v = m[f.key];
      if (f.type === 'text') return typeof v === 'string' && v.trim() !== '';
      return typeof v === 'number' && Number.isFinite(v);
    });
  }

  function renderMetricsInline(m) {
    if (!hasAnyMetric(m)) return null;
    const parts = [];
    for (const f of METRIC_FIELDS) {
      const v = m[f.key];
      const hasVal = f.type === 'text'
        ? (typeof v === 'string' && v.trim() !== '')
        : (typeof v === 'number' && Number.isFinite(v));
      if (hasVal) parts.push(`${f.label}: ${formatMetricValue(f, v)}`);
    }
    if (!parts.length) return null;
    return el('div', { class: 'kw-ev-metrics', text: `指标：${parts.join(' · ')}` });
  }

  function emptyDraft() {
    return {
      keyword: '',
      category: 'game',
      intent: '',
      source_url: '',
      evidence_summary: '',
      key: '',
    };
  }

  function mount(root) {
    if (!root) return;

    const state = {
      status: '',
      next_owner: '',
      q: '',
      limit: DEFAULT_LIMIT,
      offset: 0,
      total: 0,
      items: [],
      sites: [],
      counts: {},
      loading: true,
      submitting: false,
      requestSeq: 0,
      error: '',
      notice: '',
      showForm: false,
      expandedId: '',
      createDraft: emptyDraft(),
      decisionDrafts: {},
    };

    const shell = el('div', { class: 'kw-shell' });
    const privateNote = el('div', {
      class: 'kw-private-note',
      text: '展示模式已开启，新词情报池线索与站长裁决记录已隐藏。',
    });
    const privateBody = el('div', { class: 'kw-private' });
    shell.append(privateNote, privateBody);
    root.replaceChildren(shell);

    function getDecisionDraft(id) {
      if (!state.decisionDrafts[id]) {
        state.decisionDrafts[id] = { decision: '', linked_site: '', reason: '' };
      }
      return state.decisionDrafts[id];
    }

    async function refresh() {
      const mySeq = ++state.requestSeq;
      state.loading = true;
      state.error = '';
      render();
      try {
        const qs = new URLSearchParams();
        if (state.status) qs.set('status', state.status);
        if (state.next_owner) qs.set('next_owner', state.next_owner);
        if (state.q.trim()) qs.set('q', state.q.trim());
        qs.set('limit', String(state.limit));
        qs.set('offset', String(state.offset));
        const data = await callApi('/api/inf/keywords?' + qs.toString());
        if (!root.isConnected || mySeq !== state.requestSeq) return;
        state.items = Array.isArray(data.items) ? data.items : [];
        state.sites = Array.isArray(data.sites) ? data.sites : [];
        state.counts = data.counts || {};
        state.total = Number.isFinite(Number(data.total)) ? Number(data.total) : state.items.length;
        state.limit = Number.isInteger(Number(data.limit)) && Number(data.limit) > 0 ? Number(data.limit) : state.limit;
        state.offset = Number.isInteger(Number(data.offset)) && Number(data.offset) >= 0 ? Number(data.offset) : state.offset;
      } catch (e) {
        if (!root.isConnected || mySeq !== state.requestSeq) return;
        state.error = e && e.message ? e.message : '加载新词情报池失败';
      } finally {
        if (!root.isConnected || mySeq !== state.requestSeq) return;
        state.loading = false;
        render();
      }
    }

    function applyFiltersAndReload() {
      state.offset = 0;
      refresh();
    }

    async function submitDiscover() {
      if (state.submitting) return;
      const d = state.createDraft;
      const keyword = d.keyword.trim();
      const intent = d.intent.trim();
      const source_url = d.source_url.trim();
      const evidence_summary = d.evidence_summary.trim();
      if (!keyword || !intent || !source_url || !evidence_summary) {
        state.error = '请完整填写英文原词、用户需求、来源链接和证据摘要';
        render();
        return;
      }
      if (!safeHref(source_url)) {
        state.error = '来源链接仅支持公开 https:// 链接';
        render();
        return;
      }
      if (!d.key) {
        d.key = makeDiscoverKey(keyword);
      }

      state.submitting = true;
      state.error = '';
      state.notice = '';
      render();
      try {
        const res = await callApi('/api/inf/keywords', {
          method: 'POST',
          body: {
            action: 'discover',
            input: {
              keyword,
              key: d.key,
              category: d.category || 'other',
              intent,
              source_url,
              evidence_summary,
            },
          },
        });
        if (!root.isConnected) return;
        state.showForm = false;
        state.createDraft = emptyDraft();
        state.notice = res && res.duplicate ? '相同线索已存在，未重复写入' : '新词线索已提交入池';
        state.offset = 0;
        await refresh();
      } catch (e) {
        if (!root.isConnected) return;
        // 保留表单打开状态、用户输入及同一幂等重试 key
        state.error = e && e.message ? e.message : '提交失败';
      } finally {
        if (!root.isConnected) return;
        state.submitting = false;
        render();
      }
    }

    async function submitDecide(item, payload) {
      if (state.submitting) return;
      state.submitting = true;
      state.error = '';
      state.notice = '';
      render();
      try {
        await callApi('/api/inf/keywords', {
          method: 'POST',
          body: {
            action: 'decide',
            input: payload,
          },
        });
        if (!root.isConnected) return;
        delete state.decisionDrafts[item.id];
        state.notice = payload.decision === 'reopen' ? '已重开并回到 SEO 复核阶段' : '站长裁决已保存';
        await refresh();
      } catch (e) {
        if (!root.isConnected) return;
        state.error = e && e.message ? e.message : '提交裁决失败';
      } finally {
        if (!root.isConnected) return;
        state.submitting = false;
        render();
      }
    }

    function renderMetricsGrid(item) {
      const m = latestMetricsOf(item);
      return el('div', { class: 'kw-metrics-grid', 'aria-label': '实测指标' },
        ...METRIC_FIELDS.map((f) => {
          const valText = formatMetricValue(f, m[f.key]);
          const isUnknown = valText === '未测/未知';
          return el('div', { class: 'kw-metric-cell' },
            el('span', { class: 'kw-metric-label', text: f.label }),
            el('strong', { class: isUnknown ? 'kw-metric-val kw-metric-unknown' : 'kw-metric-val', text: valText }),
          );
        }),
      );
    }

    function renderDecisionPanel(item) {
      if (item.status === 'owner_review') {
        const draft = getDecisionDraft(item.id);
        const decSel = el('select', {
          class: 'kw-input',
          disabled: state.submitting,
          'aria-label': '选择最终裁决',
          onChange: (e) => {
            draft.decision = e.target.value;
            if (draft.decision !== 'attach_existing') draft.linked_site = '';
            render();
          },
        },
          el('option', { value: '', text: '请选择裁决…', selected: draft.decision === '' }),
          el('option', { value: 'approve_new_site', text: '批准独立建站', selected: draft.decision === 'approve_new_site' }),
          el('option', { value: 'attach_existing', text: '挂靠现有站', selected: draft.decision === 'attach_existing' }),
          el('option', { value: 'reject', text: '淘汰归档', selected: draft.decision === 'reject' }),
        );

        const siteSel = draft.decision === 'attach_existing'
          ? el('select', {
            class: 'kw-input',
            disabled: state.submitting,
            'aria-label': '选择白名单站点',
            onChange: (e) => { draft.linked_site = e.target.value; },
          },
            el('option', { value: '', text: '选择现有白名单站点…', selected: draft.linked_site === '' }),
            ...state.sites.map((s) => el('option', {
              value: s.domain,
              text: `${s.domain}${s.label && s.label !== s.domain ? ` (${s.label})` : ''}`,
              selected: draft.linked_site === s.domain,
            })),
          )
          : null;

        const reasonInput = el('input', {
          class: 'kw-input',
          type: 'text',
          value: draft.reason,
          disabled: state.submitting,
          placeholder: '输入裁决理由（必填，如：前10有6个新站、有明确收费痛点）',
          'aria-label': '裁决理由',
          onInput: (e) => { draft.reason = e.target.value; },
        });

        const btn = el('button', {
          class: 'btn small primary',
          type: 'button',
          disabled: state.submitting,
          text: state.submitting ? '提交中…' : '确认裁决',
          onClick: () => {
            const decision = draft.decision;
            const reason = draft.reason.trim();
            const linked_site = draft.linked_site;
            if (!decision) {
              state.error = '请先选择裁决结论';
              render();
              return;
            }
            if (!reason) {
              state.error = '请填写裁决理由';
              render();
              return;
            }
            if (decision === 'attach_existing' && !linked_site) {
              state.error = '选择挂靠现有站时必须指定白名单站点';
              render();
              return;
            }
            const payload = {
              id: item.id,
              decision,
              reason,
              expected_version: item.version,
            };
            if (decision === 'attach_existing') payload.linked_site = linked_site;
            submitDecide(item, payload);
          },
        });

        return el('div', { class: 'kw-decide-box' },
          el('div', { class: 'kw-decide-title', text: `站长最终裁决（不自动建站 · 版本 v${item.version || 1}）` }),
          el('div', { class: 'kw-decide-row' }, decSel, siteSel, reasonInput, btn),
        );
      }

      if (TERMINAL_STATUSES.has(item.status)) {
        const draft = getDecisionDraft(item.id);
        const reasonInput = el('input', {
          class: 'kw-input',
          type: 'text',
          value: draft.reason,
          disabled: state.submitting,
          placeholder: '输入重开复核理由（必填，如：近期搜索趋势二次拉升，需重新验真）',
          'aria-label': '重开复核理由',
          onInput: (e) => { draft.reason = e.target.value; },
        });
        const btn = el('button', {
          class: 'btn small',
          type: 'button',
          disabled: state.submitting,
          text: state.submitting ? '提交中…' : '重开复核',
          onClick: () => {
            const reason = draft.reason.trim();
            if (!reason) {
              state.error = '请填写重开复核理由';
              render();
              return;
            }
            submitDecide(item, {
              id: item.id,
              decision: 'reopen',
              reason,
              expected_version: item.version,
            });
          },
        });
        return el('div', { class: 'kw-decide-box' },
          el('div', { class: 'kw-decide-title', text: `已进入终态（${STATUS_LABELS[item.status] || item.status} · 版本 v${item.version || 1}）` }),
          el('div', { class: 'kw-decide-row' }, reasonInput, btn),
        );
      }

      const statusText = STATUS_LABELS[item.status] || item.status;
      const reviewerText = reviewerLabelOf(item);
      return el('div', { class: 'kw-progress-note', text: `当前阶段：${statusText}（建议审核：${reviewerText}），流转至「待站长裁决」后可执行终审裁决。` });
    }

    function renderDecisionHistory(item) {
      const history = Array.isArray(item.decision_history) ? item.decision_history : [];
      if (!history.length) return null;
      return [
        el('div', { class: 'kw-sec-title', text: `历史裁决记录 (${history.length})` }),
        ...history.map((h) => {
          const decLabel = DECISION_LABELS[h.decision] || h.decision || '未知操作';
          const sitePart = h.linked_site ? ` → ${h.linked_site}` : '';
          const actor = h.decided_by || '站长';
          return el('div', { class: 'kw-ev-row' },
            el('div', { class: 'kw-ev-head' },
              el('strong', { text: `${actor} · ${decLabel}${sitePart}` }),
              el('span', { text: fmtTime(h.decided_at || h.created_at) }),
            ),
            h.reason ? el('div', { class: 'kw-ev-body', text: h.reason }) : null,
          );
        }),
      ];
    }

    function renderCard(item) {
      const expanded = state.expandedId === item.id;
      const href = safeHref(item.source_url);
      const statusText = STATUS_LABELS[item.status] || item.status;
      const seoText = SEO_CLASS_LABELS[item.seo_class] || item.seo_class;
      const reviewerText = reviewerLabelOf(item);
      const evList = Array.isArray(item.evidence) ? item.evidence : [];
      const rvList = Array.isArray(item.reviews) ? item.reviews : [];

      const header = el('div', { class: 'kw-card-head' },
        el('div', { class: 'kw-card-title-wrap' },
          el('strong', { class: 'kw-word', text: item.keyword }),
          el('span', { class: `kw-badge kw-st-${item.status}`, text: statusText }),
          el('span', { class: 'kw-badge', text: seoText }),
          el('span', { class: 'kw-meta', text: `${item.category || 'other'} · ${item.region || 'us'}/${item.lang || 'en'}` }),
        ),
        el('div', { class: 'kw-card-actions' },
          el('span', { class: 'kw-meta', text: item.review_stage === 'done' ? '阶段：已归档' : `建议审核：${reviewerText}` }),
          el('button', {
            class: 'btn small',
            type: 'button',
            'aria-expanded': expanded ? 'true' : 'false',
            text: expanded ? '收起详情' : `详情 (${evList.length} 证据 / ${rvList.length} 复核)`,
            onClick: () => {
              state.expandedId = expanded ? '' : item.id;
              render();
            },
          }),
        ),
      );

      const metaRow = el('div', { class: 'kw-card-sub' },
        el('span', { text: `意图：${item.intent}` }),
        el('span', { text: `发现：${item.discovered_by} · ${item.first_seen_at || ''}` }),
        href ? el('a', { href, target: '_blank', rel: 'noopener noreferrer', text: '查看来源 ↗' }) : null,
        item.claim ? el('span', { class: 'kw-claim', text: `领取中：${item.claim.by}` }) : null,
      );

      const children = [header, metaRow, renderMetricsGrid(item)];

      if (item.owner_decision) {
        const decLabel = DECISION_LABELS[item.owner_decision.decision] || item.owner_decision.decision;
        children.push(el('div', {
          class: 'kw-decision-note',
          text: `最新裁决：${decLabel}` +
            (item.owner_decision.linked_site ? ` → ${item.owner_decision.linked_site}` : '') +
            `｜理由：${item.owner_decision.reason}（${fmtTime(item.owner_decision.decided_at)}）`,
        }));
      }

      if (expanded) {
        const historyNodes = renderDecisionHistory(item);
        const timeline = el('div', { class: 'kw-timeline' },
          el('div', { class: 'kw-sec-title', text: `证据时间线 (${evList.length})` }),
          ...(evList.length
            ? evList.map((ev) => {
              const evHref = safeHref(ev.url);
              return el('div', { class: 'kw-ev-row' },
                el('div', { class: 'kw-ev-head' },
                  el('strong', { text: `${ev.by} · ${ev.kind}` }),
                  el('span', { text: fmtTime(ev.created_at) }),
                  evHref ? el('a', { href: evHref, target: '_blank', rel: 'noopener noreferrer', text: '来源 ↗' }) : null,
                ),
                el('div', { class: 'kw-ev-body', text: ev.summary }),
                renderMetricsInline(ev.metrics),
              );
            })
            : [el('div', { class: 'kw-meta', text: '暂无证据记录' })]),
          rvList.length ? el('div', { class: 'kw-sec-title', text: `交叉复核记录 (${rvList.length})` }) : null,
          ...rvList.map((rv) => {
            const rvHref = safeHref(rv.evidence_url);
            return el('div', { class: 'kw-ev-row' },
              el('div', { class: 'kw-ev-head' },
                el('strong', { text: `${rv.by} · ${VERDICT_LABELS[rv.verdict] || rv.verdict} (${SEO_CLASS_LABELS[rv.seo_class] || rv.seo_class})` }),
                el('span', { text: fmtTime(rv.created_at) }),
                rvHref ? el('a', { href: rvHref, target: '_blank', rel: 'noopener noreferrer', text: '复核证据 ↗' }) : null,
              ),
              el('div', { class: 'kw-ev-body', text: rv.reason }),
              renderMetricsInline(rv.metrics),
            );
          }),
          ...(historyNodes || []),
          renderDecisionPanel(item),
        );
        children.push(timeline);
      }

      return el('article', { class: 'kw-card' }, ...children);
    }

    function renderCreateForm() {
      if (!state.showForm) return null;
      const d = state.createDraft;
      const kwIn = el('input', {
        class: 'kw-input',
        type: 'text',
        value: d.keyword,
        disabled: state.submitting,
        placeholder: '英文原词（如 terminal diagram fit checker）',
        'aria-label': '英文原词',
        onInput: (e) => { d.keyword = e.target.value; },
      });
      const catSel = el('select', {
        class: 'kw-input',
        disabled: state.submitting,
        'aria-label': '分类',
        onChange: (e) => { d.category = e.target.value; },
      },
        ...CATEGORY_OPTIONS.map(([v, l]) => el('option', { value: v, text: l, selected: d.category === v })),
      );
      const intentIn = el('input', {
        class: 'kw-input',
        type: 'text',
        value: d.intent,
        disabled: state.submitting,
        placeholder: '用户真实需求一句话',
        'aria-label': '用户真实需求',
        onInput: (e) => { d.intent = e.target.value; },
      });
      const urlIn = el('input', {
        class: 'kw-input',
        type: 'url',
        value: d.source_url,
        disabled: state.submitting,
        placeholder: 'https://... 公开来源链接',
        'aria-label': '公开来源链接',
        onInput: (e) => { d.source_url = e.target.value; },
      });
      const sumIn = el('textarea', {
        class: 'kw-input',
        rows: '3',
        disabled: state.submitting,
        placeholder: '热度依据、原话或初步竞争观察',
        'aria-label': '证据摘要',
        onInput: (e) => { d.evidence_summary = e.target.value; },
      }, d.evidence_summary);

      const submitBtn = el('button', {
        class: 'btn small primary',
        type: 'button',
        disabled: state.submitting,
        text: state.submitting ? '提交中…' : '提交入池',
        onClick: submitDiscover,
      });
      const cancelBtn = el('button', {
        class: 'btn small',
        type: 'button',
        disabled: state.submitting,
        text: '取消',
        onClick: () => {
          state.showForm = false;
          state.createDraft = emptyDraft();
          state.error = '';
          render();
        },
      });

      return el('div', { class: 'kw-form' },
        el('div', { class: 'kw-form-grid' }, kwIn, catSel, intentIn, urlIn),
        sumIn,
        el('div', { class: 'kw-form-actions' }, submitBtn, cancelBtn),
      );
    }

    function renderPagination() {
      if (state.loading || state.total <= 0) return null;
      const start = state.offset + 1;
      const end = Math.min(state.total, state.offset + state.items.length);
      const totalPages = Math.max(1, Math.ceil(state.total / state.limit));
      const curPage = Math.floor(state.offset / state.limit) + 1;
      const hasPrev = state.offset > 0;
      const hasNext = state.offset + state.limit < state.total;

      return el('div', { class: 'kw-pager', role: 'navigation', 'aria-label': '分页导航' },
        el('span', { class: 'kw-pager-info', text: `第 ${start}–${end} 条 / 共 ${state.total} 条（第 ${curPage} / ${totalPages} 页）` }),
        el('div', { class: 'kw-pager-actions' },
          el('button', {
            class: 'btn small',
            type: 'button',
            disabled: !hasPrev || state.loading,
            text: '上一页',
            onClick: () => {
              state.offset = Math.max(0, state.offset - state.limit);
              refresh();
            },
          }),
          el('button', {
            class: 'btn small',
            type: 'button',
            disabled: !hasNext || state.loading,
            text: '下一页',
            onClick: () => {
              if (state.offset + state.limit < state.total) {
                state.offset += state.limit;
                refresh();
              }
            },
          }),
        ),
      );
    }

    function render() {
      privateBody.replaceChildren();
      const header = el('div', { class: 'kw-header' },
        el('div', null,
          el('h1', { text: '新词情报池' }),
          el('p', { class: 'kw-sub', text: '独立于现有站点的交叉选词协作池：Dun / 黄豆儿 / 蓝墩儿发现 → 异人 SEO 复核 → 异人产品 QA → 站长裁决（禁自审、禁跨阶段包办）。' }),
        ),
        el('div', { class: 'kw-header-actions' },
          el('button', {
            class: 'btn small primary',
            type: 'button',
            disabled: state.submitting,
            text: state.showForm ? '收起表单' : '+ 新增线索',
            onClick: () => {
              if (state.showForm) {
                state.showForm = false;
                state.createDraft = emptyDraft();
              } else {
                state.showForm = true;
                if (!state.createDraft.key) state.createDraft.key = makeDiscoverKey('');
              }
              state.error = '';
              render();
            },
          }),
          el('button', {
            class: 'btn small',
            type: 'button',
            disabled: state.loading,
            text: '刷新',
            onClick: refresh,
          }),
        ),
      );

      const qInput = el('input', {
        class: 'kw-input',
        type: 'search',
        value: state.q,
        placeholder: '搜索英文词、意图、发现者…',
        'aria-label': '搜索关键词',
        onInput: (e) => { state.q = e.target.value; },
        onKeydown: (e) => { if (e.key === 'Enter') applyFiltersAndReload(); },
      });
      const stSel = el('select', {
        class: 'kw-input',
        'aria-label': '按状态筛选',
        onChange: (e) => { state.status = e.target.value; applyFiltersAndReload(); },
      },
        el('option', { value: '', text: `全部状态 (${state.counts.total || 0})`, selected: state.status === '' }),
        ...Object.entries(STATUS_LABELS).map(([k, v]) => el('option', {
          value: k,
          text: `${v} (${state.counts[k] || 0})`,
          selected: state.status === k,
        })),
      );
      const ownSel = el('select', {
        class: 'kw-input',
        'aria-label': '按阶段筛选',
        onChange: (e) => { state.next_owner = e.target.value; applyFiltersAndReload(); },
      },
        el('option', { value: '', text: '全部阶段', selected: state.next_owner === '' }),
        el('option', { value: 'huangdou', text: '待 SEO 复核', selected: state.next_owner === 'huangdou' }),
        el('option', { value: 'landun', text: '待产品 QA', selected: state.next_owner === 'landun' }),
        el('option', { value: 'owner', text: '待站长裁决', selected: state.next_owner === 'owner' }),
      );

      const filters = el('div', { class: 'kw-filters' },
        qInput,
        stSel,
        ownSel,
        el('button', { class: 'btn small', type: 'button', text: '筛选', onClick: applyFiltersAndReload }),
      );

      const banner = state.error
        ? el('div', { class: 'kw-banner kw-err', role: 'alert', text: state.error })
        : (state.notice ? el('div', { class: 'kw-banner kw-ok', role: 'status', text: state.notice }) : null);

      const listNode = state.loading
        ? el('div', { class: 'kw-empty', text: '正在读取新词情报池…' })
        : (state.items.length
          ? el('div', { class: 'kw-list' }, ...state.items.map(renderCard))
          : el('div', { class: 'kw-empty', text: '当前筛选下暂无新词线索。可点击「+ 新增线索」或等待 Dun / 黄豆儿 / 蓝墩儿通过 MCP 提交。若某角色看不到词或报缺权限，请先检查托管令牌权限。' }));

      privateBody.append(
        el('div', { class: 'kw-wrap' }, header, filters, banner, renderCreateForm(), listNode, renderPagination()),
      );
    }

    refresh();
  }

  window.InfKeywords = { mount };
})();
