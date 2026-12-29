import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const read = file => readFileSync(new URL(`../public/${file}`, import.meta.url), 'utf8');
const app = read('app.js');
const site = { engineId: 'b', siteId: 'shared', domain: 'example.test', label: 'Example', hasIndex: false };
const sites = [{ ...site, engineId: 'a' }, site];
const row = { ...site, site: site.domain, source: 'dir.example.org', status: 'submitted', actor: null, note: '<svg onload="bad()">', updatedAt: '2026-12-26T23:45:00Z' };
const ready = (items = [], total = items.length) => ({ status: 'ready', sites, items, total, counts: {} });
const event = { preventDefault() {} };

// 只替代页面节点和网络；路由、事件处理、模板和请求参数均来自生产脚本。
function setup(queue, auth = { enabled: true, authed: true }) {
  const calls = [], nodes = new Map();
  function $(selector) {
    if (!nodes.has(selector)) nodes.set(selector, {
      innerHTML: '', value: '', textContent: '', hidden: false,
      querySelector: $, querySelectorAll: () => [], setAttribute() {}, removeAttribute() {}, remove() {},
      classList: { toggle() {} }, addEventListener(k, fn) { this[`on${k}`] = fn; },
    });
    return nodes.get(selector);
  }
  const view = $('#view');
  const context = vm.createContext({
    view, $, URL, URLSearchParams, KB_GRAY: 'gray', state: {}, setTab() {}, window: { confirm: () => true },
    document: { documentElement: { dataset: {} }, querySelector: $, querySelectorAll: () => [] }, DISPLAY_TZ: 'America/Chicago',
    api: async (path, options) => {
      if (path === '/api/auth/me') return auth;
      calls.push({ url: new URL(path, 'https://app.test'), options });
      const result = queue.shift();
      if (result instanceof Error) throw result;
      return result;
    },
  });
  vm.runInContext(app.slice(app.indexOf('const esc ='), app.indexOf('/** 先转义')) + read('backlinks.js') + '\n' + read('backlink-registry.js'), context);
  const start = () => context.renderLinks('registry');
  const exact = (source = 'https://www.dir.example.org/path?secret=private') => {
    $('[data-br-target]').value = '1';
    $('[data-br-source]').value = source;
    return $('[data-br-check]').onsubmit(event);
  };
  return { $, calls, context, start, view, exact };
}

test('联合查重：注册入口；未认证和拒绝时不展示台账或写入表单', async () => {
  assert.match(read('index.html'), /src="backlink-registry\.js"/);
  const denied = setup([], { enabled: false, authed: false });
  await denied.start();
  assert.equal(denied.calls.length, 0);
  assert.match(denied.view.innerHTML, /站长/);
  for (const [reply, message] of [[{ status: 'not_configured' }, /未配置/], [Object.assign(new Error('hidden'), { status: 403 }), /站长/], [new Error('private'), /失败/], [ready(), /联合查重/]]) {
    const ui = setup([reply]);
    await ui.start();
    assert.match(ui.view.innerHTML, message);
    assert.doesNotMatch(ui.view.innerHTML, /private|hidden-error/);
    if (reply.status !== 'ready') assert.doesNotMatch(ui.view.innerHTML, /data-br-check/);
  }
});

test('联合查重：分页保留组合站点、模糊查询和状态，列表内容转义，未知状态禁止重投', async () => {
  const ui = setup([ready([row, { ...row, status: '__proto__' }]), ready([row], 51), ready([row], 51)]);
  await ui.start();
  const list = ui.$('[data-br-list]');
  assert.match(list.innerHTML, /已提交/);
  assert.match(list.innerHTML, /未知/);
  assert.match(list.innerHTML, /&lt;svg/);
  assert.doesNotMatch(list.innerHTML, /<svg/);
  ui.$('[data-br-site]').value = '1';
  ui.$('[data-br-query]').value = 'a&b';
  ui.$('[data-br-status]').value = 'submitted';
  await ui.$('[data-br-filter]').onsubmit(event);
  await ui.$('[data-br-next]').onclick();
  assert.deepEqual(Object.fromEntries(ui.calls.at(-1).url.searchParams), { engineId: 'b', siteId: 'shared', q: 'a&b', status: 'submitted', offset: '50', limit: '50' });
});

