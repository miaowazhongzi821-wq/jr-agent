import test from 'node:test';
import assert from 'node:assert/strict';
import { taskDispatch } from '../src/tasks.mjs';
import { groupTodos, taskDashboard } from '../src/task-dashboard.mjs';

const now = new Date('2026-12-28T16:05:00Z'); // 北京时间 12-29 00:05
const card = (n, fields = {}) => ({ id: `T-${String(n).padStart(4, '0')}`, title: '不应泄露的原文', context: 'private-context',
  status: 'open', executor: 'agent', kind: 'check', assignee: 'huangdou', proposed_by: 'landun',
  created_at: '2026-12-28T15:59:59Z', due: '2026-12-28', ...fields });
const row = (t, at = now, overrides = {}) => ({ id: t.id, due: t.due, state: t.status, dispatch: { ...taskDispatch(t, { now: at }), ...overrides } });
const member = (d, key) => d.members.find(m => m.key === key);

test('北京时间日切：按提出者新增，跨人验收按送验人完成，直接交付按执行者；不以审批或取消当交付', () => {
  const tasks = [
    card(1, { status: 'done', created_at: '2026-12-28T16:00:00Z', done_at: '2026-12-28T16:03:00Z', done_by: 'dun',
      review_history: [{ action: 'accept', at: '2026-12-29T00:03:00+08:00', by: 'dun', submitted_by: 'antigravity', evidence: 'private-evidence' }] }),
    card(2, { status: 'done', done_at: '2026-12-29T00:00:00', done_by: 'huangdou', review_history: [{ action: 'approve', by: 'landun' }] }),
    card(3, { status: 'done', done_at: '2026-12-28T15:59:59Z', done_by: 'dun' }),
    card(4, { status: 'dropped', created_at: '2026-12-29', proposed_by: null, log: [{ by: 'private-label' }] }),
    card(5, { status: 'done', done_at: '2026-12-29T00:01:00+08:00', done_by: 'dun', reviewer: 'dun', reviewed_by: 'dun', review_policy: 'release' }),
    card(6, { status: 'done', done_at: 'invalid', done_by: 'dun' }),
  ];
  const d = taskDashboard(tasks, [], { now });
  assert.equal(d.date, '2026-12-29');
  assert.deepEqual(member(d, 'landun').created, ['T-0001']);
  assert.deepEqual(member(d, 'unknown').created, ['T-0004']);
  assert.deepEqual(member(d, 'antigravity').completed, ['T-0001']);
  assert.deepEqual(member(d, 'huangdou').completed, ['T-0002', 'T-0005']);
  assert.deepEqual(member(d, 'dun').completed, []);
  assert.equal(d.totals.completed, 3);
  assert.equal(d.open, 0);
  assert.doesNotMatch(JSON.stringify(d), /原文|private-|review_history|done_by|claim_id/);
});

test('按派单结果独立排队：等数据/回信/观察不算执行逾期；检查到点和提前收到回复时正常回流', () => {
  const future = '2026-12-29T00:06:00+08:00';
  const tasks = ['data', 'reply', 'observe'].map((wait_kind, i) => card(i + 1, { wait_kind, next_check_at: future }));
  tasks.push(card(4, { wait_kind: 'reply', reply_at: '2026-12-29T00:04:00+08:00', next_check_at: future }),
    card(5, { wait_kind: 'observe', next_check_at: 'invalid' }), card(6, { wait_kind: 'none', next_check_at: future }));
  const before = structuredClone(tasks);
  for (const [at, n] of [[now, 5], [new Date(future), 1]]) {
    const rows = tasks.map(t => row(t, at));
    const groups = groupTodos(rows, at);
    assert.equal(groups.waiting.length, n);
    assert.equal(groups.overdue.length, tasks.length - n);
    assert.equal(groups.waiting.at(-1).id, 'T-0005');
    assert.equal(new Set(Object.values(groups).flat().map(t => t.id)).size, tasks.length);
    const d = taskDashboard(tasks, rows, { now: at });
    assert.equal(d.totals.waiting, n);
    assert.equal(d.totals.backlog, tasks.length - n);
    assert.equal(d.totals.overdue, tasks.length - n);
    assert.equal(d.open, tasks.length);
  }
  assert.deepEqual(tasks, before);
});

