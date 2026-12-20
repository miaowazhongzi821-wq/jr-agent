'use strict';
function mountNativeWorkspaceSettings(container) {
  if (!container || container.firstChild) return;
  const template = document.getElementById('workspace-settings-template');
  if (!template) return;
  const root = document.documentElement;
  const note = document.createElement('p');
  note.className = 'module-private-note muted';
  note.textContent = '展示模式已开启。关闭展示模式后可查看此模块。';
  const panel = document.createElement('div');
  panel.className = 'native-workspace-settings';
  container.append(note,panel);
  let controller;
  const sync = () => {
    const privateMode = root.classList.contains('pv-on');
    note.hidden = !privateMode;
    panel.hidden = privateMode;
    if (privateMode || !container.isConnected) {
      controller?.abort();
      controller = undefined;
      const old = panel.firstElementChild;
      if (old) panel.removeChild(old);
    } else if (!controller) {
      controller = new AbortController();
      const content = document.createElement('div');
      content.append(template.content.cloneNode(true));
      panel.append(content);
      initNativeWorkspaceSettings(content,controller.signal);
    }
  };
  const lifecycle = new MutationObserver(() => {
    if (!container.isConnected) {
      controller?.abort();
      lifecycle.disconnect();
    } else sync();
  });
  lifecycle.observe(root,{attributes:true,attributeFilter:['class']});
  lifecycle.observe(view,{childList:true});
  sync();
}