test('联合查重：精查忽略列表条件及 URL 私密参数，命中、无效和陈旧结果不提供加锁', async () => {
  const slow = Promise.withResolvers();
  const ui = setup([ready(), slow.promise, ready([row])]);
  await ui.start();
  ui.$('[data-br-status]').value = 'blocked';
  const first = ui.exact('old.example.org');
  await ui.exact();
  slow.resolve(ready());
  await first;
  const params = ui.calls.at(-1).url.searchParams;
  assert.equal(params.get('source'), 'dir.example.org');
  assert.equal(params.get('engineId'), 'b');
  assert.equal(params.get('siteId'), 'shared');
  assert.equal(params.has('status'), false);
  const answer = ui.$('[data-br-result]');
  assert.match(answer.innerHTML, /勿重投/);
  assert.doesNotMatch(answer.innerHTML, /data-br-hold|<svg/);
  await ui.exact('javascript:alert(1)');
  assert.equal(ui.calls.length, 3);
  assert.doesNotMatch(answer.innerHTML, /data-br-hold/);
});

test('联合查重：仅空匹配可加锁；确定后单次 POST，不替执行人上报，冲突不报成功', async () => {
  for (const duplicate of [true, false]) {
    const ui = setup([ready(), ready(), { status: 'ready', acquired: false, duplicate, item: { ...row, status: 'blocked' } }, ready([row])]);
    await ui.start();
    await ui.exact();
    const answer = ui.$('[data-br-result]');
    assert.match(answer.innerHTML, /data-br-hold/);
    assert.match(answer.innerHTML, /历史导入，不可直接新投/);
    ui.$('[data-br-note]').value = ' 人工暂停 ';
    const submit = ui.$('[data-br-hold]').onsubmit;
    await Promise.all([submit(event), submit(event)]);
    const writes = ui.calls.filter(c => c.options?.method === 'POST');
    assert.equal(writes.length, 1);
    assert.equal(writes[0].url.pathname, '/api/backlinks/registry/hold');
    assert.deepEqual(JSON.parse(JSON.stringify(writes[0].options.body)), {engineId:'b', siteId:'shared', source:'dir.example.org', note:'人工暂停'});
    assert.match(answer.innerHTML, duplicate ? /已有记录/ : /已加禁投锁/);
    assert.doesNotMatch(answer.innerHTML, /data-br-hold/);
  }
});

test('联合查重：服务报已有锁、异常回执、网络中断时禁止误报成功或重发', async () => {
  for (const [receipt, expected] of [
    [{ status: 'error', reason: 'backlink_already_locked' }, /已有记录/],
    [{ status: 'ready', acquired: false, duplicate: false, item: row }, /未能确认/],
    [new Error('断开连接'), /未能确认/],
  ]) {
    const ui = setup([ready(), ready(), receipt]);
    await ui.start();
    await ui.exact();
    ui.$('[data-br-note]').value = '人工暂停';
    await ui.$('[data-br-hold]').onsubmit(event);
    const answer = ui.$('[data-br-result]').innerHTML;
    assert.match(answer, expected);
    assert.doesNotMatch(answer, /已加禁投锁|data-br-hold/);
    assert.equal(ui.calls.filter(c => c.options?.method === 'POST').length, 1);
  }
});

test('联合查重：确认前撤销、输入敏感备注或无效网址不写入', async () => {
  const ui = setup([ready(), ready()]);
  await ui.start();
  await ui.exact('https://dir.example.org:8443/form');
  assert.equal(ui.calls.length, 1);
  await ui.exact();
  for (const bad of ['   ', 'https://private.example.org/', 'person@example.org', 'password=do-not-send']) {
    ui.$('[data-br-note]').value = bad;
    await ui.$('[data-br-hold]').onsubmit(event);
  }
  ui.context.window.confirm = () => false;
  ui.$('[data-br-note]').value = '人工暂停';
  await ui.$('[data-br-hold]').onsubmit(event);
  assert.equal(ui.calls.length, 2);
});