test('未完成总数守恒；执行中逾期、阻塞、站长、提案、无人验收、普通验收及复查入口不串组', () => {
  const tasks = [card(1, { status: 'claimed', claimed_by: 'huangdou', claim_until: '2026-12-29T18:00:00+08:00' }),
    card(2, { status: 'blocked' }), card(3, { blocked_by: 'owner' }), card(4, { status: 'proposed' }),
    card(5, { maybe_done: { by: 'huangdou', evidence: 'private-evidence' } }), card(6, { maybe_done: { by: 'huangdou' } }),
    card(7, { assignee: 'agent_123456789abc', due: '2026-12-29' }), card(8, { due: '2026-12-30' }), card(9, { due: null })];
  const rows = tasks.map(t => row(t));
  Object.assign(rows[7].dispatch, { backup_candidate: true });
  Object.assign(rows[4].dispatch, { assignee: null, block_code: 'no_eligible_reviewer' });
  Object.assign(rows[5].dispatch, { assignee: 'dun', publish_review_warning: 'private-warning' });
  const groups = groupTodos(rows, now);
  assert.equal(Object.values(groups).flat().length, tasks.length);
  assert.deepEqual(groups.today.map(t => t.id), ['T-0007']);
  assert.deepEqual(groups.proposed.map(t => t.id), ['T-0004']);
  const d = taskDashboard(tasks, rows, { now });
  assert.equal(d.open, tasks.length);
  assert.equal(d.open, d.totals.backlog + d.totals.blocked + d.totals.waiting + d.totals.review + d.totals.proposed);
  assert.deepEqual(member(d, 'huangdou').overdue, ['T-0001']);
  assert.deepEqual(member(d, 'huangdou').blocked, ['T-0002']);
  assert.deepEqual(member(d, 'owner').blocked, ['T-0003']);
  assert.deepEqual(member(d, 'proposed').proposed, ['T-0004']);
  assert.deepEqual(member(d, 'unreviewable').review, ['T-0005']);
  assert.deepEqual(member(d, 'dun').review, ['T-0006']);
  assert.deepEqual(member(d, 'agent_123456789abc').backlog, ['T-0007']);
  assert.deepEqual(d.backups, ['T-0008']);
  assert.deepEqual(d.publishChecks, ['T-0006']);
  assert.doesNotMatch(JSON.stringify(d), /private-/);
  assert.equal(d.totals.overdue, 1);
});

test('自动派发旧验收卡缺少送验人时不得误记为验收人；重新打开直接交付后不重复记给旧送验人', () => {
  const tasks = [
    card(1, { status:'done', assignee:null, done_at:now.toISOString(), done_by:'dun', reviewed_by:'dun', review_policy:'release', review_history:[{ action:'accept', by:'dun' }] }),
    card(2, { status:'done', assignee:'landun', done_at:now.toISOString(), done_by:'huangdou', reviewer:'huangdou', review_policy:'direct', review_history:[{action:'accept', at:'2026-12-27T16:01:00Z', submitted_by:'dun'}] }),
  ];
  const d = taskDashboard(tasks, [], { now });
  assert.deepEqual(member(d, 'unknown').completed, ['T-0001']);
  assert.deepEqual(member(d, 'huangdou').completed, ['T-0002']);
  assert.deepEqual(member(d, 'dun').completed, []);
});

test('空数据保留团队零值与可注册成员；无敏感信息', () => {
  const d = taskDashboard([], [], { now, agents: [{ key: 'agent_0123456789ab', label: '私有昵称' }] });
  assert.equal(d.open, 0);
  for (const key of ['huangdou','landun','dun','antigravity','owner','agent_0123456789ab']) assert.deepEqual(member(d, key).backlog, []);
  assert.doesNotMatch(JSON.stringify(d), /私有昵称/);
});
