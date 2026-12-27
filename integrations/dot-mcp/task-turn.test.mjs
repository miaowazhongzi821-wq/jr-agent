import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jot-turn-'));
process.env.JOT_DATA = path.join(tmp, 'data');
const { ensureDirs } = await import('../../src/config.mjs');
ensureDirs();
const { createLesson } = await import('../../src/lessons.mjs');
const { selectTaskQueue, claimPlaybook, dispatchActionsFor } = await import('./task-turn.mjs');
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const site = { domain: 'example.com', project: 'Example', label: 'Example' };
const card = (id, fields = {}) => ({ id, status: 'open', executor: 'agent', assignee: 'landun', title: '核对样本', project: 'Example', wait_kind: 'none', ...fields });
const access = (role, caps) => ({ role, dispatchActions: dispatchActionsFor(role, new Set(caps)), canReview: caps.includes('tasks.approve'), knownProposer: k => ['huangdou', 'landun', 'dun', 'antigravity'].includes(k) });
const queue = (tasks, actor, options = {}) => selectTaskQueue(tasks, { sites: [site], myTurn: true, access: actor, ...options });
const claimed = { status: 'claimed', claimed_by: 'landun', claim_until: '2099-12-01T00:00:00Z', claim_id: 'clm_000000000001' };
const pending = { status: 'proposed', proposed_by: 'huangdou', assignee: 'antigravity' };
const review = { assignee: 'huangdou', maybe_done: { by: 'huangdou', evidence: '第一版已交付' }, review_id: 'rev_000000000001' };
const publish = { assignee: 'huangdou', publish_review: { stage: 'pending', id: 'rev_000000000002', by: 'huangdou', revision: 'draft-1' } };

test('my_turn 先按站点、身份和真实执行权限过滤，再分页；领取与处理分离且不泄露租约', () => {
  const tasks = [card('T-0001', { assignee: 'huangdou' }), card('T-0002', { site_ref: { domain: 'outside.example' } }),
    card('T-0003', { owner_required: true }), card('T-0004', { wait_kind: 'reply', next_check_at: '2099-12-01' }),
    card('T-0005', { ...claimed, claimed_by: 'dun' }), card('T-0006', { ...claimed, claim_id: null }),
    card('T-0007', claimed), card('T-0008', review), card('T-0009')];
  const reporter = access('landun', ['tasks.report']);
  const mine = queue(tasks, reporter, { limit: 1 });
  assert.equal(mine.total, 1);
  assert.equal(mine.items[0].id, 'T-0007');
  assert.ok(mine.items[0].my_actions.includes('complete'));
  assert.equal(mine.items[0].my_actions.includes('handoff'), false);
  assert.doesNotMatch(JSON.stringify(mine), /clm_|claim_id/);
  assert.equal(queue(tasks, reporter, { actionableOnly: true }).total, 0);
  assert.deepEqual(queue(tasks, access('landun', ['tasks.claim']), { actionableOnly: true }).items.map(t => t.id), ['T-0009']);
  assert.equal(queue(tasks, access('landun', [])).total, 0);
  assert.equal(queue(tasks, access(null, ['tasks.claim', 'tasks.approve'])).total, 0);
  assert.equal(queue(tasks, reporter, { myTurn: false, actionableOnly: true }).total, 2);
});

