// 设置：#/settings（第一次打开时是 #/settings?welcome=1）。数据在 data/config.json，接口是 /api/settings（src/server.mjs 的 applySettings）。
// 一页几块：怎么称呼你、项目、代码文件夹；去接数据（#/connect，见 connect.js）；用哪家 AI（Codex / Claude Code / Gemini CLI / API key / 先不接），
// 能点“试一下”；侧栏显示哪些页（没接数据的写清要接什么，能接的带“去接数据”）；添加到桌面。密钥只进不出，页面上只显示最后 4 位。

const ST = { data: null, installEvt: null, testing: false, seq: 0 };
const ST_SECTIONS = {
  workspace: 'GFS 与自动化', data: '数据连接', general: '个人与项目',
  ai: 'AI', sidebar: '侧栏', system: '应用与桌面',
};
function stSelect(section) {
  view.querySelectorAll('[data-st-section]').forEach(node => { node.hidden = node.dataset.stSection !== section; });
  view.querySelectorAll('[data-st-nav]').forEach(a => {
    if (a.dataset.stNav === section) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  });
  const mount = $('[data-st-workspace]');
  if (section === 'workspace' && mount) mountNativeWorkspaceSettings(mount);
  if (section === 'system') stMountSystemUpdate($('[data-st-system-update]'));
  const save = $('[data-st-save-bar]');
  if (save) save.hidden = !['general', 'ai', 'sidebar', 'welcome'].includes(section);
  const status = $('#stSaved');
  if (status) status.textContent = '';
}


// Chrome、Edge 觉得能装时会给这个事件，留着给“添加到桌面”按钮用
addEventListener('beforeinstallprompt', (ev) => {
  ev.preventDefault();
  ST.installEvt = ev;
  const b = document.querySelector('[data-st-install]');
  if (b) b.hidden = false;
});
addEventListener('appinstalled', () => {
  ST.installEvt = null;
  toast('已经添加到桌面了');
  if (state.route?.name === 'settings') { const b = $('[data-st-install]'); if (b) b.hidden = true; }
});

const ST_AI = [
  ['codex', 'Codex', '用 ChatGPT 订阅，不要 API key。整理、对话、联网搜索都能用。要先装好 Codex 命令行并登录'],
  ['claude', 'Claude Code', '用 Claude 订阅，不要 API key。整理、对话、联网搜索都能用。要先装好 Claude Code 并登录'],
  ['gemini', 'Gemini CLI', '用 Google 账号登录就能用，有免费额度。整理、对话、联网搜索都能用，暂时看不了截图。要先装好 Gemini CLI 并登录'],
  ['openai', 'API key', 'OpenAI、DeepSeek、OpenRouter、硅基流动，或者本机的 Ollama，只要是兼容 OpenAI 的接口都行。不能联网搜索'],
  ['none', '先不接', '只记录、不自动整理。待办、经验、日历照样能用，以后接上 AI 会把没整理的补上'],
];
const ST_PRESETS = [
  ['OpenAI', 'https://api.openai.com/v1', 'gpt-5-mini'],
  ['DeepSeek', 'https://api.deepseek.com/v1', 'deepseek-chat'],
  ['OpenRouter', 'https://openrouter.ai/api/v1', 'openai/gpt-5-mini'],
  ['硅基流动', 'https://api.siliconflow.cn/v1', 'deepseek-ai/DeepSeek-V3'],
  ['本机 Ollama', 'http://localhost:11434/v1', 'qwen3'],
];
const ST_TABS = {
  overview: '总览', audit: '审查', traffic: '流量', data: '数据', works: '作品', users: '用户', orders: '订单', mail: '客服邮件', links: '外链', sop: 'SOP',
};
const ST_ALWAYS = { chat: '对话', day: '今天', projects: '项目', month: '日历', todos: '待办', lessons: '经验', styles: '样式', archive: '归档', review: '复盘' };