function initNativeWorkspaceSettings(panel, signal) {
const $ = id => panel.querySelector('#ws-' + id);
const tabs = [...panel.querySelectorAll('[role=tab]')];
const modules = tabs.map(tab => tab.getAttribute('aria-controls').slice(3));
const str = x => typeof x === 'string' ? x : typeof x === 'number' ? String(x) : '';
const trim = id => $(id).value.trim();
const rows = x => Array.isArray(x) ? x.filter(v => v && typeof v === 'object' && !Array.isArray(v)) : [];
const el = (tag,text) => {const n=document.createElement(tag); n.textContent=str(text); return n;};
const say = (id,text) => { const n = $(id); if (n) n.textContent = text; };
let createdToken = '';
let createdTransport = 'bearer';
let createdRecordId = '';
let dotUrlRevealed = false;
let activeModule = modules[0] || '';
let createGen = 0;
function clearCreatedToken() {
  createGen++;
  createdToken = '';
  createdTransport = 'bearer';
  createdRecordId = '';
  dotUrlRevealed = false;
  if ($('tok-plain')) $('tok-plain').textContent = '';
  if ($('tok-created')) $('tok-created').hidden = true;
  say('tok-copy-status', '');
}
function activate(key) {
  activeModule = key;
  for (const [i, tab] of tabs.entries()) {
    const active = modules[i] === key;
    tab.setAttribute('aria-selected', String(active));
    tab.tabIndex = active ? 0 : -1;
    $(modules[i]).hidden = !active;
  }
  if (key !== 'mcp') clearCreatedToken();
}
for (const [i, tab] of tabs.entries()) {
  tab.addEventListener('click', () => {
    activate(modules[i]);
  });
  tab.addEventListener('keydown', e => {
    const target = ({ ArrowLeft: (i + tabs.length - 1) % tabs.length, ArrowRight: (i + 1) % tabs.length,
      Home: 0, End: tabs.length - 1 })[e.key];
    if (target == null) return;
    e.preventDefault(); tabs[target].focus(); tabs[target].click();
  });
}
activate(modules[0]);
const settings = '/api/workspace/settings';
const selected = new Map(), catalog = new Map();
const key = s => JSON.stringify([s.engineId,s.siteId]);
const normalize = s => ({engineId:str(s.engineId),siteId:str(s.siteId ?? s.id),domain:str(s.domain),label:str(s.label ?? s.name)});
const validId = x => /^[\w.:-]{1,120}$/.test(x);
const validDomain = x => /^(?=.{1,253}$)(?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)+[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i.test(x);
const validSite = s => validId(s.engineId) && validId(s.siteId) && validDomain(s.domain);
const validEndpoint = s => {
  if (!s) return true;
  try { const u = new URL(s); return u.protocol === 'https:' && !!u.hostname && !u.username && !u.password && !u.search && !u.hash; }
  catch { return false; }
};
function credentials(prefix) {
  const action = $(prefix+'-action').value;
  const row = $(prefix+'-secret-row'), field = $(prefix+'-secret');
  row.hidden = action !== 'replace';
  field.required = action === 'replace';
  if (row.hidden) field.value = '';
  if (prefix === 'mcp') $('mcp-controls').hidden = row.hidden;
}
function renderSites() {
  const picker = $('site-picker');
  const items = new Map([...catalog,...selected]);
  picker.replaceChildren();
  for (const [id,site] of items) {
    const label = el('label');
    label.className='ws-check-row site-option';
    const cb = el('input'); cb.type='checkbox'; cb.checked=selected.has(id);
    cb.addEventListener('change',() => {
      if (cb.checked) selected.set(id,site); else selected.delete(id);
      if (!cb.checked && !catalog.has(id)) renderSites();
    });
    const info = el('span');
    info.append(el('strong',site.label || site.domain),el('small',site.domain + ' · ' + site.engineId + ' / ' + site.siteId));
    label.append(cb,info); picker.append(label);
  }
}
function renderConnections(r) {
  const box = $('mcp-connections');
  if (!box) return;
  box.replaceChildren();
  const list = rows(r.mcpConnections);
  if (!list.length) { const p = el('p','暂无连接。'); p.className='hint'; box.append(p); return; }
  for (const c of list) {
    const row = el('div'); row.className = 'ws-conn-row';
    const info = el('span'); info.className = 'ws-conn-info';
    info.append(el('strong',str(c.label)||str(c.key)),
      el('small',(str(c.host)||'本机') + ' · ' + (c.tokenConfigured ? '令牌已配置' : '未配置令牌')));
    const status = el('span'); status.className = 'ws-conn-status'; status.setAttribute('role','status');
    const test = el('button','测试连接'); test.type = 'button';
    test.addEventListener('click', async () => {
      test.disabled = true; status.textContent = '测试中…';
      try {
        const res = await call('/api/workspace/mcp-test',{method:'POST',
          headers:{'Content-Type':'application/json'},body:JSON.stringify({key:str(c.key)})});
        status.textContent = res.status === 'ok'
          ? '连接正常' + (res.tools != null ? '，' + res.tools + ' 个工具' : '') + (res.latencyMs != null ? '，' + res.latencyMs + 'ms' : '') + (res.note ? '（' + res.note + '）' : '')
          : res.status === 'not_configured' ? '未配置完整（地址或令牌缺失）'
          : res.reason === 'authorization_failed' ? '令牌被拒绝，请轮换令牌' : '连接失败，请检查地址与令牌';
      } catch { status.textContent = '测试失败，请稍后重试'; }
      finally { test.disabled = false; }
    });
    row.append(info,test,status);
    if (c.kind === 'integration') {
      const del = el('button','删除'); del.type = 'button';
      del.addEventListener('click', async () => {
        del.disabled = true;
        try {
          const cur = await call(settings);
          const items = rows(cur.integrations).filter(x => str(x.id) !== str(c.key).slice(12))
            .map(x => ({id:str(x.id),label:str(x.label),type:str(x.type)||'mcp'}));
          const saved = await call(settings,{method:'POST',headers:{'Content-Type':'application/json'},
            body:JSON.stringify({integrations:{items}})});
          hydrate(saved.gfs ? saved : await call(settings));
          say('status-mcp-manage','集成已删除。');
        } catch { say('status-mcp-manage','删除失败，请重试。'); del.disabled = false; }
      });
      row.append(del);
    }
    box.append(row);
  }
}
// inf 自身 MCP 多把令牌：列表掩码、生成明文只显示一次、可吊销
const tokDate = v => str(v) ? str(v).slice(0,10) : '—';
let tokenCatalog = { groups: [], presets: [], highRiskCapabilities: [] };
let tokenAgents = [];
let creatingToken = false;
let editingTokenId = '';
let auditOpenId = '';
const dotServerUrlOf = token => 'https://sea.heimaomi.com/mcp?token=' + encodeURIComponent(token);

function currentTransport() {
  return $('tok-transport-url')?.checked ? 'url' : 'bearer';
}

function getCheckedCaps(container) {
  if (!container) return [];
  return [...container.querySelectorAll('input[data-cap]:checked')].map(el => el.dataset.cap).filter(Boolean);
}

function setCheckedCaps(container, caps) {
  if (!container) return;
  const set = new Set(Array.isArray(caps) ? caps : []);
  for (const box of container.querySelectorAll('input[data-cap]')) {
    box.checked = set.has(box.dataset.cap);
  }
}

function allBusinessCaps() {
  const presets = rows(tokenCatalog.presets);
  const allPreset = presets.find(p => p.id === 'all_business');
  if (allPreset && Array.isArray(allPreset.capabilities) && allPreset.capabilities.length) {
    return [...new Set(allPreset.capabilities.filter(Boolean))];
  }
  if (Array.isArray(tokenCatalog.allCapabilities) && tokenCatalog.allCapabilities.length) {
    return [...new Set(tokenCatalog.allCapabilities.filter(Boolean))];
  }
  const keys = [];
  for (const group of rows(tokenCatalog.groups)) {
    for (const item of rows(group.items)) {
      if (item.key) keys.push(item.key);
    }
  }
  return [...new Set(keys)];
}

function readonlyCaps() {
  const ro = rows(tokenCatalog.presets).find(p => p.id === 'readonly');
  if (ro && Array.isArray(ro.capabilities)) return [...new Set(ro.capabilities.filter(Boolean))];
  return [];
}

function describeCapsSelection(selectedCaps) {
  const all = allBusinessCaps();
  const total = all.length;
  const selectedSet = new Set(Array.isArray(selectedCaps) ? selectedCaps.filter(Boolean) : []);
  const count = selectedSet.size;
  if (!total) return count ? `已选 ${count} 项` : '未勾选权限';
  if (count === 0) return `未勾选权限（0/${total} 项）`;
  const allMatch = all.every(k => selectedSet.has(k)) && count === total;
  if (allMatch) return `全部业务权限（${count}/${total} 项）`;
  const ro = readonlyCaps();
  if (ro.length && ro.length === count && ro.every(k => selectedSet.has(k))) {
    return `只读（${count}/${total} 项）`;
  }
  return `自定义（${count}/${total} 项）`;
}

function renderCapMatrix(container, selectedCaps = []) {
  if (!container) return;
  container.replaceChildren();
  const groups = rows(tokenCatalog.groups);
  const presets = rows(tokenCatalog.presets);
  if (!groups.length) {
    const p = el('p', '正在加载权限目录…');
    p.className = 'hint';
    container.append(p);
    return;
  }

  const summaryLine = el('p', '');
  summaryLine.className = 'hint';
  const updateSummary = () => {
    summaryLine.textContent = '当前权限：' + describeCapsSelection(getCheckedCaps(container));
  };

  const quickRow = el('div');
  quickRow.className = 'ws-preset-row';
  const btnAll = el('button', '设为全部业务权限');
  btnAll.type = 'button';
  btnAll.dataset.preset = 'all_business';
  btnAll.addEventListener('click', () => {
    setCheckedCaps(container, allBusinessCaps());
    updateSummary();
  });
  const btnReadonly = el('button', '设为只读');
  btnReadonly.type = 'button';
  btnReadonly.dataset.preset = 'readonly';
  btnReadonly.addEventListener('click', () => {
    setCheckedCaps(container, readonlyCaps());
    updateSummary();
  });
  quickRow.append(btnAll, btnReadonly);

  const details = document.createElement('details');
  details.open = false;
  const detailsSummary = el('summary', '高级：自定义细化权限（一般不用改）');
  details.append(detailsSummary);

  const extraPresets = presets.filter(p => p.id !== 'all_business' && p.id !== 'readonly');
  if (extraPresets.length) {
    const presetRow = el('div');
    presetRow.className = 'ws-preset-row';
    for (const preset of extraPresets) {
      const btn = el('button', preset.label);
      btn.type = 'button';
      btn.dataset.preset = preset.id;
      btn.addEventListener('click', () => {
        setCheckedCaps(container, preset.capabilities);
        updateSummary();
      });
      presetRow.append(btn);
    }
    details.append(presetRow);
  }

  const selectedSet = new Set(Array.isArray(selectedCaps) ? selectedCaps : []);
  for (const group of groups) {
    const grp = el('div');
    grp.className = 'ws-cap-group';
    grp.append(el('h4', group.label));
    const grid = el('div');
    grid.className = 'ws-cap-grid';
    for (const item of rows(group.items)) {
      const lbl = document.createElement('label');
      lbl.className = 'ws-check-row';
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.dataset.cap = item.key;
      input.checked = selectedSet.has(item.key);
      input.addEventListener('change', updateSummary);
      const span = document.createElement('span');
      const title = el('strong', item.label);
      if (item.risk === 'high') title.className = 'ws-cap-risk';
      span.append(title);
      if (item.description) {
        span.append(document.createElement('br'));
        const small = el('small', item.description);
        small.className = 'hint';
        span.append(small);
      }
      lbl.append(input, span);
      grid.append(lbl);
    }
    grp.append(grid);
    details.append(grp);
  }

  container.append(summaryLine, quickRow, details);
  updateSummary();
}

function renderAgentSelect(selectEl, selectedKey = '') {
  if (!selectEl) return;
  const prev = selectedKey || selectEl.value;
  selectEl.replaceChildren();
  const placeholder = new Option('请选择所属 Agent 身份', '');
  selectEl.append(placeholder);
  for (const a of rows(tokenAgents)) {
    const text = a.roleSummary ? `${a.label}（${a.roleSummary}）` : a.label;
    selectEl.append(new Option(text, a.key));
  }
  if (prev && rows(tokenAgents).some(a => a.key === prev)) {
    selectEl.value = prev;
  } else {
    selectEl.value = '';
  }
}

function confirmHighRiskIfNeeded(caps) {
  const high = new Set(Array.isArray(tokenCatalog.highRiskCapabilities) ? tokenCatalog.highRiskCapabilities : []);
  const hit = caps.filter(c => high.has(c));
  if (!hit.length) return true;
  return confirm('当前权限包含审批任务与发布台账记录权限，确认授予吗？（站点生产发布与高危动作仍保留审批/互验边界）');
}

function renderAuditBox(container, entries) {
  container.replaceChildren();
  const list = rows(entries);
  if (!list.length) {
    const p = el('p', '暂无调用记录（仅记录工具实际执行与拒绝结果）。');
    p.className = 'hint';
    container.append(p);
    return;
  }
  const ul = document.createElement('ul');
  ul.className = 'ws-audit-list';
  for (const entry of list) {
    const li = document.createElement('li');
    const left = el('span', `${tokDate(entry.at)} · ${entry.toolName}${entry.action && entry.action !== 'call' ? ' (' + entry.action + ')' : ''}`);
    const badgeText = entry.outcome === 'ok' ? '成功' : entry.outcome === 'denied' ? '已拒绝' : '失败';
    const right = el('span', `${entry.agentLabel || entry.agentKey} · ${badgeText}${entry.detail && entry.detail !== 'ok' ? ' · ' + entry.detail : ''}`);
    li.append(left, right);
    ul.append(li);
  }
  container.append(ul);
}

function renderTokens(list) {
  const box = $('mcp-tokens');
  if (!box) return;
  box.replaceChildren();
  const items = rows(list);
  if (!items.length) { const p = el('p','还没有单独生成的令牌。用下面的表单给每个 agent 生成一把。'); p.className='hint'; box.append(p); return; }
  for (const t of items) {
    const wrap = el('div'); wrap.className = 'ws-tok-item';
    const row = el('div'); row.className = 'ws-conn-row';
    const info = el('span'); info.className = 'ws-conn-info';
    const state = t.status === 'revoked' ? '已吊销' : t.status === 'expired' ? '已过期' : '可用';
    const transportLabel = t.transport === 'url' ? 'URL 链接（Dot）' : 'Bearer 请求头';
    const agentLabel = str(t.agentLabel) || '未绑定';
    const capText = str(t.capabilitySummary) || (t.permission === 'write' ? '可写' : t.permission === 'contribute' ? '协作提议' : '只读');
    info.append(
      el('strong', `${str(t.name)} · ${agentLabel}`),
      el('small', `${str(t.prefix)}… · ${transportLabel} · ${capText} · ${state}`),
      el('small', `创建 ${tokDate(t.createdAt)} · 到期 ${t.expiresAt ? tokDate(t.expiresAt) : '不过期'} · 最后认证 ${t.lastUsedAt ? tokDate(t.lastUsedAt) : '还没认证过'} · 最近调用 ${t.lastCallAt ? tokDate(t.lastCallAt) : '暂无'}`),
    );
    row.append(info);

    const actions = el('div'); actions.className = 'ws-tok-actions';
    if (t.status === 'active') {
      const editBtn = el('button', editingTokenId === t.id ? '收起权限' : '编辑权限');
      editBtn.type = 'button';
      editBtn.addEventListener('click', () => {
        editingTokenId = editingTokenId === t.id ? '' : t.id;
        renderTokens(items);
      });
      actions.append(editBtn);
    }
    const auditBtn = el('button', auditOpenId === t.id ? '收起记录' : '调用记录');
    auditBtn.type = 'button';
    actions.append(auditBtn);
    if (t.status === 'active') {
      const revoke = el('button','吊销'); revoke.type = 'button';
      revoke.addEventListener('click', async () => {
        if (!confirm('吊销「' + str(t.name) + '」这把令牌？用它的 agent 会立刻连不上。')) return;
        revoke.disabled = true;
        try {
          const r = await call('/api/workspace/mcp-tokens',{method:'POST',
            headers:{'Content-Type':'application/json'},body:JSON.stringify({action:'revoke',id:str(t.id)})});
          if (createdRecordId && str(t.id) === createdRecordId) clearCreatedToken();
          if (editingTokenId === str(t.id)) editingTokenId = '';
          if (r.agents) tokenAgents = rows(r.agents);
          renderTokens(r.tokens);
          say('status-mcp-token','已吊销。');
        } catch (err) { say('status-mcp-token', err.message || '吊销失败，请重试。'); revoke.disabled = false; }
      });
      actions.append(revoke);
    }
    row.append(actions);
    wrap.append(row);

    const auditBox = el('div');
    auditBox.className = 'ws-audit-box';
    auditBox.hidden = auditOpenId !== t.id;
    auditBtn.addEventListener('click', async () => {
      if (auditOpenId === t.id) {
        auditOpenId = '';
        auditBox.hidden = true;
        auditBtn.textContent = '调用记录';
        return;
      }
      auditOpenId = t.id;
      auditBtn.textContent = '收起记录';
      auditBox.hidden = false;
      auditBox.replaceChildren(el('p', '正在读取近期调用记录…'));
      try {
        const res = await call('/api/workspace/mcp-tokens?auditTokenId=' + encodeURIComponent(t.id));
        renderAuditBox(auditBox, res.entries);
      } catch {
        auditBox.replaceChildren(el('p', '暂时读不到调用记录。'));
      }
    });
    if (auditOpenId === t.id) {
      auditBox.replaceChildren(el('p', '正在读取近期调用记录…'));
      call('/api/workspace/mcp-tokens?auditTokenId=' + encodeURIComponent(t.id))
        .then(res => renderAuditBox(auditBox, res.entries))
        .catch(() => auditBox.replaceChildren(el('p', '暂时读不到调用记录。')));
    }
    wrap.append(auditBox);

    if (t.status === 'active' && editingTokenId === t.id) {
      const editBox = el('div');
      editBox.className = 'ws-tok-edit';
      const title = el('p', t.policyMode === 'legacy' && !t.agentKey
        ? '该旧令牌尚未绑定身份。请先选择所属 Agent，再保存权限（原密钥不变，旧版权限将转为独立策略）。'
        : '在线调整权限后，服务端在下次请求立即生效（客户端可能需要刷新工具列表，无需重新复制密钥）。');
      title.className = 'hint';
      editBox.append(title);

      let bindSelect = null;
      if (!t.agentKey) {
        const bindLabel = document.createElement('label');
        bindLabel.textContent = '绑定所属 Agent（必填，绑定后不可改换他人）';
        bindSelect = document.createElement('select');
        renderAgentSelect(bindSelect, '');
        bindLabel.append(bindSelect);
        editBox.append(bindLabel);
      }

      const matrix = el('div');
      renderCapMatrix(matrix, t.capabilities);
      editBox.append(matrix);

      const editActions = el('div');
      editActions.className = 'actions';
      const saveBtn = el('button', '保存权限');
      saveBtn.type = 'button';
      const cancelBtn = el('button', '取消');
      cancelBtn.type = 'button';
      const editMsg = el('p', '');
      editMsg.className = 'hint';
      editMsg.setAttribute('role', 'status');

      cancelBtn.addEventListener('click', () => {
        editingTokenId = '';
        renderTokens(items);
      });
      saveBtn.addEventListener('click', async () => {
        const nextCaps = getCheckedCaps(matrix);
        const chosenAgent = bindSelect ? bindSelect.value : undefined;
        if (bindSelect && !chosenAgent) {
          editMsg.textContent = '请先选择所属 Agent。';
          return;
        }
        if (!confirmHighRiskIfNeeded(nextCaps)) return;
        saveBtn.disabled = true;
        editMsg.textContent = '正在保存…';
        try {
          const r = await call('/api/workspace/mcp-tokens', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              action: 'update_policy',
              id: str(t.id),
              capabilities: nextCaps,
              expectedRevision: Number.isInteger(t.revision) ? t.revision : 0,
              ...(chosenAgent ? { agentKey: chosenAgent } : {}),
            }),
          });
          editingTokenId = '';
          if (r.agents) tokenAgents = rows(r.agents);
          renderTokens(r.tokens);
          say('status-mcp-token', '已保存权限，服务端下次请求立即生效（部分客户端需刷新工具列表）。');
        } catch (err) {
          editMsg.textContent = err.message || '保存失败，请刷新重试。';
          saveBtn.disabled = false;
        }
      });
      editActions.append(saveBtn, cancelBtn, editMsg);
      editBox.append(editActions);
      wrap.append(editBox);
    }

    box.append(wrap);
  }
}