test('联合查重：更改目标、离开路由时丢弃迟到结果；旧外链事件不覆盖查重页', async () => {
  const slow = Promise.withResolvers();
  const ui = setup([ready(), slow.promise]);
  await ui.start();
  await ui.context.blOnEvent();
  assert.equal(ui.calls.length, 1);
  const pending = ui.exact();
  ui.$('[data-br-source]').oninput();
  slow.resolve(ready());
  await pending;
  assert.doesNotMatch(ui.$('[data-br-result]').innerHTML, /data-br-hold/);
  const next = Promise.withResolvers();
  const other = setup([next.promise]);
  const load = other.start();
  await new Promise(setImmediate);
  other.context.state.route = { name: 'home' };
  other.view.innerHTML = '首页';
  next.resolve(ready());
  await load;
  assert.equal(other.view.innerHTML, '首页');
});

test('联合查重：390px 直接打开或由菜单切入均收起更多；桌面侧栏仍自动展开', () => {
  const menu = { open: false };
  const link = { hidden: false, closest: () => menu, scrollIntoView() {} };
  const media = { matches: true, addEventListener(type, fn) { this[type] = fn; } };
  const context = vm.createContext({
    document: { documentElement: { dataset: {} }, querySelector: s => s.endsWith('.inf-nav-more') ? menu : link, querySelectorAll: () => [], addEventListener() {} },
    state: { route: { name: 'links', arg: 'registry' } }, TAB_TITLES: { links: '外链' },
    matchMedia: query => { assert.equal(query, '(max-width: 720px)'); return media; },
    requestAnimationFrame() {}, paintSideFade() {},
  });
  const start = app.indexOf('const bottomNav =');
  vm.runInContext(app.slice(start, app.indexOf('// 侧栏底部渐隐')), context);
  context.setTab('links');
  assert.equal(menu.open, false);
  menu.open = true;
  context.setTab('links');
  assert.equal(menu.open, false);
  media.matches = false;
  context.setTab('links');
  assert.equal(menu.open, true);
  media.matches = true;
  media.change();
  assert.equal(menu.open, false);
  const select = read('backlinks.css').match(/\.br-fields \.bl-f select\s*\{([^}]+)\}/)?.[1];
  assert.match(select, /padding-right:\s*12px/);
  assert.match(select, /appearance:\s*auto/);
  assert.match(select, /background-image:\s*none/);
  assert.doesNotMatch(read('backlinks.css'), /\.br-fields .*select\).*::after/);
});

test('联合查重：坏底表不把全站伪装成 0 条；独立加载站点列表、好站可查，坏站不放行', async () => {
  const bad = { status: 'error', reason: 'invalid_backlink_history' };
  const catalog = { status: 'ready', sites: sites.map(({ hasIndex, ...s }) => s) };
  const single = { ...ready(), sites: [{...site, hasIndex: true}] };
  const ui = setup([bad, catalog, single, bad, bad, ready([row])]);
  await ui.start();
  assert.equal(ui.calls.at(-1).url.search, '?scope=sites');
  const list = ui.$('[data-br-list]'), answer = ui.$('[data-br-result]');
  assert.match(list.innerHTML, /全站.*无法|无法.*全站/);
  assert.match(list.innerHTML, /总数未知/);
  assert.doesNotMatch(list.innerHTML, /共 0 条|没有记录/);
  await ui.exact();
  assert.match(answer.innerHTML, /已含导入的历史底表/);
  assert.doesNotMatch(answer.innerHTML, /缺少已确认/);
  await ui.exact();
  assert.match(answer.innerHTML, /历史.*停投/);
  assert.doesNotMatch(answer.innerHTML, /未命中|data-br-hold/);
  await ui.$('[data-br-filter]').onsubmit(event);
  assert.match(list.innerHTML, /全站.*无法|无法.*全站/);
  ui.$('[data-br-site]').value = '1';
  await ui.$('[data-br-filter]').onsubmit(event);
  assert.match(list.innerHTML, /dir.example.org/);
  assert.equal(ui.calls.at(-1).url.searchParams.get('engineId'), 'b');
});