const stInstalled = () => matchMedia('(display-mode: standalone)').matches || matchMedia('(display-mode: window-controls-overlay)').matches || navigator.standalone === true;

function stInstallHint() {
  const ua = navigator.userAgent;
  if (stInstalled()) return '现在就是从桌面图标打开的。';
  if (/iPhone|iPad/.test(ua)) return 'Safari 里点分享按钮，选“添加到主屏幕”。';
  if (/Safari/.test(ua) && !/Chrome|Chromium|Edg/.test(ua)) return 'Safari 菜单栏“文件” → “添加到程序坞”。';
  if (/Edg\//.test(ua)) return 'Edge 地址栏右边的“应用可用”图标，或者菜单“应用” → “将此站点作为应用安装”。';
  if (/Chrome|Chromium/.test(ua)) return 'Chrome 地址栏右边的安装图标，或者菜单“投放、保存和分享” → “将网页作为应用安装”。';
  if (/Firefox/.test(ua)) return 'Firefox 还不支持装成应用，换 Chrome、Edge 或 Safari 打开 http://localhost:8766 再装。';
  return '用 Chrome、Edge 或 Safari 打开，找“安装应用”或“添加到主屏幕”。';
}

function stMountSystemUpdate(card) {
  if (!card || card.firstChild) return;
  const create = (tag, text = '', classes = '') => {
    const n = document.createElement(tag); n.textContent = text; n.className = classes; return n;
  };
  const title = create('h2','系统更新'); title.id = 'stSystemUpdateHeading';
  const versions = create('dl','','st-update-versions');
  const current = create('dd'), latest = create('dd');
  const lines = create('p','','st-sub st-update-summary');
  const status = create('p','正在检查版本…','st-sub'); status.setAttribute('role','status');
  const actions = create('div','','st-row');
  const refresh = create('button','检查更新','btn small');
  const upgrade = create('button','申请更新','btn small primary');
  refresh.type = upgrade.type = 'button'; upgrade.hidden = true;
  versions.append(create('dt','当前版本'),current,create('dt','最新版本'),latest);
  actions.append(refresh,upgrade); card.append(title,versions,lines,status,actions,
    create('p','这里显示服务器最近一次检查的结果。新版本发布后可能稍晚出现。','st-sub'));

  const endpoint = '/api/system-update';
  const text = (s, n = 1000) => typeof s === 'string' ? s.slice(0,n) : '';
  const targetKey = 'jr-update-target';
  let snapshot, target = null, pending = false, busy = false, changedOffer = false, pollUntil = 0, timer = 0;
  const remember = approval => {
    target = approval;
    try {
      if (approval) sessionStorage.setItem(targetKey,JSON.stringify(approval));
      else sessionStorage.removeItem(targetKey);
    } catch {}
  };
  try {
    const saved = text(sessionStorage.getItem(targetKey),300);
    if (saved.startsWith('{')) {
      const approval = JSON.parse(saved);
      if (text(approval?.version) && text(approval?.digest)) target = approval;
    } else if (saved) target = {version:saved}; // The previous app stored the version alone.
    if (target) { pending = true; pollUntil = Date.now() + 300_000; }
  } catch {}
  const inflight = new Set(['queued','pending','requested','accepted','running','updating','upgrading','restarting','verifying','in_progress','submitted','installing']);
  const failure = new Set(['error','failed','blocked','rolled_back','rollback','rejected','invalid','cancelled','canceled']);
  const verified = new Set(['verified','succeeded','success','done','completed','applied']);
  const states = { ready:'发现可用更新。', available:'发现可用更新。', update_available:'发现可用更新。',
    idle:'已检查版本。', checking:'正在检查更新。', current:'当前已是最新版本。', up_to_date:'当前已是最新版本。', latest:'当前已是最新版本。',
    disabled:'尚未启用网页更新。请由 VPS 管理员完成一次性主机配置。', not_configured:'尚未启用网页更新。请由 VPS 管理员完成一次性主机配置。',
    error:'暂时无法读取更新状态。', unavailable:'暂时无法读取更新状态。', failed:'更新未通过验证，请检查主机更新日志。',
    rolled_back:'更新未通过验证，主机已回滚。', rejected:'更新请求未被接受。', blocked:'更新不可用，请检查主机设置。',
  };
  function paint(d) {
    const change = d.latest;
    snapshot = d;
    current.textContent = text(d.current,120) || '未确认';
    latest.textContent = text(change?.version,120) || '未确认';
    lines.textContent = text(change?.summary); lines.hidden = !lines.textContent;
    const q = typeof d.requestState === 'string' ? d.requestState : d.requestState?.state;
    const phase = [q,d.state];
    const applying = phase.some(x => inflight.has(x));
    const rejected = !applying && d.state === 'rejected';
    const replaced = !applying && d.canUpgrade === true && target &&
      (target.version !== change?.version || (target.digest && target.digest !== change?.digest));
    changedOffer = rejected || Boolean(replaced);
    if (applying) {
      pending = true;
      if (!pollUntil) pollUntil = Date.now() + 300_000;
    }
    let message = '';
    if (d.enabled !== true) {
      pending = false; remember(null); message = states.disabled;
    } else if (rejected) {
      pending = false; remember(null);
      message = d.canUpgrade === true ? '请核对最新发布信息，再重新确认更新。' : '原更新请求未执行，无需等待。';
    } else if (phase.some(x => failure.has(x))) {
      pending = false; remember(null); message = states[phase.find(x => failure.has(x))] || '更新未完成，请检查主机更新日志。';
    } else if (!applying && target && d.current === target.version && phase.some(x => verified.has(x))) {
      const exact = target.digest && change?.version === target.version && change?.digest === target.digest;
      pending = false; remember(null);
      message = exact ? '已验证更新完成。' : '已安装此版本，但无法确认与原请求的镜像摘要一致。';
    } else if (replaced) {
      pending = false; remember(null); message = '可更新的发布已变化，请重新确认。';
    } else if (pending) message = '更新请求待处理或正在核验；服务可能短暂断开。';
    if (!pending) pollUntil = 0;
    status.textContent = [message || states[d.state] || '请核对版本和更新状态。', text(d.message,320)].filter(Boolean).filter((v,i,a) => a.indexOf(v) === i).join(' ');
    upgrade.textContent = changedOffer ? '重新确认更新' : '申请更新';
    upgrade.hidden = !(d.enabled === true && d.canUpgrade === true && text(change?.version) && text(change?.digest));
    upgrade.disabled = busy || pending;
  }
  function plan() {
    clearTimeout(timer);
    if (!pending || !card.isConnected) return;
    if (Date.now() >= pollUntil) {
      status.textContent = '暂未确认更新结果。请稍后检查版本，或请管理员查看主机日志。';
      return;
    }
    timer = setTimeout(load, 5000);
  }
  async function load() {
    if (!card.isConnected || busy) return;
    clearTimeout(timer);
    busy = true; refresh.disabled = true; upgrade.disabled = true;
    try {
      const d = await api(endpoint);
      if (typeof d.enabled !== 'boolean') throw Error();
      paint(d);
    } catch {
      upgrade.hidden = true;
      status.textContent = pending ? '暂时连不上服务，正在等待重启后重新核验。' : '暂时无法读取更新状态，请重试。';
    } finally { busy = false; refresh.disabled = false; upgrade.disabled = pending; plan(); }
  }
  refresh.addEventListener('click', load);
  upgrade.addEventListener('click', async () => {
    if (busy || pending || snapshot?.enabled !== true || snapshot.canUpgrade !== true) return;
    const { version, digest } = snapshot.latest || {};
    if (typeof version !== 'string' || !version || typeof digest !== 'string' || !digest) return;
    const confirm = changedOffer ? '发布信息有变化，确认申请升级到 ' : '确认以管理员身份申请升级到 ';
    if (!window.confirm(confirm + text(version,120) + '？更新会重启服务，请先保存正在编辑的内容。')) return;
    busy = true; pending = true; remember({version,digest});
    pollUntil = Date.now() + 300_000;
    refresh.disabled = true; upgrade.disabled = true;
    status.textContent = '正在提交更新请求…';
    try {
      const response = await api(endpoint, {method:'POST',body:{version,digest}});
      if (response?.state !== 'queued') throw Error();
      status.textContent = '已提交更新请求，等待主机处理并核验。';
    } catch (error) {
      if (error.status >= 400 && error.status < 500) {
        pending = false; remember(null); pollUntil = 0;
        status.textContent = '未能提交更新请求。请重新检查版本后再试。';
        snapshot = null; upgrade.hidden = true;
      } else status.textContent = '未确认请求是否送达；将重新检查状态，避免重复提交。';
    } finally { busy = false; refresh.disabled = false; plan(); }
  });
  load();
}

function stAiCard(d) {
  const ai = d.ai;
  const cur = ai.chosen === 'auto' ? ai.provider : ai.chosen;
  const bins = ai.bins || {};
  const found = { codex: bins.codex, claude: bins.claude, gemini: bins.gemini };
  const opts = ST_AI.map(([k, name, desc]) => {
    const tag = k in found ? (found[k] ? '<span class="st-ok">本机有</span>' : '<span class="st-no">没装</span>') : '';
    return `<label class="st-ai${cur === k ? ' on' : ''}"><input type="radio" name="stAi" value="${k}"${cur === k ? ' checked' : ''}>
      <span><b>${esc(name)}</b>${tag}<small>${esc(desc)}</small></span></label>`;
  }).join('');
  const o = ai.openai;
  const presets = ST_PRESETS.map(([n, url, model]) => `<button type="button" class="btn small" data-st-preset="${esc(url)}" data-st-model="${esc(model)}">${esc(n)}</button>`).join('');
  const keyPh = o.hasKey ? `已存，结尾是 …${o.keyTail}（不改就留空）` : 'sk-…';
  return `<section class="st-card">
    <h2>AI</h2>
    <p class="st-sub">自动整理记录、对话、复盘、起草回信都用它。无限♾️Agent 先在本机把密钥、密码遮掉再发出去。现在用的是 <b>${esc(d.providers[ai.provider] || ai.provider)}</b>${ai.chosen === 'auto' ? '（自动挑的）' : ''}。</p>
    <div class="st-ais">${opts}</div>
    <div class="st-openai"${cur === 'openai' ? '' : ' hidden'}>
      <div class="st-presets">${presets}</div>
      <label class="st-f">接口地址<input id="stBase" value="${esc(o.baseUrl)}" placeholder="https://api.openai.com/v1" autocomplete="off" spellcheck="false"></label>
      <label class="st-f">API key<input id="stKey" type="password" placeholder="${esc(keyPh)}" autocomplete="off" spellcheck="false"></label>
      <label class="st-f">模型<input id="stModel" value="${esc(o.model)}" placeholder="deepseek-chat；好几个用逗号隔开，第一个是默认" autocomplete="off" spellcheck="false"></label>
      <label class="st-check"><input type="checkbox" id="stVision"${o.vision ? ' checked' : ''}> 这个模型能看图（截图会直接发给它）</label>
      ${o.hasKey ? '<button type="button" class="btn small danger" data-st-clearkey>删掉存着的 key</button>' : ''}
    </div>
    <div class="st-row"><button type="button" class="btn small" data-st-test${ai.provider === 'none' ? ' disabled' : ''}>试一下</button><span class="st-test" id="stTest"></span></div>
  </section>`;
}

function stModulesCard(d) {
  const m = d.modules;
  const rows = Object.entries(ST_TABS).map(([tab, name]) => {
    const t = m.tabs[tab] || { on: false, needs: [] };
    const needs = t.needs.map((k) => m.sources[k]).filter(Boolean);
    const how = t.on ? '' : needs.map((s) => `<li><b>${esc(s.name)}</b>：${esc(s.how)}${s.link ? ` <a class="st-go" href="${esc(s.link)}">去接</a>` : ''}</li>`).join('');
    const go = t.on ? null : needs.find((s) => s.link)?.link;
    return `<div class="st-mod${t.on ? ' on' : ''}"><span class="st-mod-n">${esc(name)}</span>
      <span class="${t.on ? 'st-ok' : 'st-no'}">${t.on ? '接上了' : '没接'}</span>
      ${go ? `<a class="st-go" href="${esc(go)}">去接数据</a>` : ''}
      ${how ? `<details><summary>要接什么</summary><ul>${how}</ul></details>` : ''}</div>`;
  }).join('');
  const hidden = new Set(d.hiddenTabs || []);
  const always = Object.entries(ST_ALWAYS).map(([tab, name]) => `<label class="st-check"><input type="checkbox" data-st-hide="${tab}"${hidden.has(tab) ? '' : ' checked'}> ${esc(name)}</label>`).join('');
  return `<section class="st-card">
    <h2>侧栏显示哪些页</h2>
    <p class="st-sub">无限♾️Agent 自己的页一直都能用，不想看的可以收起来：</p>
    <div class="st-always">${always}</div>
    <p class="st-sub">${m.keepVisible ? '站点数据菜单始终可见，未连接的模块会提示如何接入：' : '下面这些是看网站数据的页，接上对应的数据才会出现在侧栏：'}</p>
    <div class="st-mods">${rows}</div>
    <label class="st-check"${m.keepVisible ? ' hidden' : ''}><input type="checkbox" id="stShowAll"${d.showAll ? ' checked' : ''}> 没接数据的页也显示在侧栏</label>
  </section>`;
}

async function renderSettings(q, { reload = false } = {}) {
  const welcome = q?.get('welcome') === '1';
  const selected = q?.get('section') || 'workspace';
  const section = welcome ? 'welcome' : Object.hasOwn(ST_SECTIONS, selected) ? selected : 'workspace';
  setTab('settings');
  state.route = { name: 'settings', section };
  if (!reload && $('.st')?.dataset.welcome === String(welcome)) return stSelect(section);
  const seq = ++ST.seq;
  const [d, auto] = await Promise.all([api('/api/settings'), api('/api/settings/autostart').catch(() => null)]);
  if (seq !== ST.seq || parseRoute().name !== 'settings') return;
  d.autostart = auto;
  ST.data = d;
  const installBtn = `<button type="button" class="btn small primary" data-st-install${ST.installEvt ? '' : ' hidden'}>添加到桌面</button>`;
  const block = (id, content) => welcome ? content : `<div data-st-section="${id}"${section === id ? '' : ' hidden'}>${content}</div>`;
  view.innerHTML = `<div class="st st-layout" data-welcome="${welcome}">
    <div class="page-head"><div class="ph-title"><h1>${welcome ? '欢迎使用 无限♾️Agent' : '设置'}</h1></div></div>
    ${welcome ? '' : `<nav class="module-nav" aria-label="设置模块">${Object.entries(ST_SECTIONS).map(([id, name]) =>
      `<a href="#/settings?section=${id}" data-st-nav="${id}">${name}</a>`).join('')}</nav>`}
    ${welcome ? '' : block('workspace', '<div data-st-workspace></div>')}
    ${block('data', stConnectCard(d))}
    ${block('general', `<section class="st-card">
      <h2>个人与项目</h2>
      <label class="st-f">怎么称呼你<input id="stName" value="${esc(d.name)}" placeholder="首页问候用，比如：jr" maxlength="40" autocomplete="off"></label>
      <label class="st-f">在做的项目<textarea id="stProjects" rows="3" placeholder="一行一个，或者用逗号隔开">${esc((d.projects || []).join('\n'))}</textarea></label>
      <details><summary>本地代码目录（可选，与 GFS 无关）</summary>
      <label class="st-f">放代码的文件夹<input id="stRoot" value="${esc(d.codeRoot)}" placeholder="~/code" autocomplete="off" spellcheck="false"></label>
      <p class="st-hint">只用于读取本地 Git 仓库。使用 GFS 不需要填写。</p></details>
    </section>`)}
    ${block('ai', stAiCard(d))}
    ${block('sidebar', stModulesCard(d))}
    ${block('system', `<section class="st-card">
      <h2>添加到桌面</h2>
      <p class="st-sub">${esc(stInstallHint())}</p>
      <div class="st-row">${installBtn}</div>
      ${d.autostart && !d.modules.keepVisible ? `<label class="st-check"><input type="checkbox" id="stAuto"${d.autostart.on ? ' checked' : ''}> 开机自动在后台开 无限♾️Agent</label>` : ''}
    </section>${welcome ? '' : '<section class="st-card st-system-update" data-st-system-update aria-labelledby="stSystemUpdateHeading"></section>'}${stDemoCard()}`)}
    <div class="st-save" data-st-save-bar><button type="button" class="btn primary" data-st-save>${welcome ? '保存，开始用' : '保存此模块'}</button><span class="st-test" id="stSaved" role="status"></span></div>
  </div>`;
  stSelect(section);
}

/** 去接数据：站点、访客、搜索数据在“接数据”页一步一步接 */
function stConnectCard(d) {
  const src = d.modules?.sources || {};
  const keys = ['registry', 'plausible', 'gsc', 'bing'];
  const on = keys.filter((k) => src[k]?.on).length;
  return `<section class="st-card st-connect">
      <div><h2>接数据</h2></div>
      <p class="st-sub">${on ? `站点、访客、搜索数据接上了 ${on} 样（共 ${keys.length} 样）。` : '还没接网站的数据。'}照着步骤填几个密钥，总览、流量、搜索这几页就有数了，每一项都能当场“试一下”。</p>
      <a class="btn small${on < keys.length ? ' primary' : ''}" href="#/connect">去接数据</a>
    </section>`;
}

/** 先看看示例：开一份编好的（src/demo.mjs），在示例里就不显示 */
function stDemoCard() {
  if (state.overview?.setup?.demo) return '';
  return `<section class="st-card st-demo">
      <h2>先看看示例</h2>
      <p class="st-sub">不知道用起来是什么样？打开一份编好的示例：五个假的网站（三个在卖货），两周的记录，各种状态的任务卡，还有经验、站点审查和外链。随便点、随便改，和你自己的数据分开放，关掉就没了。</p>
      <div class="st-row"><button type="button" class="btn small${state.overview?.entries_total ? '' : ' primary'}" data-demo-start>打开示例</button><span class="st-hint">也可以在终端里打 <code>jot demo</code></span></div>
    </section>`;
}

function stCollect(section) {
  const d = ST.data;
  const pick = document.querySelector('input[name="stAi"]:checked')?.value;
  const body = {
    name: $('#stName').value,
    projects: $('#stProjects').value.split(/[\n,，、]+/).map((s) => s.trim()).filter(Boolean),
    codeRoot: $('#stRoot').value,
    showAll: $('#stShowAll').checked,
    hiddenTabs: [...new Set([...(d.hiddenTabs || []).filter(x => !Object.hasOwn(ST_ALWAYS, x)), ...[...document.querySelectorAll('[data-st-hide]')].filter((x) => !x.checked).map((x) => x.dataset.stHide)])],
    setupDone: true,
    ai: {},
  };
  if (pick && pick !== (d.ai.chosen === 'auto' ? d.ai.provider : d.ai.chosen)) body.ai.provider = pick;
  if (pick === 'openai') {
    body.ai.openai = { baseUrl: $('#stBase').value, model: $('#stModel').value, vision: $('#stVision').checked };
    const key = $('#stKey').value.trim();
    if (key) body.ai.openai.apiKey = key;
  }
  const fields = {general: ['name', 'projects', 'codeRoot'], ai: ['ai'], sidebar: ['showAll', 'hiddenTabs']};
  return section === 'welcome' ? body : Object.fromEntries((fields[section] || []).map(k => [k, body[k]]));
}

async function stSave({ quiet = false } = {}) {
  const section = quiet ? 'ai' : state.route?.section;
  const body = stCollect(section);
  const welcome = parseRoute().q.get('welcome') === '1';
  const d = await api('/api/settings', { method: 'PATCH', body });
  ST.data = d;
  await refreshSide().catch(() => {});
  if (quiet) return d;
  if (welcome) {
    // 有网站的人下一步多半是接数据：给个顺手的按钮，不想接就当没看见
    toast('设置好了，记下第一条吧', { label: '接网站数据', fn: () => { location.hash = '#/connect'; } });
    location.hash = '#/';
    return d;
  }
  toast('保存好了');
  if (section === 'ai' && $('#stKey')) $('#stKey').value = '';
  const status = $('#stSaved');
  if (status && state.route?.section === section) status.textContent = '已保存';
  return d;
}

document.addEventListener('change', async (ev) => {
  if (!ev.target.closest?.('.st')) return;
  if (ev.target.id === 'stAuto') {
    const on = ev.target.checked;
    ev.target.disabled = true;
    try {
      const r = await api('/api/settings/autostart', { method: 'POST', body: { on } });
      toast(r.on ? '开机会自动开 无限♾️Agent 了' : '关掉了开机自动');
      ev.target.checked = r.on;
    } catch (err) {
      toast(err.message);
      ev.target.checked = !on;
    } finally {
      ev.target.disabled = false;
    }
    return;
  }
  if (ev.target.name === 'stAi') {
    document.querySelectorAll('.st-ai').forEach((l) => l.classList.toggle('on', l.contains(ev.target)));
    const box = $('.st-openai');
    if (box) box.hidden = ev.target.value !== 'openai';
  }
});

document.addEventListener('click', async (ev) => {
  const t = ev.target.closest?.('.st [data-st-preset], .st [data-st-save], .st [data-st-test], .st [data-st-install], .st [data-st-clearkey]');
  if (!t) return;
  if (t.dataset.stPreset) {
    $('#stBase').value = t.dataset.stPreset;
    if (!$('#stModel').value.trim()) $('#stModel').value = t.dataset.stModel;
    return;
  }
  if ('stSave' in t.dataset) {
    t.disabled = true;
    try {
      await stSave();
    } catch (err) {
      const status = $('#stSaved'); if (status) status.textContent = err.message;
    } finally {
      t.disabled = false;
    }
    return;
  }
  if ('stTest' in t.dataset) {
    if (ST.testing) return;
    ST.testing = true;
    const out = $('#stTest');
    t.disabled = true;
    out.textContent = '先保存，再问一句试试…';
    try {
      await stSave({ quiet: true });
      const r = await api('/api/settings/test-ai', { method: 'POST', body: {} });
      out.innerHTML = `<span class="st-ok">通了</span> ${esc(ST.data.providers[r.provider] || r.provider)}${r.model ? ` · ${esc(r.model)}` : ''}，${(r.ms / 1000).toFixed(1)} 秒，回了“${esc(r.reply)}”`;
    } catch (err) {
      out.innerHTML = `<span class="st-no">没通</span> ${esc(err.message)}`;
    } finally {
      ST.testing = false;
      t.disabled = false;
    }
    return;
  }
  if ('stInstall' in t.dataset) {
    if (!ST.installEvt) return toast(stInstallHint());
    ST.installEvt.prompt();
    await ST.installEvt.userChoice.catch(() => null);
    ST.installEvt = null;
    t.hidden = true;
    return;
  }
  if ('stClearkey' in t.dataset) {
    await api('/api/settings', { method: 'PATCH', body: { ai: { openai: { clearKey: true } } } });
    toast('删掉了');
    if (parseRoute().name === 'settings') await renderSettings(parseRoute().q, { reload: true });
  }
});