async function loadTokens() {
  try {
    const data = await call('/api/workspace/mcp-tokens');
    if (data.catalog) tokenCatalog = data.catalog;
    tokenAgents = rows(data.agents);
    renderAgentSelect($('tok-agent'));
    const defaultCaps = allBusinessCaps();
    renderCapMatrix($('tok-cap-box'), defaultCaps);
    renderTokens(data.tokens);
  }
  catch { const box = $('mcp-tokens'); if (box) { const p = el('p','令牌列表暂时读不到，刷新重试。'); p.className='hint'; box.replaceChildren(p); } }
}

function renderCreatedToken() {
  const isDotUrl = createdTransport === 'url';
  if ($('tok-created-title')) $('tok-created-title').textContent = isDotUrl ? 'URL 链接已生成，仅本次可复制' : '新令牌已生成，只显示这一次';
  if ($('tok-created-hint')) $('tok-created-hint').textContent = isDotUrl
    ? '该 URL 等同密码，默认已遮罩。请点击下方「复制 Dot 服务器 URL」贴到 Dot 的「服务器 URL」，身份验证选「无 / No Auth」（不支持 OAuth），离开本页会自动清除。'
    : '复制后贴进那个 agent 的 MCP 配置，关掉这页就再也看不到明文。';
  if ($('tok-copy')) $('tok-copy').hidden = isDotUrl;
  if ($('tok-copy-config')) $('tok-copy-config').hidden = isDotUrl;
  if ($('tok-copy-dot-url')) $('tok-copy-dot-url').hidden = !isDotUrl;
  if ($('tok-toggle-dot-url')) {
    $('tok-toggle-dot-url').hidden = !isDotUrl;
    $('tok-toggle-dot-url').textContent = dotUrlRevealed ? '隐藏链接' : '显示链接';
  }
  if ($('tok-plain')) {
    if (!createdToken) $('tok-plain').textContent = '';
    else if (isDotUrl) $('tok-plain').textContent = dotUrlRevealed ? dotServerUrlOf(createdToken) : 'https://sea.heimaomi.com/mcp?token=••••••••（点击“复制 Dot 服务器 URL”使用）';
    else $('tok-plain').textContent = createdToken;
  }
  if ($('tok-created')) {
    $('tok-created').hidden = !createdToken;
    if (createdToken) $('tok-created').focus?.();
  }
}

