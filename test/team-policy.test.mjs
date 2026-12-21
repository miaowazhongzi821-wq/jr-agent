import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jot-team-policy-'));
process.env.JOT_DATA = path.join(tmp, 'data');

const { ensureDirs } = await import('../src/config.mjs');
const { addProject } = await import('../src/projects.mjs');
const { claimTask, createTask, dispatchTask, finishTask, proposeTask, setTask, taskDispatch } = await import('../src/tasks.mjs');
const { inferEffectiveWorkType, validateRoleForWorkType, validateReviewerForWorkType } = await import('../src/team-policy.mjs');

ensureDirs();
addProject({ name: 'Alpha Tool' });

test('Muse 可提开发单但不能领取开发/审查/发布任务，伪标低风险也会被升级拦截', () => {
  const now = new Date('2026-12-21T10:00:00+08:00');

  // 1. 黄豆儿可以提出开发需求并指派给 AGY（即使传 review_policy=direct，技术单也不会自动打开）
  const devCard = proposeTask({
    title: '开发图片压缩工具批量下载功能',
    project: 'Alpha Tool',
    kind: 'do',
    work_type: 'development',
    executor: 'agent',
    assignee: 'antigravity',
    review_policy: 'direct',
    done_when: '完成前端压缩和批量打包下载并提交审查',
  }, { by: 'huangdou', proposedBy: 'huangdou', autoOpen: true, now });
  assert.equal(devCard.status, 'proposed');
  assert.equal(devCard.work_type, 'development');
  assert.equal(devCard.review_policy, 'release');

  // 2. 禁止 Muse 被直接指派为开发/代码审查/发布执行人
  assert.throws(() => proposeTask({
    title: '修改 API 并修复 Bug',
    project: 'Alpha Tool',
    work_type: 'development',
    assignee: 'huangdou',
    done_when: '修复完毕',
  }, { by: 'huangdou', proposedBy: 'huangdou', now }), /非开发/);

  // 3. 伪标 work_type=qa 但正文是改代码修复 Bug，仍被保守升级为 development 并拦截 Muse
  assert.equal(inferEffectiveWorkType({
    title: '前端页面调整',
    work_type: 'qa',
    context: '需要修改代码并修复下载按钮 Bug',
    done_when: '修复后提测',
  }), 'development');
  assert.throws(() => proposeTask({
    title: '前端页面调整',
    work_type: 'qa',
    context: '需要修改代码并修复下载按钮 Bug',
    assignee: 'landun',
    done_when: '修复后提测',
  }, { by: 'landun', proposedBy: 'landun', now }), /非开发/);

  // 4. 非开发正例：仅复现/报告 Bug/发布后观察/不改代码不发布不被误判为开发或发布
  assert.equal(inferEffectiveWorkType({
    title: '复现下载无反应并仅报告 Bug',
    context: '不改代码，不发布，只写测试用例',
    done_when: '整理复现步骤',
  }), 'qa');
  assert.equal(inferEffectiveWorkType({
    title: '发布后观察 7 天流量变化',
    context: '只做 SEO 复盘，不发布不改站',
    done_when: '给出数据结论',
  }), 'seo');

  // 5. 未知 work_type 必须拒绝
  assert.throws(() => proposeTask({
    title: '随便一个任务',
    work_type: 'invalid_type',
    assignee: 'huangdou',
  }, { by: 'huangdou', now }), /work_type/);
});