test('同伴提案允许合格替补，升级后唯有指定人；审核与执行权限独立，拒绝来源不明和自审', () => {
  const tasks = [card('T-0101', pending), card('T-0102', { ...pending, proposed_by: null }),
    card('T-0103', { ...pending, blocked_by: 'owner' }), card('T-0104', { ...pending, proposed_by: 'dun' }),
    card('T-0105', { ...pending, proposed_by: 'agent_111111111111' }), card('T-0106', publish), card('T-0107', review),
    card('T-0108', { ...pending, assignee: 'landun', escalation: { active: true, stage: 'proposed', target: 'antigravity' } })];
  const dun = access('dun', ['tasks.approve']);
  const q = queue(tasks, dun, { limit: 1 });
  assert.equal(q.total, 2);
  assert.equal(q.items.length, 1);
  assert.equal(q.items[0].id, 'T-0106');
  assert.deepEqual(q.items[0].my_actions, ['approve_publish', 'return_publish']);
  const alt = queue(tasks, dun).items.find(t => t.id === 'T-0101');
  assert.equal(alt.assignee, 'landun');
  assert.deepEqual(alt.my_actions, ['approve_followup', 'reject_followup']);
  // 可批 Dun 提出的 0104，但无权批准自己提出的 0101，亦不可代 Dot 复审或自验。
  assert.deepEqual(queue(tasks, access('huangdou', ['tasks.approve'])).items.map(t => t.id), ['T-0104']);
  assert.deepEqual(queue(tasks, access('antigravity', ['tasks.approve'])).items.map(t => t.id), ['T-0108']);
  assert.deepEqual(queue([card('T-0120', review)], access('landun', ['tasks.approve'])).items[0].my_actions, ['accept', 'return', 'escalate']);
  assert.equal(queue(tasks, access('dun', ['tasks.claim', 'tasks.report'])).total, 0);
  const legacy = { role: 'dun', dispatchActions: [], canReview: true };
  assert.deepEqual(queue([card('T-0121', pending), card('T-0122', publish)], legacy).items.map(t => t.id), ['T-0121']);
});

test('成功开工才按授权读取站内已确认经验；不带私有日志或跨站内容，指引同伴反馈', () => {
  const task = card('T-0201', { ...claimed, title: 'SEO 核查样本' });
  let reads = 0;
  const denied = { canRead: false, loadLessons: () => { reads++; return []; } };
  assert.deepEqual(claimPlaybook(task, site, denied), {});
  assert.equal(reads, 0);
  const lesson = { when: 'SEO 核查样本', do: '逐项查明细', why: '核对真实样本', projects: ['example.com'], status: 'confirmed' };
  const ok = createLesson({ ...lesson, title: '站内经验', stop: 'token=not-a-real-secret', notes: 'private-log', sources: ['private-source'] });
  const general = createLesson({ ...lesson, title: '通用经验', projects: [] });
  for (const status of ['candidate', 'doubted', 'rejected', 'stale']) createLesson({ ...lesson, status, title: `private-${status}` });
  createLesson({ ...lesson, title: 'private-elsewhere', projects: ['outside.example'] });
  const start = claimPlaybook(task, site, { canRead: true });
  assert.deepEqual(start.playbook.map(l => l.id).sort(), [ok.id, general.id]);
  assert.doesNotMatch(JSON.stringify(start), /private-|not-a-real-secret/);
  assert.match(start.lesson_feedback, /用上了/);
  assert.match(start.lesson_feedback, /不对/);
  assert.deepEqual(claimPlaybook(task, site, { canRead: true, loadLessons: () => { throw Error('unavailable'); } }), { playbook_unavailable: true });
});

test('my_turn 不排入缺少有效凭据的历史卡、已阻塞交验或无复查目标的等回复卡', () => {
  const tasks = [card('T-0301', { ...claimed, claim_id: 'legacy' }), card('T-0302', { ...review, review_id: 'malformed' }),
    card('T-0303', { ...review, status: 'blocked' }), card('T-0304', { wait_kind: 'reply' }),
    card('T-0305', { wait_kind: 'data' })];
  const actor = access('landun', ['tasks.claim', 'tasks.report', 'tasks.approve']);
  assert.deepEqual(queue(tasks, actor).items.map(t => t.id), ['T-0305']);
  assert.deepEqual(queue(tasks, actor).items[0].my_actions, ['schedule']);
  assert.equal(queue([card('T-0306', { ...publish, publish_review: { ...publish.publish_review, by: 'dun' } })], access('dun', ['tasks.approve'])).total, 0);
});