function syncTokTransportUi() {
  const isUrl = currentTransport() === 'url';
  if ($('tok-dot-hint')) $('tok-dot-hint').hidden = !isUrl;
  if ($('tok-days')) {
    $('tok-days').max = isUrl ? '30' : '3650';
    $('tok-days').placeholder = isUrl ? '默认 7（1–30 天）' : '例如 90（留空不过期）';
  }
  if ($('tok-days-label')?.firstChild?.nodeType === 3) {
    $('tok-days-label').firstChild.textContent = isUrl ? '有效天数（URL 模式 1–30 天，留空默认 7 天）' : '有效天数（留空不过期）';
  }
}
$('tok-transport-bearer')?.addEventListener('change', syncTokTransportUi);
$('tok-transport-url')?.addEventListener('change', syncTokTransportUi);
syncTokTransportUi();

$('tok-add-agent-toggle')?.addEventListener('click', () => {
  const box = $('tok-agent-creator');
  if (!box) return;
  box.hidden = !box.hidden;
  if (!box.hidden) $('new-agent-label')?.focus();
});
$('new-agent-cancel')?.addEventListener('click', () => {
  if ($('tok-agent-creator')) $('tok-agent-creator').hidden = true;
  if ($('new-agent-status')) say('new-agent-status', '');
});
$('new-agent-save')?.addEventListener('click', async () => {
  const label = trim('new-agent-label');
  const roleSummary = trim('new-agent-role');
  if (!label) { say('new-agent-status', '请填写新 Agent 名称。'); return; }
  const btn = $('new-agent-save');
  if (btn) btn.disabled = true;
  say('new-agent-status', '正在创建…');
  try {
    const r = await call('/api/workspace/mcp-tokens', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'create_agent', label, roleSummary }),
    });
    tokenAgents = rows(r.agents);
    renderAgentSelect($('tok-agent'), r.agent?.key || '');
    $('new-agent-label').value = '';
    $('new-agent-role').value = '';
    $('tok-agent-creator').hidden = true;
    say('new-agent-status', '');
    say('status-mcp-token', `已新增 Agent「${str(r.agent?.label)}」。`);
  } catch (err) {
    say('new-agent-status', err.message || '创建失败，请检查名称是否重复。');
  } finally {
    if (btn) btn.disabled = false;
  }
});