test('开发双向独立技术审查：AGY <-> Dun，禁止自审、Muse 代审、降级或简化关单', () => {
  const now = new Date('2026-12-21T10:00:00+08:00');

  const agyDev = createTask({
    title: '实现前端图片压缩 Web Worker',
    project: 'Alpha Tool',
    kind: 'do',
    work_type: 'development',
    executor: 'agent',
    assignee: 'antigravity',
    done_when: '单元测试通过并提交 Dun 审查',
  }, { by: 'landun', now });

  // 简化入口禁止 Muse 领取、禁止非站长直接 finishTask、禁止降级 work_type
  assert.throws(() => claimTask(agyDev.id, { by: 'huangdou', now }), /无权领取|非开发/);
  assert.throws(() => finishTask(agyDev.id, { by: 'antigravity', evidence: '提交 abc123', now }), /dispatchTask/);
  assert.throws(() => setTask(agyDev.id, { work_type: 'qa' }, { by: 'antigravity', now }), /降级/);

  // AGY 领取并 complete → 强制进入独立技术验收且指派 Dun（不可自审或由 Muse 代审）
  const clmA = dispatchTask(agyDev.id, 'claim', { actor: 'antigravity', opKey: 'tp-agy-c1', now });
  assert.throws(() => dispatchTask(agyDev.id, 'handoff', {
    actor: 'antigravity', opKey: 'tp-agy-h1', claimId: clmA.dispatch.claim_id,
    toAssignee: 'landun', reason: '想转给蓝墩儿', now,
  }), /非开发/);
  const doneA = dispatchTask(agyDev.id, 'complete', {
    actor: 'antigravity', opKey: 'tp-agy-d1', claimId: clmA.dispatch.claim_id,
    reviewer: 'landun', // 试图指定 Muse，策略仍强制改为 dun
    evidence: 'commit abc1234，单测全部通过', now,
  });
  assert.equal(doneA.dispatch.state, 'maybe_done');
  assert.equal(doneA.dispatch.reviewer, 'dun');
  assert.equal(doneA.dispatch.allowed_actions.includes('escalate'), false);
  const revIdA = doneA.dispatch.review_id;

  // AGY 自审和 Muse 代审都被拒，只有 Dun 能验收通过
  assert.throws(() => dispatchTask(agyDev.id, 'accept', {
    actor: 'antigravity', opKey: 'tp-agy-self', reviewId: revIdA, evidence: '我自己看过了', now,
  }), /不能自己验收/);
  assert.throws(() => dispatchTask(agyDev.id, 'accept', {
    actor: 'landun', opKey: 'tp-ld-bad', reviewId: revIdA, evidence: '蓝墩儿代审', now,
  }), /无权执行/);
  const accA = dispatchTask(agyDev.id, 'accept', {
    actor: 'dun', opKey: 'tp-dun-acc', reviewId: revIdA, evidence: '独立审查 diff 与边界测试通过', now,
  });
  assert.equal(accA.task.status, 'done');

  // 反向：Dun 开发必须由 AGY 独立验收
  const dunDev = createTask({
    title: '开发独立压缩参数算法模块',
    project: 'Alpha Tool',
    kind: 'do',
    work_type: 'development',
    executor: 'agent',
    assignee: 'dun',
    done_when: '算法测试通过并交 AGY 审查',
  }, { by: 'landun', now });
  const clmD = dispatchTask(dunDev.id, 'claim', { actor: 'dun', opKey: 'tp-dun-c1', now });
  const doneD = dispatchTask(dunDev.id, 'complete', {
    actor: 'dun', opKey: 'tp-dun-d1', claimId: clmD.dispatch.claim_id,
    evidence: 'commit def5678，算法基准测试通过', now,
  });
  assert.equal(doneD.dispatch.state, 'maybe_done');
  assert.equal(doneD.dispatch.reviewer, 'antigravity');
  const accD = dispatchTask(dunDev.id, 'accept', {
    actor: 'antigravity', opKey: 'tp-agy-acc', reviewId: doneD.dispatch.review_id,
    evidence: '独立审查性能与回归测试通过', now,
  });
  assert.equal(accD.task.status, 'done');
});

test('角色矩阵纯函数校验：release 仅限 AGY 执行且 Dun 审核', () => {
  assert.equal(validateRoleForWorkType({ workType: 'release', assignee: 'antigravity' }).ok, true);
  assert.equal(validateRoleForWorkType({ workType: 'release', assignee: 'dun' }).ok, false);
  assert.equal(validateRoleForWorkType({ workType: 'release', assignee: 'huangdou' }).blockCode, 'legacy_muse_release_blocked');
  assert.equal(validateReviewerForWorkType({ workType: 'release', executor: 'antigravity', reviewer: 'dun' }).ok, true);
  assert.equal(validateReviewerForWorkType({ workType: 'release', executor: 'antigravity', reviewer: 'landun' }).ok, false);
  assert.equal(validateReviewerForWorkType({ workType: 'development', executor: 'dun', reviewer: 'dun' }).ok, false);
});
