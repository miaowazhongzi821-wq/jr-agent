/* 增长中心（竞品情报 / 产品体验 QA / 增长实验）：classic script, exposes window.InfGrowth.mount(root). */
'use strict';

(function () {
  const TABS = [
    { key: 'competitor', label: '竞品情报', desc: '跟踪竞品域名/URL 变化与带日期的证据' },
    { key: 'qa', label: '产品体验 QA', desc: '记录可复现的问题 URL、实际与预期、修复状态' },
    { key: 'experiment', label: '增长实验', desc: '管理假设、指标、基线、目标、复盘日与结论' },
  ];

  const STATUS_OPTIONS = [
    ['open', '待处理'],
    ['watching', '观察中'],
    ['testing', '实验中'],
    ['verified', '已验证'],
    ['blocked', '受阻'],
    ['closed', '已关闭'],
  ];
  const STATUS_LABELS = Object.fromEntries(STATUS_OPTIONS);

  const OUTCOME_OPTIONS = [
    ['', '未定结论'],
    ['effective', '有效'],
    ['ineffective', '无效'],
    ['inconclusive', '结论不明'],
    ['fixed', '已修复'],
    ['wontfix', '不修复'],
  ];
  const OUTCOME_LABELS = Object.fromEntries(OUTCOME_OPTIONS);

  function el(tag, attrs, ...children) {
    const node = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v === undefined || v === null || v === false) continue;
        if (k === 'class') node.className = String(v);
        else if (k === 'text') node.textContent = String(v);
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
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
      if (u.username || u.password) return '';
      return u.href;
    } catch {
      return '';
    }
  }

  function fmtTime(iso) {
    if (!iso || typeof iso !== 'string') return '';
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return '';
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

  function createField(labelText, control, wide) {
    return el('label', { class: wide ? 'inf-growth-field wide' : 'inf-growth-field' },
      el('span', { class: 'inf-growth-label', text: labelText }),
      control,
    );
  }

  function mount(root) {
    if (!root) return;

    const state = {
      kind: 'competitor',
      site: '',
      sites: [],
      items: [],
      counts: { competitor: 0, qa: 0, experiment: 0, open: 0, done: 0 },
      status: 'loading',
      error: '',
      notice: '',
      noticeTone: 'info',
      formOpen: false,
      editingId: '',
      submitting: false,
      proposingId: '',
      seq: 0,
    };

    const shell = el('div', { class: 'inf-growth' });
    const privateNote = el('div', {
      class: 'inf-growth-private-note',
      text: '展示模式已开启，增长中心私有情报与实验数据已隐藏。',
    });
    const privateBody = el('div', { class: 'inf-growth-private' });
    shell.append(privateNote, privateBody);
    root.replaceChildren(shell);

    function setNotice(text, tone = 'info') {
      state.notice = text || '';
      state.noticeTone = tone;
    }

    async function load() {
      const mySeq = ++state.seq;
      const qs = new URLSearchParams();
      if (state.site) qs.set('site', state.site);
      const url = `/api/inf/growth${qs.toString() ? `?${qs}` : ''}`;
      try {
        const data = await callApi(url);
        if (!root.isConnected || mySeq !== state.seq) return;
        state.status = data.status || 'ready';
        state.sites = Array.isArray(data.sites) ? data.sites : [];
        state.items = Array.isArray(data.items) ? data.items : [];
        state.counts = data.counts || { competitor: 0, qa: 0, experiment: 0, open: 0, done: 0 };
        // 初次加载时若当前默认分类为空而其他分类有数据，自动切到首个非空分类，避免误以为整个中心是空的
        if (!state.userPickedKind && !(state.counts[state.kind] > 0)) {
          const firstNonEmpty = TABS.find((t) => (state.counts[t.key] || 0) > 0);
          if (firstNonEmpty) state.kind = firstNonEmpty.key;
        }
        state.error = '';
      } catch (err) {
        if (!root.isConnected || mySeq !== state.seq) return;
        state.status = 'error';
        state.error = err?.message || '读取增长中心失败';
      }
      if (root.isConnected) render();
    }

    async function submitCreate(form) {
      if (state.submitting) return;
      const fd = new FormData(form);
      const input = {
        kind: state.kind,
        site: String(fd.get('site') || '').trim(),
        key: String(fd.get('key') || '').trim(),
        title: String(fd.get('title') || '').trim(),
        url: String(fd.get('url') || '').trim(),
        due: String(fd.get('due') || '').trim(),
        detail: String(fd.get('detail') || '').trim(),
        evidence: String(fd.get('evidence') || '').trim(),
      };
      if (state.kind === 'experiment') {
        input.metric = String(fd.get('metric') || '').trim();
        input.baseline = String(fd.get('baseline') || '').trim();
        input.target = String(fd.get('target') || '').trim();
      }
      state.submitting = true;
      setNotice('');
      render();
      try {
        const res = await callApi('/api/inf/growth', {
          method: 'POST',
          body: { action: 'create', input },
        });
        if (!root.isConnected) return;
        state.formOpen = false;
        if (res?.duplicate) {
          setNotice('相同记录已存在，未重复写入。', 'warn');
        } else {
          setNotice('已新增记录。', 'ok');
        }
        await load();
      } catch (err) {
        if (!root.isConnected) return;
        setNotice(err?.message || '提交失败', 'err');
      } finally {
        state.submitting = false;
        if (root.isConnected) render();
      }
    }

    async function submitUpdate(item, form) {
      if (state.submitting) return;
      const fd = new FormData(form);
      const input = {
        id: item.id,
        status: String(fd.get('status') || item.status),
        outcome: String(fd.get('outcome') || ''),
        outcome_note: String(fd.get('outcome_note') || '').trim(),
        due: String(fd.get('due') || '').trim(),
        linked_task_id: String(fd.get('linked_task_id') || '').trim(),
        detail: String(fd.get('detail') || '').trim(),
        evidence: String(fd.get('evidence') || '').trim(),
      };
      state.submitting = true;
      setNotice('');
      render();
      try {
        await callApi('/api/inf/growth', {
          method: 'POST',
          body: { action: 'update', input },
        });
        if (!root.isConnected) return;
        state.editingId = '';
        setNotice('已更新状态与复盘信息。', 'ok');
        await load();
      } catch (err) {
        if (!root.isConnected) return;
        setNotice(err?.message || '更新失败', 'err');
      } finally {
        state.submitting = false;
        if (root.isConnected) render();
      }
    }

    async function proposeTask(item) {
      if (state.proposingId) return;
      state.proposingId = item.id;
      setNotice('');
      render();
      try {
        const acceptance = item.kind === 'experiment'
          ? `指标 ${item.metric || '核心转化'} 从 ${item.baseline || '当前基线'} 提升至 ${item.target || '目标值'}，并回填实验结论。`
          : item.kind === 'qa'
            ? '问题已在目标 URL 复测通过并关闭 QA 记录。'
            : '完成竞品变化核验并形成可执行的站点跟进方案。';
        const safeTitle = String(item.title || '').trim().slice(0, 60);
        const tailParts = [`\n\n证据：${item.evidence || ''}`];
        if (item.url) tailParts.push(`\n链接：${item.url}`);
        const tail = tailParts.join('').slice(0, 1400);
        const headBudget = Math.max(0, 2000 - tail.length);
        const safeDetail = `${String(item.detail || '').slice(0, headBudget)}${tail}`.slice(0, 2000);
        const res = await callApi('/api/inf/propose', {
          method: 'POST',
          body: {
            site: item.site,
            key: `growth-${item.id}`,
            title: safeTitle,
            detail: safeDetail,
            acceptance,
          },
        });
        if (!root.isConnected) return;
        const taskId = res?.task?.id || '';
        if (res?.duplicate) {
          setNotice(taskId ? `待办已存在：${taskId}` : '待办已存在', 'warn');
        } else {
          setNotice(taskId ? `已转成待办：${taskId}` : '已转成待办', 'ok');
        }
        if (taskId && !item.linked_task_id) {
          try {
            await callApi('/api/inf/growth', {
              method: 'POST',
              body: { action: 'update', input: { id: item.id, linked_task_id: taskId } },
            });
          } catch {}
        }
        await load();
      } catch (err) {
        if (!root.isConnected) return;
        setNotice(err?.message || '转成待办失败', 'err');
      } finally {
        state.proposingId = '';
        if (root.isConnected) render();
      }
    }

    function renderHeader() {
      const link = el('a', {
        class: 'inf-growth-backlinks-link',
        href: '#/links/free',
      },
      el('strong', { text: '免费外链台账' }),
      el('span', { text: ' · 不另建第二套外链账本' }),
      );
      const refreshBtn = el('button', {
        type: 'button',
        class: 'btn small',
        text: '刷新',
        onclick: () => { if (!state.editingId) load(); },
      });
      return el('header', { class: 'inf-growth-head' },
        el('div', { class: 'inf-growth-head-main' },
          el('h2', { class: 'inf-growth-title', text: '增长中心' }),
          el('p', {
            class: 'inf-growth-sub',
            text: `进行中 ${state.counts.open || 0} · 已完成 ${state.counts.done || 0}`,
          }),
        ),
        el('div', { class: 'inf-growth-head-actions' }, refreshBtn, link),
      );
    }

    function renderToolbar() {
      const siteSelect = el('select', {
        class: 'inf-growth-select',
        'aria-label': '按站点筛选',
        onchange: (e) => {
          state.site = e.target.value;
          state.editingId = '';
          load();
        },
      }, el('option', { value: '', text: '全部站点' }));
      for (const s of state.sites) {
        const domain = s.domain || '';
        const label = s.label && s.label !== domain ? `${s.label} (${domain})` : domain;
        const opt = el('option', { value: domain, text: label });
        if (domain === state.site) opt.selected = true;
        siteSelect.append(opt);
      }

      const tabs = el('div', { class: 'inf-growth-tabs', role: 'tablist' });
      for (const t of TABS) {
        const active = state.kind === t.key;
        const count = state.counts[t.key] || 0;
        tabs.append(el('button', {
          type: 'button',
          role: 'tab',
          'aria-selected': active ? 'true' : 'false',
          class: active ? 'inf-growth-tab is-active' : 'inf-growth-tab',
          onclick: () => {
            state.userPickedKind = true;
            state.kind = t.key;
            state.editingId = '';
            setNotice('');
            render();
          },
        },
        t.label,
        el('span', { class: 'inf-growth-tab-count', text: String(count) }),
        ));
      }

      const actions = el('div', { class: 'inf-growth-actions' },
        siteSelect,
        el('button', {
          type: 'button',
          class: 'btn small',
          text: '刷新',
          onclick: () => load(),
        }),
        el('button', {
          type: 'button',
          class: state.formOpen ? 'btn small' : 'btn small primary',
          text: state.formOpen ? '收起表单' : '新增记录',
          disabled: state.status !== 'ready',
          onclick: () => {
            state.formOpen = !state.formOpen;
            setNotice('');
            render();
          },
        }),
      );

      return el('div', { class: 'inf-growth-toolbar' }, tabs, actions);
    }

    function renderCreateForm() {
      if (!state.formOpen) return null;
      const tabMeta = TABS.find((t) => t.key === state.kind) || TABS[0];
      const siteInput = el('select', { name: 'site', required: true });
      for (const s of state.sites) {
        const opt = el('option', { value: s.domain, text: s.label && s.label !== s.domain ? `${s.label} (${s.domain})` : s.domain });
        if ((state.site || state.sites[0]?.domain) === s.domain) opt.selected = true;
        siteInput.append(opt);
      }

      const detailLabel = state.kind === 'qa'
        ? '实际 vs 预期'
        : state.kind === 'experiment'
          ? '实验假设'
          : '变化详情';
      const urlLabel = state.kind === 'qa' ? '复现 URL' : '相关 URL';
      const dueLabel = state.kind === 'experiment' ? '复盘日期' : '跟进日期';

      const form = el('form', {
        class: 'inf-growth-form',
        onsubmit: (e) => {
          e.preventDefault();
          submitCreate(form);
        },
      },
      el('div', { class: 'inf-growth-form-head' },
        el('strong', { text: `新增 · ${tabMeta.label}` }),
        el('span', { class: 'inf-growth-muted', text: tabMeta.desc }),
      ),
      el('div', { class: 'inf-growth-grid' },
        createField('站点', siteInput),
        createField('唯一键 (key)', el('input', {
          name: 'key', type: 'text', required: true, maxlength: 90,
          placeholder: state.kind === 'qa' ? 'qa-pricing-overflow' : 'watch-2026-12',
          pattern: '[a-zA-Z0-9._:\\-]{1,90}',
        })),
        createField('标题', el('input', {
          name: 'title', type: 'text', required: true, maxlength: 80,
          placeholder: '简明一句话标题',
        }), true),
        createField(urlLabel, el('input', {
          name: 'url', type: 'url', maxlength: 500,
          placeholder: 'https://example.com/page（可选）',
        })),
        createField(dueLabel, el('input', { name: 'due', type: 'date' })),
        ...(state.kind === 'experiment'
          ? [
            createField('核心指标 (metric)', el('input', { name: 'metric', type: 'text', maxlength: 80, placeholder: 'CTR / 注册率 / 付费率' })),
            createField('基线 (baseline)', el('input', { name: 'baseline', type: 'text', maxlength: 200, placeholder: '如：2.1%' })),
            createField('目标 (target)', el('input', { name: 'target', type: 'text', maxlength: 200, placeholder: '如：3.0%（+40%）' }), true),
          ]
          : []),
        createField(detailLabel, el('textarea', { name: 'detail', required: true, maxlength: 2000, rows: 3 }), true),
        createField('带日期的证据', el('textarea', { name: 'evidence', required: true, maxlength: 2000, rows: 2, placeholder: '2026-12-19 观察到…' }), true),
      ),
      el('div', { class: 'inf-growth-form-foot' },
        el('button', {
          type: 'button',
          class: 'btn small',
          text: '取消',
          onclick: () => { state.formOpen = false; render(); },
        }),
        el('button', {
          type: 'submit',
          class: 'btn small primary',
          disabled: state.submitting,
          text: state.submitting ? '保存中…' : '保存记录',
        }),
      ),
      );
      return form;
    }

    function renderEditForm(item) {
      const statusSel = el('select', { name: 'status' });
      for (const [val, label] of STATUS_OPTIONS) {
        const opt = el('option', { value: val, text: label });
        if (item.status === val) opt.selected = true;
        statusSel.append(opt);
      }
      const outcomeSel = el('select', { name: 'outcome' });
      for (const [val, label] of OUTCOME_OPTIONS) {
        const opt = el('option', { value: val, text: label });
        if ((item.outcome || '') === val) opt.selected = true;
        outcomeSel.append(opt);
      }

      const form = el('form', {
        class: 'inf-growth-editor',
        onsubmit: (e) => {
          e.preventDefault();
          submitUpdate(item, form);
        },
      },
      el('div', { class: 'inf-growth-grid' },
        createField('状态', statusSel),
        createField('结论', outcomeSel),
        createField('跟进 / 复盘日', el('input', { name: 'due', type: 'date', value: item.due || '' })),
        createField('关联待办 ID', el('input', { name: 'linked_task_id', type: 'text', value: item.linked_task_id || '', placeholder: 'T-xxxx', maxlength: 40 })),
        createField('详情', el('textarea', { name: 'detail', required: true, maxlength: 2000, rows: 2 }, item.detail || ''), true),
        createField('证据', el('textarea', { name: 'evidence', required: true, maxlength: 2000, rows: 2 }, item.evidence || ''), true),
        createField('复盘备注', el('textarea', { name: 'outcome_note', maxlength: 1000, rows: 2, placeholder: '记录验证结果或原因…' }, item.outcome_note || ''), true),
      ),
      el('div', { class: 'inf-growth-form-foot' },
        el('button', {
          type: 'button',
          class: 'btn small',
          text: '取消',
          onclick: () => { state.editingId = ''; render(); },
        }),
        el('button', {
          type: 'submit',
          class: 'btn small primary',
          disabled: state.submitting,
          text: state.submitting ? '保存中…' : '保存修改',
        }),
      ),
      );
      return form;
    }

    function renderCard(item) {
      const href = safeHref(item.url);
      const isEditing = state.editingId === item.id;
      const statusText = STATUS_LABELS[item.status] || item.status;
      const outcomeText = item.outcome ? (OUTCOME_LABELS[item.outcome] || item.outcome) : '';

      const badges = el('div', { class: 'inf-growth-badges' },
        el('span', { class: `inf-growth-badge status-${item.status}`, text: statusText }),
        outcomeText ? el('span', { class: `inf-growth-badge outcome-${item.outcome}`, text: outcomeText }) : null,
        item.linked_task_id ? el('span', { class: 'inf-growth-badge task', text: item.linked_task_id }) : null,
      );

      const meta = el('div', { class: 'inf-growth-meta' },
        el('span', { text: item.site }),
        el('span', { class: 'inf-growth-key', text: item.key }),
        item.due ? el('span', { text: `复盘 ${item.due}` }) : null,
        item.updated_at ? el('span', { text: `${item.updated_by || '站长'} · ${fmtTime(item.updated_at)}` }) : null,
      );

      const metrics = item.kind === 'experiment' && (item.metric || item.baseline || item.target)
        ? el('div', { class: 'inf-growth-metrics' },
          item.metric ? el('span', {}, el('em', { text: '指标' }), ' ', item.metric) : null,
          item.baseline ? el('span', {}, el('em', { text: '基线' }), ' ', item.baseline) : null,
          item.target ? el('span', {}, el('em', { text: '目标' }), ' ', item.target) : null,
        )
        : null;

      const cardActions = el('div', { class: 'inf-growth-card-actions' },
        el('button', {
          type: 'button',
          class: 'btn small',
          text: isEditing ? '收起编辑' : '更新状态',
          onclick: () => {
            state.editingId = isEditing ? '' : item.id;
            render();
          },
        }),
        el('button', {
          type: 'button',
          class: 'btn small',
          disabled: state.proposingId === item.id,
          text: state.proposingId === item.id ? '创建中…' : '转成待办',
          onclick: () => proposeTask(item),
        }),
      );

      return el('article', { class: 'inf-growth-card' },
        el('div', { class: 'inf-growth-card-top' },
          el('div', { class: 'inf-growth-card-head' },
            el('h3', { class: 'inf-growth-card-title', text: item.title }),
            meta,
          ),
          badges,
        ),
        href ? el('p', { class: 'inf-growth-url-row' },
          el('a', {
            href,
            target: '_blank',
            rel: 'noopener noreferrer',
            class: 'inf-growth-url',
            text: item.url,
          }),
        ) : null,
        metrics,
        el('p', { class: 'inf-growth-text', text: item.detail }),
        el('p', { class: 'inf-growth-evidence' },
          el('span', { class: 'inf-growth-evidence-label', text: '证据' }),
          item.evidence,
        ),
        item.outcome_note ? el('p', { class: 'inf-growth-note-text' },
          el('span', { class: 'inf-growth-evidence-label', text: '复盘' }),
          item.outcome_note,
        ) : null,
        cardActions,
        isEditing ? renderEditForm(item) : null,
      );
    }

    function renderList() {
      if (state.status === 'loading') {
        return el('div', { class: 'inf-growth-empty', text: '正在加载增长中心…' });
      }
      if (state.status === 'error') {
        return el('div', { class: 'inf-growth-empty is-err' },
          el('strong', { text: '无法加载增长中心' }),
          el('span', { text: state.error }),
        );
      }
      if (state.status === 'not_configured') {
        return el('div', { class: 'inf-growth-empty' },
          el('strong', { text: '尚未配置允许的站点白名单' }),
          el('span', { text: '请先在工作区配置 DOT_OPS_SITES_JSON 后再新增竞品情报、QA 或增长实验。' }),
        );
      }
      const filtered = state.items.filter((x) => x.kind === state.kind);
      if (!filtered.length) {
        const tabMeta = TABS.find((t) => t.key === state.kind) || TABS[0];
        const totalAll = (state.counts.competitor || 0) + (state.counts.qa || 0) + (state.counts.experiment || 0);
        return el('div', { class: 'inf-growth-empty' },
          el('strong', { text: `暂无${tabMeta.label}记录` }),
          el('span', {
            text: totalAll === 0
              ? `${tabMeta.desc}。Agent 写入运营日志或待办不会自动出现在这里，需通过 submit_growth 提交（竞品/QA/实验）。`
              : `${tabMeta.desc}（当前其他分类共有 ${totalAll} 条记录，可点击上方页签切换）。`,
          }),
        );
      }
      return el('div', { class: 'inf-growth-list' }, ...filtered.map(renderCard));
    }

    function render() {
      const notice = state.notice
        ? el('div', { class: `inf-growth-notice tone-${state.noticeTone}`, role: 'status', text: state.notice })
        : null;
      privateBody.replaceChildren(
        renderHeader(),
        renderToolbar(),
        notice,
        renderCreateForm(),
        renderList(),
      );
    }

    render();
    load();
  }

  window.InfGrowth = { mount };
})();