$('form-mcp-token')?.addEventListener('submit', async e => {
  e.preventDefault();
  if (creatingToken) return;
  const agentKey = $('tok-agent')?.value || '';
  if (!agentKey) { say('status-mcp-token', '请先选择所属 Agent 身份。'); return; }
  const transport = currentTransport();
  const isUrl = transport === 'url';
  const name = trim('tok-name');
  const days = trim('tok-days');
  const maxDays = isUrl ? 30 : 3650;
  if (days && (!/^\d+$/.test(days) || Number(days) < 1 || Number(days) > maxDays)) {
    say('status-mcp-token', isUrl ? 'URL 链接有效天数仅允许 1–30 的整数，留空默认 7 天。' : '有效天数填 1–3650 的整数，或留空不过期。'); return;
  }
  const capabilities = getCheckedCaps($('tok-cap-box'));
  if (!confirmHighRiskIfNeeded(capabilities)) return;
  clearCreatedToken();
  const myGen = ++createGen;
  creatingToken = true;
  const submitBtn = $('form-mcp-token')?.querySelector('button[type="submit"]');
  if (submitBtn) submitBtn.disabled = true;
  say('status-mcp-token','正在生成…');
  try {
    const r = await call('/api/workspace/mcp-tokens',{method:'POST',
      headers:{'Content-Type':'application/json'},
      body:JSON.stringify({
        action: 'create',
        agentKey,
        transport,
        capabilities,
        ...(name ? { name } : {}),
        ...(days ? { expiresDays: Number(days) } : (isUrl ? { expiresDays: 7 } : {})),
      })});
    if (r.agents) tokenAgents = rows(r.agents);
    renderTokens(r.tokens);
    $('tok-name').value = ''; $('tok-days').value = '';
    if (myGen !== createGen || activeModule !== 'mcp' || signal.aborted || document.documentElement.classList.contains('pv-on')) {
      return;
    }
    createdToken = str(r.token);
    createdTransport = str(r.record?.transport) || transport;
    createdRecordId = str(r.record?.id);
    dotUrlRevealed = false;
    renderCreatedToken();
    say('status-mcp-token', createdTransport === 'url' ? 'URL 链接已生成，仅限本次复制，切勿发进聊天。' : '已生成，马上复制上面的明文。');
  } catch (err) { say('status-mcp-token', err.message || '生成失败，请重试。'); }
  finally { creatingToken = false; if (submitBtn) submitBtn.disabled = false; }
});
const copyText = async (text, ok) => {
  try { await navigator.clipboard.writeText(text); say('tok-copy-status',ok); }
  catch { say('tok-copy-status','剪贴板不可用，请手动点击“显示链接”后复制。'); }
};
$('tok-copy')?.addEventListener('click', () => createdToken && copyText(createdToken,'令牌已复制。'));
$('tok-copy-config')?.addEventListener('click', () => createdToken && copyText(JSON.stringify(
  {mcpServers:{'inf-agent':{url:'https://sea.heimaomi.com/mcp',
    headers:{Authorization:'Bearer ' + createdToken}}}}, null, 2),'完整配置已复制，贴进 agent 的 MCP 配置即可。'));
