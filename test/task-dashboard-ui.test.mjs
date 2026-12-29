import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { taskDashboard } from '../src/task-dashboard.mjs';

const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const esc = s => String(s).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
const ui = () => runInNewContext(`${app.slice(app.indexOf('const TD_ASSIGNEES ='), app.indexOf('let tdCustomAssignees'))}
  ${app.slice(app.indexOf('const TD_METRICS ='), app.indexOf('const RECENT_FOLD ='))}
  ;({ taskDashboardHtml, taskMetricFilter, taskMetricHtml, todoTotal, splitWaiting, nextTaskRefresh })`, { esc, URLSearchParams, tdDisplayTitle: x => x.text });
const base = () => ({ overdue: [], today: [], upcoming: [], undated: [], proposed: [] });

test('便笺选择器保留等待中的任务，标复查时间而非原截止日', () => {
  const code = readFileSync(new URL('../public/stickies.js',import.meta.url),'utf8');
  const list = {scrollTop:0}, count = {};
  const todos = {...base(),waiting:[{id:'T-0099',text:'复核',due:'2026-10-01',dispatch:{next_check_bj:'2027-01-01 19:35'}}]};
  runInNewContext(code.slice(code.indexOf('function stkPaintPick()'),code.indexOf('async function stkPin('))+';stkPaintPick()', {
    $: selector=>selector==='#stkList'?list:count, esc, state:{overview:{todos}},stk:{q:'',notes:[],max:10},dueLabel:()=>{throw Error('不得标过期');},
  });
  assert.match(list.innerHTML,/T-0099/);assert.match(list.innerHTML,/2027-01-01 19:35/);
});

test('独立观察队列仅展示等待卡，不显示已过期或完成操作，保留全部未完成数量和复查时间', () => {
  const stub = () => '';
  const view = {};
  const todos = { ...base(), waiting: [{ id:'T-0001', text:'等周报', due:'2026-12-01', state:'open', category:{key:'data'}, dispatch:{state:'waiting_data', next_check_bj:'2026-12-30 10:00', assignee:'landun'} }] };
  todos.overdue.push({ id:'T-0002', text:'要执行', due:'2026-12-01', state:'open', category:{key:'ready'}, dispatch:{state:'ready', assignee:'huangdou'} });
  const paint = runInNewContext(`${app.slice(app.indexOf('const TD_METRICS ='), app.indexOf('const RECENT_FOLD ='))}
    ${app.slice(app.indexOf('const TD_PAGE ='), app.indexOf('// ---------- 经验 ----------'))}; paintTodoPage`, {
    state:{td:{sec:'all',queue:'waiting',more:{}}}, view, esc, tdNormalizeStateLabel:(s,f)=>s||f, tdDisplayTitle:x=>x.text, tdAssigneeLabel:stub, tdProposerLabel:stub,
    dueLabel:()=>'已过期', kbTiles:stub, kbN:String, kbLastWeeks:()=>['2026-12-28'], kbWeekOf:stub, kbTrim:x=>x, kbMd:stub,
    kbPanel:stub, kbLegend:stub, kbBars:stub, kbRank:stub, kbSec:stub, workspacePanelNav:stub, URLSearchParams,
  });
  paint({ todos });
  assert.match(view.innerHTML, /等周报/);
  assert.match(view.innerHTML, /2026-12-30 10:00/);
  assert.match(view.innerHTML, /全部 2/);
  assert.doesNotMatch(view.innerHTML, /要执行|已过期|data-task="T-0001"/);
});

test('复查、租约、北京日切取最早刷新点；非法时间不触发刷新循环', () => {
  const { nextTaskRefresh } = ui();
  const todos = { ...base(), waiting: [{dispatch:{next_check_at:'bad'}},{dispatch:{next_check_at:'2026-12-29T08:00:00+08:00'}}] };
  const o = { todos, taskDashboard: { date:'2026-12-29' } };
  assert.equal(nextTaskRefresh(o), Date.parse('2026-12-29T00:00:00Z'));
  todos.undated.push({dispatch:{claim_until:'2026-12-29T07:30:00+08:00'}});
  assert.equal(nextTaskRefresh(o), Date.parse('2026-12-28T23:30:00Z'));
  assert.equal(nextTaskRefresh({ ...o, todos:base() }), Date.parse('2026-12-29T16:00:00Z'));
});

test('旧版日期分组里的等待任务去重进入独立队列，原生总数不丢；未授权无团队入口', () => {
  const { taskDashboardHtml, todoTotal, splitWaiting } = ui();
  const todos = base();
  todos.overdue.push({ id: 'T-0001', dispatch: { state: 'observing' } }, { id: 'T-0002', dispatch: { state: 'ready', wait_kind: 'observe' } });
  todos.proposed.push({ id: 'T-0003' });
  splitWaiting(todos);
  splitWaiting(todos);
  assert.equal(todoTotal({ todos }), 3);
  assert.equal(todos.waiting[0].id, 'T-0001');
  assert.equal(todos.overdue[0].id, 'T-0002');
  assert.equal(taskDashboardHtml({ todos }), '');
});

test('首页指标准确定位含已完成的卡片、接力和发布复查；不接受任意 URL 字段，不注入昵称或标题', () => {
  const { taskDashboardHtml, taskMetricFilter, taskMetricHtml } = ui();
  const now = new Date('2026-12-28T16:01:00Z');
  const tasks = [{ id: 'T-0001', status: 'done', done_at: now.toISOString(), done_by: 'huangdou' }];
  const rows = [{ id: 'T-0002', text: '<b>不能注入</b>', dispatch: { state: 'ready', owner_assignee: 'agent_123456789abc', backup_candidate: true, publish_review_warning: 'private-warning' } }];
  const o = { todos: { ...base(), undated: rows, waiting: [] }, taskAgents: [{ key: 'agent_123456789abc', label: '<script>姓名</script>' }], taskDashboard: taskDashboard(tasks, rows, { now }) };
  const html = taskDashboardHtml(o);
  assert.match(html, /今日新增/);
  assert.match(html, /今日完成/);
  assert.match(html, /待复查/);
  assert.match(html, /接力候选/);
  assert.doesNotMatch(html, /private-warning|<script>/);
  for (const [query, expected] of [['metric=completed&member=huangdou', 'T-0001'], ['metric=backups', 'T-0002'], ['metric=publishChecks', 'T-0002'], ['metric=backlog&member=agent_123456789abc', 'T-0002']]) {
    assert.ok(html.includes(query.replaceAll('&', '&amp;')));
    const filter = taskMetricFilter(o, new URLSearchParams(query));
    const list = taskMetricHtml(o, filter);
    assert.ok(list.includes(`#/todos?task=${expected}`));
    assert.doesNotMatch(list, /<script>|<b>不能注入/);
  }
  assert.equal(taskMetricFilter(o, new URLSearchParams('metric=__proto__')), null);
  assert.equal(taskMetricFilter(o, new URLSearchParams('metric=backlog&member=bogus')), null);
  assert.equal(taskMetricFilter({}, new URLSearchParams('metric=publishChecks')), null);
});