$('tok-copy-dot-url')?.addEventListener('click', () => createdToken && copyText(dotServerUrlOf(createdToken), 'Dot 服务器 URL 已复制，请贴到 Dot 的服务器 URL（认证选无）。'));
$('tok-toggle-dot-url')?.addEventListener('click', () => {
  if (!createdToken || createdTransport !== 'url') return;
  dotUrlRevealed = !dotUrlRevealed;
  renderCreatedToken();
});
$('tok-clear')?.addEventListener('click', clearCreatedToken);
window.addEventListener('pagehide', clearCreatedToken, { signal });
window.addEventListener('hashchange', clearCreatedToken, { signal });
signal.addEventListener('abort', clearCreatedToken, { once: true });
for (const module of modules) {
  $('form-'+module)?.addEventListener('input', () => {
    panel.querySelector('#ws-tab-'+module)?.classList.add('dirty');
  });
  $('form-'+module)?.addEventListener('change', () => {
    panel.querySelector('#ws-tab-'+module)?.classList.add('dirty');
  });
}
function hydrate(r, module = 'all') {
  for (const m of modules) if (module === 'all' || module === m) panel.querySelector('#ws-tab-'+m)?.classList.remove('dirty');
  const use = key => module === 'all' || module === key;
  const gfs = r.gfs || {}, ops = r.ops || {};
  if (use('gfs')) {
  $('gfs-url').value = '';
  say('gfs-endpoint-status',gfs.endpointConfigured ? '已配置站群地址：'+(str(gfs.host)||'地址已隐藏') : '尚未配置站群地址。');
  const instBox = $('gfs-instances');
  if (instBox) {
    instBox.replaceChildren();
    for (const x of rows(gfs.instances)) {
      const row = el('p', `${str(x.label)||str(x.id)}（${str(x.id)}）· ${str(x.host)||'地址已隐藏'} · ${x.tokenConfigured ? '令牌已配置' : '未配置令牌'}`);
      row.className = 'hint'; instBox.append(row);
    }
    if (!rows(gfs.instances).length) { const row = el('p','尚未添加额外引擎。'); row.className='hint'; instBox.append(row); }
  }
  }
  if (use('mcp-manage')) renderConnections(r);
  if (use('mcp')) { $('ops-writes').checked = ops.allowWrites === true; loadTokens(); }
  if (use('schedule')) {
  for (const [id,value] of [['ops-enabled',ops.enabled],['ops-keyword',ops.keyword],['ops-search',ops.searchSync]]) $(id).checked = value === true;
  const week = [['Mon','一'],['Tue','二'],['Wed','三'],['Thu','四'],['Fri','五'],['Sat','六'],['Sun','日']];
  $('ops-time').value=ops.time||'18:00';
  $('ops-keyword-day').value=ops.keywordDay||1;
  for (const [id,value] of [['ops-competitor-day',ops.competitorDay||'Mon'],['ops-backlink-day',ops.backlinkDay||'Thu']]) {
    const sel=$(id); sel.replaceChildren(...week.map(([k,v])=>new Option('每周'+v,k))); sel.value=value;
  }
  const searchAvailable = ops.searchProviderConfigured === true || ops.searchSyncAvailable === true || ops.searchConfigured === true || (ops.searchSync === true && ops.searchProviderConfigured !== false && ops.searchSyncAvailable !== false && ops.searchConfigured !== false);
  $('ops-search').disabled = !searchAvailable;
  say('ops-search-status',(searchAvailable ? '' : '请先连接 Google Search Console 或 Bing。')+'搜索同步与 GFS 的 PVUV 分开。关闭后，已开始的同步仍可能完成。');
  }
  for (const [prefix,configured] of [['gfs',gfs.tokenConfigured],['mcp',r.mcp?.tokenConfigured]]) {
    if (!use(prefix)) continue;
    say(prefix+'-token-status',configured === true ? '令牌已配置，不显示原值。' : '尚未配置令牌。');
    $(prefix+'-action').value = 'keep'; credentials(prefix);
  }
  if (use('scope')) {
  selected.clear();
  for (const s of rows(ops.sites).map(normalize).filter(validSite)) selected.set(key(s),s);
  renderSites();
  }
}
async function call(path,options) {
  if (signal.aborted || document.documentElement.classList.contains('pv-on')) throw Error();
  const r = await fetch(path,{cache:'no-store',credentials:'same-origin',...options,signal,
    headers:{Accept:'application/json',...(options?.headers || {})}});
  const data = await r.json();
  if (signal.aborted || document.documentElement.classList.contains('pv-on')) throw Error();
  if (!data || typeof data !== 'object' || Array.isArray(data) || !r.ok && data.status !== 'not_configured') throw Object.assign(Error(data?.message || ''), { status: r.status });
  return data;
}
$('gfs-action').addEventListener('change',() => credentials('gfs'));
$('mcp-action').addEventListener('change',() => credentials('mcp'));
$('generate-token').addEventListener('click',() => {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  $('mcp-secret').value = Array.from(bytes, b => b.toString(16).padStart(2,'0')).join('');
  say('mcp-notice','新令牌已生成，尚未保存。请先复制，再保存设置。');
});
$('copy-token').addEventListener('click',async () => {
  const secret = trim('mcp-secret');
  if (!/^[A-Za-z0-9_-]{32,128}$/.test(secret)) {say('mcp-notice','请先生成或输入有效的新令牌。'); return;}
  try { await navigator.clipboard.writeText(secret); say('mcp-notice','待保存的新令牌已复制。请只粘贴到可信的客户端配置中。'); }
  catch { $('mcp-secret').focus(); $('mcp-secret').select(); say('mcp-notice','剪贴板不可用，请在令牌框中手动复制。'); }
});
$('mcp-copy-config')?.addEventListener('click',async () => {
  const text = $('mcp-config')?.textContent || '';
  try { await navigator.clipboard.writeText(text); say('mcp-copy-status','已复制，把令牌占位换成你保存的令牌。'); }
  catch { say('mcp-copy-status','剪贴板不可用，请手动选中配置复制。'); }
});
$('add-site').addEventListener('click',() => {
  const domain = trim('domain').toLowerCase();
  const s = {engineId:trim('engine'),siteId:trim('site'),domain,label:trim('label')};
  if (!validSite(s)) {say('site-status','请输入有效的引擎 ID、站点 ID 和域名（不含协议、路径或端口）。'); return;}
  selected.set(key(s),s); renderSites(); say('site-status','已加入待保存列表。');
  for (const id of ['engine','site','domain','label']) $(id).value = '';
});
$('discover').addEventListener('click', async () => {
  $('discover').disabled = true; say('discovery-status','正在读取已保存连接的授权站点…');
  try {
    const r = await call('/api/gfs/portfolio');
    if (r.status === 'not_configured') {say('discovery-status','GFS 尚未配置，请先保存地址和令牌。'); return;}
    if (!['ready','partial','empty'].includes(r.status)) throw Error();
    catalog.clear();
    for (const s of rows(r.sites).map(normalize).filter(validSite)) catalog.set(key(s),s);
    renderSites();
    say('discovery-status',(r.status === 'partial' ? '部分引擎未能读取。' : '') + (catalog.size ? '发现 '+catalog.size+' 个可选站点，请勾选后保存。':'没有发现可选站点。'));
  } catch {say('discovery-status','无法读取授权站点，请检查地址和令牌后重试。');}
  finally {$('discover').disabled = false;}
});
function modulePayload(module) {
  if (module === 'scope') return { ops: { sites:[...selected.values()] } };
  if (module === 'schedule') {
    const ops = { enabled:$('ops-enabled').checked, keyword:$('ops-keyword').checked,
      time:$('ops-time').value, competitorDay:$('ops-competitor-day').value,
      backlinkDay:$('ops-backlink-day').value, keywordDay:Number($('ops-keyword-day').value) };
    if (!$('ops-search').disabled) ops.searchSync = $('ops-search').checked;
    return { ops };
  }
  const action = $(module+'-action').value;
  const secret = action === 'replace' ? trim(module+'-secret') : '';
  if (module === 'mcp') {
    const mcp = {};
    if (action === 'replace') {
      if (!/^[A-Za-z0-9_-]{32,128}$/.test(secret)) throw Error('MCP 访问令牌必须为 32–128 个网址安全字符。');
      mcp.token = secret;
    }
    if (action === 'clear') mcp.clearToken = true;
    return { mcp, ops:{allowWrites:$('ops-writes').checked} };
  }
  const url = trim(module+'-url');
  if (url && action === 'keep') throw Error('填写新地址时，请同时设置新令牌或选择清除旧令牌。');
  if (!validEndpoint(url)) throw Error('请输入 HTTPS MCP 地址，不含用户名、密码、查询参数或片段。');
  if (action === 'replace' && !secret) throw Error('请输入新令牌，或将令牌操作改回「不更改」。');
  return { gfs: { url, ...(secret ? { token:secret } : {}), ...(action === 'clear' ? { clearToken:true } : {}) } };
}
$('form-gfs-instance').addEventListener('submit', async e => {
  e.preventDefault();
  const id = trim('gfs-inst-id'), label = trim('gfs-inst-label'), url = trim('gfs-inst-url'), secret = trim('gfs-inst-token');
  if (!/^[a-z][a-z0-9_-]{0,31}$/.test(id) || id === 'main' || !label || !validEndpoint(url) || !url) {
    say('status-gfs-instance','请填引擎名称、英文标识和 HTTPS MCP 地址。'); return;
  }
  say('status-gfs-instance','正在保存…');
  try {
    const cur = await call(settings);
    const existing = rows(cur.gfs?.instances).map(x => ({ id:str(x.id), label:str(x.label) }));
    const merged = existing.filter(x => x.id !== id).concat([{ id, label, url, ...(secret ? { token:secret } : {}) }]);
    // 已有引擎只带 id/label 时服务端保留其地址与令牌
    const r = await call(settings,{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({ gfs:{ instances:merged } })});
    if (!['ready','ok','saved'].includes(r.status)) throw Error();
    $('gfs-inst-token').value='';
    hydrate(r.gfs ? r : await call(settings),'gfs');
    say('status-gfs-instance','引擎已保存。到「站点范围」读取并勾选它的站点。');
  } catch { say('status-gfs-instance','未能保存，请核对地址和令牌后重试。'); }
});
let saving = false;
for (const module of modules) $('form-'+module).addEventListener('submit', async e => {
  e.preventDefault();
  const status = 'status-'+module;
  if (module === 'mcp-manage') {
    const id = trim('int-id'), label = trim('int-label'), url = trim('int-url'),
      secret = trim('int-token'), type = $('int-type').value;
    if (!/^[a-z][a-z0-9_-]{0,31}$/.test(id) || !label || (url && !validEndpoint(url))) {
      say(status,'请填名称、英文标识和有效的 HTTPS MCP 地址。'); return;
    }
    say(status,'正在保存…');
    try {
      const cur = await call(settings);
      const existing = rows(cur.integrations).map(x => ({id:str(x.id),label:str(x.label),type:str(x.type)||'mcp'}));
      const isNew = !existing.some(x => x.id === id);
      if (isNew && (!url || !secret)) { say(status,'新集成请填地址和令牌。'); return; }
      const items = existing.filter(x => x.id !== id)
        .concat([{id,label,type,...(url ? {url} : {}),...(secret ? {token:secret} : {})}]);
      const saved = await call(settings,{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({integrations:{items}})});
      if (!['ready','ok','saved'].includes(saved.status)) throw Error();
      $('int-token').value = '';
      hydrate(saved.gfs ? saved : await call(settings));
      say(status,'集成已保存，可在上方列表测试连接。');
    } catch { say(status,'未能保存：改地址时须同时给新令牌，请核对后重试。'); }
    return;
  }
  if (saving) { say(status,'正在保存另一个分类，请稍后重试。'); return; }
  let payload;
  try { payload = modulePayload(module); }
  catch (error) { say(status,error.message); return; }
  saving = true;
  const form = e.currentTarget;
  const disabled = [...form.elements].filter(input => !input.disabled);
  disabled.forEach(input => { input.disabled = true; });
  say(status,'正在保存…');
  if (['gfs','mcp'].includes(module)) $(module+'-secret').value='';
  let saved;
  try {
    const r = await call(settings,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});
    if (!['ready','ok','saved'].includes(r.status)) throw Error();
    saved = r.gfs && r.ops && r.mcp ? r : await call(settings);
    if (!saved.gfs || !saved.ops || !saved.mcp) { saved = null; throw Error(); }
  } catch {say(status,'未能确认保存。可重试；如需替换令牌，请重新输入。');}
  finally { disabled.forEach(input => { input.disabled = false; }); saving = false; }
  if (saved) {
    hydrate(saved,module);
    say(status,module === 'gfs' ? 'GFS 已保存。请在「站点范围」读取授权站点。' : '本分类已保存。');
  }
});
async function loadSettings() {
  const box = $('status');
  // 示例里不读真实连接设置：直接画示例态，不发注定 403 的请求
  if (document.documentElement.dataset.demo === '1') return showLoadError({ status: 403 });
  box.className = ''; box.replaceChildren(el('span','正在读取设置…'));
  try {
    const r = await call(settings);
    if (!r.gfs || !r.ops || !r.mcp) throw Error();
    hydrate(r); $('settings').hidden = false; box.hidden = true;
  } catch (e) { showLoadError(e); }
}
function showLoadError(e) {
  const box = $('status');
  const demo = document.documentElement.dataset.demo === '1';
  box.hidden = false; box.className = 'ws-error'; box.replaceChildren();
  const title = el('b', demo ? '示例里不读真实连接设置' : e.status === 403 ? '没有读取连接设置的权限' : '暂时无法读取设置');
  const text = el('span', demo ? 'GFS、MCP 的连接和令牌只在你自己的实例里看，示例不会碰真实配置。其他设置分区照常能看。'
    : e.status === 403 ? '连接与运营设置需要管理员权限。换管理员账号登录后再来，或先看其他设置分区。'
    : '可能是服务刚重启或网络抖了一下。重试一次，还不行就稍后再来。');
  const row = el('div'); row.className = 'row';
  if (!demo) {
    const retry = el('button','重试'); retry.type = 'button';
    retry.addEventListener('click', loadSettings); row.append(retry);
  }
  const go = el('a','看数据连接设置'); go.className = 'btn small'; go.href = '#/settings?section=data';
  row.append(go);
  box.append(title, text, row);
}
loadSettings();
}
