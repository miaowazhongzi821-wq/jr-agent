import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import test from 'node:test';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jot-dispatch-'));
process.env.JOT_DATA = path.join(tmp, 'data');

const { ensureDirs } = await import('../src/config.mjs');
const { approveTask, convertProposalToPeer, createTask, dispatchTask, proposeTask, readTask, recordReplyEvent, setTask, taskDispatch } = await import('../src/tasks.mjs');
const { buildDispatch, canConvertLegacyOwnerProposalToPeer, normalizeCheckAt } = await import('../src/task-dispatch.mjs');

ensureDirs();

test('时间解析按北京时间，且拒绝非法日历日期', () => {
  assert.equal(normalizeCheckAt('2026-12-25', { assignee: 'landun' }), '2026-12-25T09:50:00+08:00');
  assert.equal(normalizeCheckAt('2026-12-20 03:35'), '2026-12-19T19:35:00Z');
  assert.equal(normalizeCheckAt('2026-02-30'), null);
  assert.equal(normalizeCheckAt('not-a-date'), null);
});

test('简单但原标手动的普通检查自动路由给 Agent；硬人工保留站长门禁', () => {
  const now = new Date('2026-12-19T20:00:00+08:00');
  const simpleHuman = buildDispatch({
    id: 'T-1', title: '核查线上 ads.txt 与内链', status: 'open', executor: 'human', complexity: 'simple',
  }, { now });
  assert.equal(simpleHuman.assignee, 'huangdou');
  assert.equal(simpleHuman.actionable, true);
  assert.equal(simpleHuman.tag, 'agent_execute');

  const simpleLandun = buildDispatch({
    id: 'T-1b', title: '核查免费外链与页面 QA', status: 'open', executor: 'human', complexity: 'simple',
  }, { now });
  assert.equal(simpleLandun.assignee, 'landun');
  assert.equal(simpleLandun.actionable, true);

  const hardOwner = buildDispatch({
    id: 'T-2', title: 'example.com Bing Google 登录验证', status: 'open', executor: 'human', complexity: 'simple',
  }, { now });
  assert.equal(hardOwner.assignee, 'dun');
  assert.equal(hardOwner.owner_assignee, 'dun');
  assert.equal(hardOwner.delegated_from_owner, true);
  assert.equal(hardOwner.blocked_by, 'owner');
  assert.equal(hardOwner.block_code, 'owner_operation');
  assert.equal(hardOwner.actionable, false);
  assert.equal(hardOwner.tag, null);

  const blockedByOwner = buildDispatch({
    id: 'T-3', title: 'example.com 跟进', status: 'open', assignee: 'huangdou', blocked_by: 'owner',
  }, { now });
  assert.equal(blockedByOwner.assignee, 'huangdou');
  assert.equal(blockedByOwner.actionable, false);
  assert.equal(blockedByOwner.state, 'manual');
});

test('待审批、待验收、执行中一律不可执行', () => {
  const now = new Date('2026-12-19T20:00:00+08:00');
  assert.equal(buildDispatch({ status: 'proposed', assignee: 'landun' }, { now }).actionable, false);
  assert.equal(buildDispatch({ status: 'open', assignee: 'huangdou', maybe_done: { evidence: 'ok' } }, { now }).actionable, false);
  assert.equal(buildDispatch({ status: 'claimed', assignee: 'huangdou', claimed_by: 'huangdou', claim_until: '2026-12-19T21:00:00+08:00' }, { now }).actionable, false);
});

test('等数据与等回复：未到期不可领，到期或收到回复后可立即跟进', () => {
  const t = createTask({
    title: '外链 pitch 跟进',
    assignee: 'landun',
    wait_kind: 'reply',
    wait_event: '对方回信',
    next_check_at: '2026-12-25T01:50:00+08:00',
    done_when: '确认回复状态',
  });
  const before = taskDispatch(t, { now: new Date('2026-12-20T01:00:00+08:00') });
  assert.equal(before.state, 'waiting_reply');
  assert.equal(before.actionable, false);

  const after = taskDispatch(t, { now: new Date('2026-12-25T02:00:00+08:00') });
  assert.equal(after.state, 'ready');
  assert.equal(after.actionable, true);
  assert.equal(after.tag, 'agent_execute');

  // 提前收到回复
  const replied = recordReplyEvent(t.id, { evidence: '对方邮件表示已排期收录', by: '我', now: new Date('2026-12-21T10:00:00+08:00') });
  const afterReply = taskDispatch(replied, { now: new Date('2026-12-21T10:01:00+08:00') });
  assert.equal(afterReply.state, 'ready');
  assert.equal(afterReply.actionable, true);

  // 重新推迟后清掉旧回复证据
  const deferred = setTask(t.id, { wait_kind: 'reply', next_check_at: '2026-12-28T01:50:00+08:00' }, { now: new Date('2026-12-21T11:00:00+08:00') });
  assert.equal(deferred.reply_at, undefined);
  assert.equal(taskDispatch(deferred, { now: new Date('2026-12-21T12:00:00+08:00') }).actionable, false);
});

test('原子 dispatchTask：身份隔离、租约 claim_id、幂等、review 进待验收且 defer 延后', () => {
  const t = createTask({
    title: '检查 example.com 索引断点',
    assignee: 'huangdou',
    wait_kind: 'none',
    done_when: '产出核查结论',
  });
  const now = new Date('2026-12-20T03:35:00+08:00');
  assert.throws(() => dispatchTask(t.id, 'claim', { actor: 'landun', opKey: 'claim-wrong-1', now }), /无权领取/);
  assert.throws(() => dispatchTask(t.id, 'signal_reply', { actor: 'huangdou', opKey: 'sig-nonreply-1', evidence: '假装收到回复', now }), /wait_kind=reply/);

  const c1 = dispatchTask(t.id, 'claim', { actor: 'huangdou', opKey: 'claim-hd-0001', hours: 2, now });
  assert.equal(c1.duplicate, false);
  assert.ok(c1.dispatch.claim_id);

  // 同 key 同载荷幂等
  const c1Dup = dispatchTask(t.id, 'claim', { actor: 'huangdou', opKey: 'claim-hd-0001', hours: 2, now });
  assert.equal(c1Dup.duplicate, true);
  assert.equal(c1Dup.dispatch.claim_id, c1.dispatch.claim_id);
  // 同 key 改 hours 载荷冲突拒收
  assert.throws(() => dispatchTask(t.id, 'claim', { actor: 'huangdou', opKey: 'claim-hd-0001', hours: 4, now }), /不同参数/);

  // 错误 claim_id 拒收
  assert.throws(() => dispatchTask(t.id, 'review', { actor: 'huangdou', opKey: 'rev-bad-1', claimId: 'clm_000000000000', evidence: '核查完成', now }), /claim_id 不匹配/);

  // 延期释放租约
  const def = dispatchTask(t.id, 'defer', {
    actor: 'huangdou',
    opKey: 'defer-hd-0001',
    claimId: c1.dispatch.claim_id,
    waitKind: 'data',
    nextCheckAt: '2026-12-21T03:35:00+08:00',
    waitEvent: '等 Bing 次日数据',
    now,
  });
  assert.equal(def.dispatch.state, 'waiting_data');
  assert.equal(def.dispatch.claim_id, null);

  // 到期后重领并交验进待验收（不关单）
  const later = new Date('2026-12-21T04:00:00+08:00');
  const c2 = dispatchTask(t.id, 'claim', { actor: 'huangdou', opKey: 'claim-hd-0002', hours: 1, now: later });
  const rev = dispatchTask(t.id, 'review', { actor: 'huangdou', opKey: 'rev-hd-0002', claimId: c2.dispatch.claim_id, evidence: '已核查 Bing 索引并整理证据', now: later });
  assert.equal(rev.task.status, 'open');
  assert.equal(rev.dispatch.state, 'maybe_done');
  assert.equal(rev.dispatch.actionable, false);
});

test('迁移脚本默认 dry-run 不改卡，--apply 二次运行幂等', () => {
  const t = createTask({
    title: '跟进外链pitch并补 example.com 内容',
    project: 'Alpha Calc',
    executor: 'human',
  });
  const tProp = createTask({
    title: '待审批任务 example.com',
    project: 'Alpha Calc',
    status: 'proposed',
  });
  const planPath = path.join(tmp, 'plan.json');
  fs.writeFileSync(planPath, JSON.stringify([
    {
      id: t.id,
      expect_project_or_domain: 'alpha',
      expect_title_includes: '外链',
      only_if_unassigned: true,
      fields: { assignee: 'landun', wait_kind: 'reply', next_check_at: '2026-12-25T01:50:00+08:00', wait_event: '外链邀约回信', status: 'done' },
    },
    {
      id: tProp.id,
      expect_project_or_domain: 'alpha',
      expect_title_includes: '待审批',
      only_if_unassigned: true,
      fields: { assignee: 'landun', wait_kind: 'none' },
    },
  ]));
  const script = path.resolve('scripts/migrate-task-dispatch.mjs');
  const dry = execFileSync('node', [script, '--plan', planPath], { env: { ...process.env }, encoding: 'utf8' });
  assert.match(dry, /DRY-RUN/);
  assert.equal(readTask(t.id).assignee, null);

  const run1 = execFileSync('node', [script, '--plan', planPath, '--apply'], { env: { ...process.env }, encoding: 'utf8' });
  assert.match(run1, /APPLIED/);
  assert.match(run1, /当前状态=proposed，保留不覆盖/);
  assert.equal(readTask(t.id).assignee, 'landun');
  assert.equal(readTask(t.id).status, 'open');

  const run2 = execFileSync('node', [script, '--plan', planPath, '--apply'], { env: { ...process.env }, encoding: 'utf8' });
  assert.match(run2, /SKIP.*已有派单字段/);
});

test('等数据或观察无合法日期时保持不可执行并提示补时间', () => {
  const now = new Date('2026-12-20T09:00:00+08:00');
  const dNoDate = buildDispatch({ id: 'T-nd', title: '等数据核查', status: 'open', assignee: 'huangdou', wait_kind: 'data' }, { now });
  assert.equal(dNoDate.state, 'waiting_data');
  assert.equal(dNoDate.actionable, false);
  assert.match(dNoDate.reason, /缺少合法的下次检查时间/);

  const oNoDate = buildDispatch({ id: 'T-no', title: '观察期复测', status: 'open', assignee: 'huangdou', wait_kind: 'observe' }, { now });
  assert.equal(oNoDate.state, 'observing');
  assert.equal(oNoDate.actionable, false);
  assert.match(oNoDate.reason, /缺少合法的下次检查时间/);

  // 非法日期或 wait_kind=none 带未来复查时间均不可提前领取，且显式非法 next_check_at 不回退到旧 wait_until
  const badNext = buildDispatch({
    id: 'T-bad-next',
    title: '复核数据',
    status: 'open',
    assignee: 'huangdou',
    wait_kind: 'data',
    wait_until: '2026-12-01',
    next_check_at: '2026-02-30',
  }, { now });
  assert.equal(badNext.actionable, false);
  assert.equal(badNext.next_check_at, null);

  const futureNone = buildDispatch({
    id: 'T-future-none',
    title: '常规检查',
    status: 'open',
    assignee: 'huangdou',
    wait_kind: 'none',
    next_check_at: '2026-12-22T10:00:00+08:00',
  }, { now });
  assert.equal(futureNone.actionable, false);
});

test('边界回归：租约不泄漏、scopeGuard 锁内拒绝、signal_reply 防并发与迁移防误改', () => {
  const now = new Date('2026-12-20T09:00:00+08:00');
  const t = createTask({
    title: '核查 example.com 索引',
    project: 'Alpha Calc',
    executor: 'agent',
    assignee: 'huangdou',
    wait_kind: 'none',
    where: 'https://example.com/',
    done_when: '核查完成',
  }, { now });

  // 1) 同 opKey 过期后及同人新租约后重试旧 opKey 不泄漏新 claim_id
  const c1 = dispatchTask(t.id, 'claim', { actor: 'huangdou', opKey: 'op-c1', hours: 1, now });
  assert.ok(c1.dispatch.claim_id);
  const expiredAt = new Date(now.getTime() + 2 * 3600_000);
  assert.throws(() => dispatchTask(t.id, 'claim', { actor: 'huangdou', opKey: 'op-c1', hours: 1, now: expiredAt }), /已失效|替换/);

  const c2 = dispatchTask(t.id, 'claim', { actor: 'huangdou', opKey: 'op-c2', hours: 1, now: expiredAt });
  assert.notEqual(c2.dispatch.claim_id, c1.dispatch.claim_id);
  assert.throws(() => dispatchTask(t.id, 'claim', { actor: 'huangdou', opKey: 'op-c1', hours: 1, now: expiredAt }), /已失效|替换/);

  // 2) scopeGuard 拒绝时（含幂等重试）不得写入或返回 claim_id
  assert.throws(() => dispatchTask(t.id, 'claim', {
    actor: 'huangdou',
    opKey: 'op-c2',
    hours: 1,
    now: expiredAt,
    scopeGuard: () => { throw new Error('outside scope'); },
  }), /outside scope/);
  dispatchTask(t.id, 'release', { actor: 'huangdou', opKey: 'op-rel', claimId: c2.dispatch.claim_id, now: expiredAt });

  // 3) 等回复：已领取态不可 signal_reply，触发一次后不可重复 signal_reply
  const tr = createTask({
    title: '跟进外链回信',
    project: 'Alpha Calc',
    executor: 'agent',
    assignee: 'landun',
    wait_kind: 'reply',
    where: 'https://example.com/',
    next_check_at: '2026-12-19T09:50:00+08:00',
  }, { now });
  const cr = dispatchTask(tr.id, 'claim', { actor: 'landun', opKey: 'op-lr-1', hours: 1, now });
  assert.throws(() => dispatchTask(tr.id, 'signal_reply', { actor: 'landun', opKey: 'op-sig-claimed', evidence: '假装回复', now }), /不允许/);
  dispatchTask(tr.id, 'release', { actor: 'landun', opKey: 'op-lr-rel', claimId: cr.dispatch.claim_id, now });
  const sig1 = dispatchTask(tr.id, 'signal_reply', { actor: 'landun', opKey: 'op-sig-1', evidence: '收到对方确认邮件', now });
  assert.equal(sig1.dispatch.actionable, true);
  assert.throws(() => dispatchTask(tr.id, 'signal_reply', { actor: 'landun', opKey: 'op-sig-2', evidence: '重复触发', now }), /已记录过回复/);

  // 4) 迁移脚本：缺提示、无 only_if_unassigned 时既有字段、非法值均整条跳过
  const tAlready = createTask({ title: '已有分工任务 example.com', project: 'Alpha Calc', assignee: 'huangdou' });
  const tOpen = createTask({ title: '待补字段任务 example.com', project: 'Alpha Calc' });
  const planPath = path.join(tmp, 'plan-strict.json');
  fs.writeFileSync(planPath, JSON.stringify([
    { id: tOpen.id, expect_project_or_domain: 'alpha', fields: { assignee: 'landun' } },
    { id: tAlready.id, expect_project_or_domain: 'alpha', expect_title_includes: '已有分工', fields: { assignee: 'landun' } },
    { id: tOpen.id, expect_project_or_domain: 'alpha', expect_title_includes: '待补字段', fields: { assignee: 'bad_role' } },
  ]));
  const script = path.resolve('scripts/migrate-task-dispatch.mjs');
  const out = execFileSync('node', [script, '--plan', planPath, '--apply'], { env: { ...process.env }, encoding: 'utf8' });
  assert.match(out, /matched_or_updated=0 skipped=3/);
  assert.equal(readTask(tAlready.id).assignee, 'huangdou');
  assert.equal(readTask(tOpen.id).assignee, null);
});

test('v5 闭环：否定词不误判人工、普通直接结单、发布禁自验、schedule/handoff 与三元组字段', async () => {
  const { createTask, readTask, taskDispatch, dispatchTask } = await import('../src/tasks.mjs');
  const now = new Date('2026-12-20T06:00:00Z'); // 北京时间 14:00

  // 1. “不付款、不互链、不加badge”不再误判为站长手动阻塞
  const tFree = createTask({
    title: '同行外链候选:IndieShelf免费收录',
    project: 'Alpha Calc',
    kind: 'check',
    executor: 'agent',
    done_when: '核查免费收录；不付款、不互链、不加badge',
  }, { by: 'landun', now });
  const dFree = taskDispatch(tFree, { now });
  assert.equal(dFree.assignee, 'landun');
  assert.equal(dFree.actionable, true);
  assert.equal(dFree.state_label, '可执行');
  assert.equal(dFree.proposer_label, '蓝墩儿');

  // 2. 普通任务 complete 直接关单，无需人工验收
  const c1 = dispatchTask(tFree.id, 'claim', { actor: 'landun', opKey: 'v5-claim-1', now });
  const done1 = dispatchTask(tFree.id, 'complete', {
    actor: 'landun', opKey: 'v5-done-1', claimId: c1.dispatch.claim_id,
    evidence: '已核实免费提交入口且无互链要求', now,
  });
  assert.equal(done1.task.status, 'done');
  assert.equal(done1.task.done_by, 'landun');

  // 3. 发布/修改任务 complete 转待验收，禁自验，独立复核人可 accept 或 return
  const tRel = createTask({
    title: '货币切换仅换符号的提示位置 QA',
    project: 'Alpha Calc',
    kind: 'check',
    executor: 'agent',
    assignee: 'landun',
    review_policy: 'release',
    done_when: '核查四币种与窄屏不遮挡',
  }, { by: 'landun', now });
  const c2 = dispatchTask(tRel.id, 'claim', { actor: 'landun', opKey: 'v5-claim-2', now });
  const rev2 = dispatchTask(tRel.id, 'complete', {
    actor: 'landun', opKey: 'v5-comp-2', claimId: c2.dispatch.claim_id,
    evidence: '桌面与移动端初检通过', now,
  });
  assert.equal(rev2.dispatch.state, 'maybe_done');
  assert.equal(rev2.dispatch.assignee, 'huangdou');
  assert.ok(rev2.dispatch.review_id?.startsWith('rev_'));

  assert.throws(() => dispatchTask(tRel.id, 'accept', {
    actor: 'landun', opKey: 'v5-self-acc', reviewId: rev2.dispatch.review_id, evidence: '自验', now,
  }), /不能自己验收/);

  const ret2 = dispatchTask(tRel.id, 'return', {
    actor: 'huangdou', opKey: 'v5-ret-2', reviewId: rev2.dispatch.review_id, reason: '缺少四币种与窄屏截图证据', now,
  });
  assert.equal(ret2.dispatch.state, 'ready');
  assert.equal(ret2.dispatch.assignee, 'landun');

  const c3 = dispatchTask(tRel.id, 'claim', { actor: 'landun', opKey: 'v5-claim-3', now });
  const rev3 = dispatchTask(tRel.id, 'complete', {
    actor: 'landun', opKey: 'v5-comp-3', claimId: c3.dispatch.claim_id,
    evidence: '已补齐四币种与 390px 截图证据', now,
  });
  const acc3 = dispatchTask(tRel.id, 'accept', {
    actor: 'huangdou', opKey: 'v5-acc-3', reviewId: rev3.dispatch.review_id,
    evidence: '独立复核四币种与窄屏全部通过', now,
  });
  assert.equal(acc3.task.status, 'done');
  assert.equal(acc3.task.reviewed_by, 'huangdou');

  // 4. schedule 补齐缺失检查时间；handoff 持租约移交
  const tWait = createTask({
    title: 'Bing零曝光核查',
    project: 'Alpha Calc',
    kind: 'check',
    executor: 'agent',
    assignee: 'huangdou',
    wait_kind: 'data',
  }, { by: 'huangdou', now });
  const sch = dispatchTask(tWait.id, 'schedule', {
    actor: 'huangdou', opKey: 'v5-sch-1', nextCheckAt: '2026-12-25T19:35:00+08:00',
    waitEvent: 'Bing 归档更新后核查', now,
  });
  assert.equal(sch.dispatch.next_check_bj, '2026-12-25 19:35');

  const tMove = createTask({
    title: '技术代码修复任务',
    project: 'Alpha Calc',
    kind: 'do',
    executor: 'agent',
    assignee: 'huangdou',
  }, { by: 'huangdou', now });
  const cm = dispatchTask(tMove.id, 'claim', { actor: 'huangdou', opKey: 'v5-move-c', now });
  const hm = dispatchTask(tMove.id, 'handoff', {
    actor: 'huangdou', opKey: 'v5-move-h', claimId: cm.dispatch.claim_id,
    toAssignee: 'antigravity', reason: '涉及后端代码修改，交 Antigravity', now,
  });
  assert.equal(hm.dispatch.assignee, 'antigravity');
  assert.equal(readTask(tMove.id).assignee, 'antigravity');
});

test('v6 审批分级：语义误杀修复、重大重构/新站上线归站长、proposed 互批与 escalate 兜底', () => {
  const now = new Date('2026-12-20T08:00:00Z');

  // 1. 爬虫 token 和“不买付费档”不能误判成站长人工操作
  const tRobots = createTask({
    title: '[待主 Muse 复核][经验待转录] AI搜索与训练爬虫分离',
    project: 'Alpha Calc',
    kind: 'check',
    executor: 'agent',
    done_when: '主Claude复核后决定是否转录；若采纳，先产出两AI站robots/WAF只读审计表（四类token各自allow/disallow/未命名），仅对误封项另行提案，不直接改站；变更后至少等24h再验OpenAI侧。',
  }, { by: 'landun', now });
  const dRobots = taskDispatch(tRobots, { now });
  assert.equal(dRobots.owner_assignee, 'huangdou');
  assert.equal(dRobots.state, 'ready');
  assert.equal(dRobots.review_policy, 'direct');

  const tDir = createTask({
    title: '[待主 Muse 复核] 同行外链候选:AIToolIndex免费收录',
    project: 'Alpha Calc',
    kind: 'check',
    executor: 'agent',
    done_when: '主Claude复核后决定是否只走免费队列提交(定价必选Freemium,优先首页与/mp3-to-midi,禁填100%Free);不买付费档;需发邮件则另行批准,本班未发。',
  }, { by: 'landun', now });
  const dDir = taskDispatch(tDir, { now });
  assert.equal(dDir.owner_assignee, 'landun');
  assert.equal(dDir.state, 'ready');
  assert.equal(dDir.review_policy, 'direct');

  // 2. 真实凭据/付款仍保留站长锁，但默认由 Dun 跟进核查
  const tAuth = createTask({
    title: '刷新生产 API Key 并完成付款',
    project: 'Alpha Calc',
    kind: 'do',
    executor: 'agent',
    done_when: '更新 Access Token 并确认付款成功',
  }, { by: 'huangdou', now });
  const dAuth = taskDispatch(tAuth, { now });
  assert.equal(dAuth.owner_assignee, 'dun');
  assert.equal(dAuth.delegated_from_owner, true);
  assert.equal(dAuth.approval_tier, 'owner');
  assert.equal(dAuth.blocked_by, 'owner');
  assert.equal(dAuth.block_code, 'owner_operation');
  assert.equal(dAuth.state, 'manual');
  assert.equal(dAuth.actionable, false);

  // 3. 重大重构 / 新站上线须归站长；仅研究新站不上线不误判
  const tMajor = proposeTask({
    title: '整体重构站点架构并上线新站',
    kind: 'do',
    executor: 'agent',
    assignee: 'antigravity',
    review_policy: 'direct',
    done_when: '完成全站架构重构后直接上线新站',
  }, { by: 'landun', proposedBy: 'landun', autoOpen: true, now });
  assert.equal(tMajor.status, 'proposed');
  const dMajor = taskDispatch(tMajor, { now });
  assert.equal(dMajor.approval_tier, 'owner');
  assert.equal(dMajor.assignee, 'owner');
  assert.deepEqual(dMajor.allowed_actions, []);
  assert.throws(() => dispatchTask(tMajor.id, 'escalate', {
    actor: 'huangdou', opKey: 'v6-esc-major', reason: '尝试升级重大决定', now,
  }), /须交站长审批/);

  const tResearchNew = createTask({
    title: '仅研究新站候选词，不上线',
    project: 'Alpha Calc',
    kind: 'research',
    executor: 'agent',
    done_when: '仅做调研评估，不上线新站',
  }, { by: 'dun', now });
  assert.equal(taskDispatch(tResearchNew, { now }).approval_tier, 'peer');

  // 4. proposed 普通团队单：排除提出人和执行人，路由给独立同伴，支持升级给 Antigravity
  const tPeerProp = createTask({
    title: '产品定位页调研与文案建议',
    project: 'Alpha Calc',
    kind: 'check',
    executor: 'agent',
    assignee: 'antigravity',
    proposed_by: 'landun',
    status: 'proposed',
    review_policy: 'release',
    done_when: '实测产品并出建议，不改站，发布另行批准。',
  }, { by: 'landun', now });
  const dPeerProp = taskDispatch(tPeerProp, { now });
  assert.equal(dPeerProp.owner_assignee, 'antigravity');
  assert.equal(dPeerProp.assignee, 'huangdou');
  assert.equal(dPeerProp.approval_tier, 'peer');
  assert.deepEqual(dPeerProp.allowed_actions, ['approve_followup', 'reject_followup']);
  // Antigravity 是执行人，不能升级给自己自批
  assert.throws(() => dispatchTask(tPeerProp.id, 'escalate', {
    actor: 'huangdou', opKey: 'v6-esc-agy-self', reason: '有分歧需要升级', now,
  }), /不能升级给 Antigravity 自批/);

  // 4b. 已由站长批准的重大决定允许进入执行队列；后加补充备注不改变风险等级；混合句中修改配置并发布必须判为 release
  assert.throws(() => approveTask(tMajor.id, { by: '我', reason: '站长确认启动新站', now }));
  const tMajorApproved = approveTask(tMajor.id, { ownerAction: true, reason: '站长确认启动新站', now });
  assert.equal(tMajorApproved.status, 'open');
  assert.equal(taskDispatch(tMajorApproved, { now }).state, 'ready');
  assert.equal(taskDispatch(tMajorApproved, { now }).owner_assignee, 'antigravity');

  const tReadonlyWithNote = createTask({
    title: '只读核对首页文案',
    project: 'Alpha Calc',
    kind: 'check',
    executor: 'agent',
    assignee: 'huangdou',
    context: '只做文案只读核查。\n\n<!-- jr-agent-mcp:proposal:k1:abc -->\n\n蓝墩儿 补充：后续可能考虑上线新站或付款推广',
    done_when: '产出核对表，不改站',
  }, { by: 'huangdou', now });
  assert.equal(taskDispatch(tReadonlyWithNote, { now }).approval_tier, 'peer');
  assert.equal(taskDispatch(tReadonlyWithNote, { now }).state, 'ready');

  const tMixedRelease = createTask({
    title: '排查并发布修复',
    project: 'Alpha Calc',
    kind: 'do',
    executor: 'agent',
    assignee: 'landun',
    review_policy: 'direct',
    done_when: '先只读核对，然后修改配置并发布上线',
  }, { by: 'landun', now });
  assert.equal(taskDispatch(tMixedRelease, { now }).review_policy, 'release');

  // 5. 三人单可升级给 Antigravity，且批准后清理 escalation
  const tEscProp = createTask({
    title: '文案口径争议提案',
    project: 'Alpha Calc',
    kind: 'check',
    executor: 'agent',
    assignee: 'huangdou',
    proposed_by: 'landun',
    status: 'proposed',
    done_when: '确定是否保留旧说明文案',
  }, { by: 'landun', now });
  const dEscInit = taskDispatch(tEscProp, { now });
  assert.equal(dEscInit.assignee, 'dun');
  const escOut = dispatchTask(tEscProp.id, 'escalate', {
    actor: 'dun', opKey: 'v6-esc-ok', reason: '三人对口径有分歧，交 Antigravity 裁决', now,
  });
  assert.equal(escOut.dispatch.approval_tier, 'escalated');
  assert.equal(escOut.dispatch.assignee, 'antigravity');
  assert.equal(escOut.dispatch.escalated, true);
  assert.deepEqual(escOut.dispatch.allowed_actions, ['approve_followup', 'reject_followup']);
  const approved = approveTask(tEscProp.id, { guard: t => assert.equal(taskDispatch(t).approver, 'antigravity'), by: 'antigravity', reason: '保留旧口径并补注说明', now });
  assert.equal(approved.escalation, undefined);
  assert.equal(approved.status, 'open');

  // 6. maybe_done 验收单也可升级给 Antigravity，退回后清理 escalation
  const tRevEsc = createTask({
    title: '线上文案小改验收',
    project: 'Alpha Calc',
    kind: 'check',
    executor: 'agent',
    assignee: 'landun',
    review_policy: 'release',
    done_when: '核对线上文案与截图一致',
  }, { by: 'landun', now });
  const cr = dispatchTask(tRevEsc.id, 'claim', { actor: 'landun', opKey: 'v6-rev-claim', now });
  const mr = dispatchTask(tRevEsc.id, 'complete', {
    actor: 'landun', opKey: 'v6-rev-done', claimId: cr.dispatch.claim_id,
    evidence: '已提交线上截图与文案核对记录', now,
  });
  const revEsc = dispatchTask(tRevEsc.id, 'escalate', {
    actor: 'huangdou', opKey: 'v6-rev-esc', reviewId: mr.dispatch.review_id,
    reason: '边界情况不确定，请 Antigravity 复核', now,
  });
  assert.equal(revEsc.dispatch.reviewer, 'antigravity');
  assert.equal(revEsc.dispatch.assignee, 'antigravity');
  const revRet = dispatchTask(tRevEsc.id, 'return', {
    actor: 'antigravity', opKey: 'v6-rev-ret', reviewId: mr.dispatch.review_id,
    reason: '需要补齐窄屏截图对比', now,
  });
  assert.equal(revRet.task.escalation, undefined);
  assert.equal(revRet.dispatch.state, 'ready');
});

test('v7 发布前评审闭环：两位 Muse 发布改动须先经 Dot(dun) 评审通过后再由原 Muse 发布', () => {
  const now = new Date('2026-12-20T10:00:00Z');

  // 1. 截断真实 [dot-op:...] marker，不让后加备注误判为站长操作
  const tMarker = createTask({
    title: '核查免费收录候选',
    project: 'Alpha Calc',
    kind: 'check',
    executor: 'agent',
    assignee: 'landun',
    context: '仅做免费队列调研。\n\n[dot-op:0123456789abcdef0123456789abcdef:fedcba9876543210fedcba9876543210]\n\n黄豆儿 补充：以后如有需要再考虑付费档或授权',
    done_when: '记录免费候选结论，不提交不发邮件',
  }, { by: 'landun', now });
  const dMarker = taskDispatch(tMarker, { now });
  assert.equal(dMarker.approval_tier, 'peer');
  assert.equal(dMarker.owner_assignee, 'landun');
  assert.equal(dMarker.publish_required, false);

  // 2. 两位 Muse 涉及实际发布的任务自动进入 publish_required 闸门，过闸前禁止 complete / handoff
  const tPub = createTask({
    title: '修改定价页说明并正式发布上线',
    project: 'Alpha Calc',
    kind: 'do',
    executor: 'agent',
    assignee: 'huangdou',
    publish_required: true,
    done_when: '修改并发布上线，核验线上版本与 URL',
  }, { by: 'huangdou', now });
  assert.equal(taskDispatch(tPub, { now }).publish_required, true);

  const clm1 = dispatchTask(tPub.id, 'claim', { actor: 'huangdou', opKey: 'v7-clm-1', now });
  assert.equal(clm1.dispatch.allowed_actions.includes('complete'), false);
  assert.equal(clm1.dispatch.allowed_actions.includes('submit_for_review'), true);
  assert.throws(() => dispatchTask(tPub.id, 'complete', {
    actor: 'huangdou', opKey: 'v7-bypass-1', claimId: clm1.dispatch.claim_id,
    evidence: '试图跳过 Dot 评审直接关单', now,
  }), /Dot 评审/);
  assert.throws(() => dispatchTask(tPub.id, 'handoff', {
    actor: 'huangdou', opKey: 'v7-handoff-1', claimId: clm1.dispatch.claim_id,
    toAssignee: 'landun', reason: '想移交绕过', now,
  }), /不能通过 handoff/);

  // 3. 提交版本 v1-draft 给 Dot 评审
  const sub1 = dispatchTask(tPub.id, 'submit_for_review', {
    actor: 'huangdou', opKey: 'v7-sub-1', claimId: clm1.dispatch.claim_id,
    revision: 'v1-draft-abc', evidence: '草稿预览链接与回滚方案已备齐', now,
  });
  assert.equal(sub1.dispatch.state, 'publish_review');
  assert.equal(sub1.dispatch.assignee, 'dun');
  assert.equal(sub1.dispatch.owner_assignee, 'huangdou');
  assert.equal(sub1.dispatch.actionable, false);
  const revId1 = sub1.dispatch.publish_review_id;
  assert.ok(revId1?.startsWith('rev_'));

  // 非 Dot（其他 Muse 或 AGY）均不可代批或退回
  assert.throws(() => dispatchTask(tPub.id, 'approve_publish', {
    actor: 'landun', opKey: 'v7-bad-ld', reviewId: revId1, revision: 'v1-draft-abc',
    evidence: '蓝墩儿试图代批', now,
  }), /Dot（dun）/);
  assert.throws(() => dispatchTask(tPub.id, 'approve_publish', {
    actor: 'antigravity', opKey: 'v7-bad-agy', reviewId: revId1, revision: 'v1-draft-abc',
    evidence: 'AGY 试图代批', now,
  }), /Dot（dun）/);

  // Dot 退回修改（旧版）
  const ret1 = dispatchTask(tPub.id, 'return_publish', {
    actor: 'dun', opKey: 'v7-ret-1', reviewId: revId1, revision: 'v1-draft-abc',
    reason: '缺少移动端截图与回滚版本号', now,
  });
  assert.equal(ret1.dispatch.state, 'ready');
  assert.equal(ret1.dispatch.state_label, '待修改');
  assert.equal(ret1.dispatch.assignee, 'huangdou');

  // 4. 黄豆儿修改后重提 v2-draft（废弃旧 ID）
  const clm2 = dispatchTask(tPub.id, 'claim', { actor: 'huangdou', opKey: 'v7-clm-2', now });
  const sub2 = dispatchTask(tPub.id, 'submit_for_review', {
    actor: 'huangdou', opKey: 'v7-sub-2', claimId: clm2.dispatch.claim_id,
    revision: 'v2-draft-def', evidence: '已补齐移动端截图与回滚点 v22', now,
  });
  const revId2 = sub2.dispatch.publish_review_id;
  assert.notEqual(revId2, revId1);

  // 旧 ID 与不匹配 revision 必须被拒绝
  assert.throws(() => dispatchTask(tPub.id, 'approve_publish', {
    actor: 'dun', opKey: 'v7-old-id', reviewId: revId1, revision: 'v1-draft-abc',
    evidence: '旧评审单', now,
  }), /匹配的 review_id/);
  assert.throws(() => dispatchTask(tPub.id, 'approve_publish', {
    actor: 'dun', opKey: 'v7-bad-rev', reviewId: revId2, revision: 'v1-draft-abc',
    evidence: '版本不匹配', now,
  }), /revision/);

  // Dot 通过 v2-draft → 变为“待发布”但不关单
  const ok2 = dispatchTask(tPub.id, 'approve_publish', {
    actor: 'dun', opKey: 'v7-ok-2', reviewId: revId2, revision: 'v2-draft-def',
    evidence: '已核对草稿、截图与回滚点，准予黄豆儿发布', now,
  });
  assert.equal(ok2.task.status, 'open');
  assert.equal(ok2.dispatch.state, 'ready');
  assert.equal(ok2.dispatch.state_label, '待发布');
  assert.equal(ok2.dispatch.assignee, 'huangdou');

  // 5. 蓝墩儿不能替黄豆儿发布；黄豆儿不能用旧 revision 记录发布
  const clm3 = dispatchTask(tPub.id, 'claim', { actor: 'huangdou', opKey: 'v7-clm-3', now });
  assert.throws(() => dispatchTask(tPub.id, 'record_publish', {
    actor: 'huangdou', opKey: 'v7-pub-badrev', claimId: clm3.dispatch.claim_id,
    reviewId: revId2, revision: 'v1-draft-abc', evidence: 'https://example.com v23 已上线', now,
  }), /不一致/);
  const pubOk = dispatchTask(tPub.id, 'record_publish', {
    actor: 'huangdou', opKey: 'v7-pub-ok', claimId: clm3.dispatch.claim_id,
    reviewId: revId2, revision: 'v2-draft-def', evidence: 'https://example.com v23 已上线并核验 HTTP 200', now,
  });
  assert.equal(pubOk.dispatch.publish_stage, 'published');
  assert.equal(pubOk.dispatch.state, 'maybe_done');
  assert.equal(pubOk.dispatch.assignee, 'landun');

  // 6. “发布后复查 / 仅调研”不能误触发发布前评审闸门
  const tObserve = createTask({
    title: '发布后复查 /about 曝光与 CTR',
    project: 'Alpha Calc',
    kind: 'check',
    executor: 'agent',
    assignee: 'huangdou',
    done_when: '发布后观察 7 天数据，不改站',
  }, { by: 'huangdou', now });
  assert.equal(taskDispatch(tObserve, { now }).publish_required, false);
});

test('v8 站长名下未结任务默认委派给 Dun 跟进，同时保留真实人工锁与独立验收', () => {
  const now = new Date('2026-12-20T18:50:00+08:00');

  // 1. 普通已批准、无硬人工风险的旧 owner 卡：委派 Dun，可正常领取并固化 assignee=dun
  const tOrdinary = createTask({
    title: '整理两站只读核对表',
    project: 'Alpha Calc',
    kind: 'check',
    executor: 'agent',
    assignee: 'owner',
    done_when: '产出只读核对表，不改站',
  }, { by: 'landun', now });
  const dOrd = taskDispatch(tOrdinary, { now });
  assert.equal(dOrd.assignee, 'dun');
  assert.equal(dOrd.owner_assignee, 'dun');
  assert.equal(dOrd.delegated_from_owner, true);
  assert.equal(dOrd.blocked_by, null);
  assert.equal(dOrd.state, 'ready');
  assert.equal(dOrd.actionable, true);
  // 非 Dun 不能抢领
  assert.throws(() => dispatchTask(tOrdinary.id, 'claim', {
    actor: 'huangdou', opKey: 'v8-claim-bad', now,
  }), /无权领取/);
  const clm = dispatchTask(tOrdinary.id, 'claim', {
    actor: 'dun', opKey: 'v8-claim-dun', now,
  });
  assert.equal(clm.task.assignee, 'dun');
  assert.equal(clm.dispatch.state, 'claimed');
  const rev = dispatchTask(tOrdinary.id, 'review', {
    actor: 'dun', opKey: 'v8-rev-dun', claimId: clm.dispatch.claim_id,
    evidence: '已整理只读核对表，未改站', now,
  });
  assert.equal(rev.dispatch.state, 'maybe_done');
  assert.equal(rev.dispatch.reviewer, 'huangdou', '首条日志署名 landun 必须回避');
  assert.throws(() => dispatchTask(tOrdinary.id, 'accept', {
    actor: 'landun', opKey: 'v8-author-accept', reviewId: rev.dispatch.review_id,
    evidence: '尝试验收本人建卡', now,
  }), /无权/);
  assert.throws(() => dispatchTask(tOrdinary.id, 'accept', {
    actor: 'dun', opKey: 'v8-self-accept', reviewId: rev.dispatch.review_id,
    evidence: '尝试自验', now,
  }), /不能自己验收/);

  // 2. 显式 blocked_by=owner 的任务：跟进人为 Dun，但仍保留人工锁、不可领取
  const tLocked = createTask({
    title: '站点账号二次确认',
    project: 'Alpha Calc',
    kind: 'do',
    executor: 'agent',
    assignee: 'owner',
    blocked_by: 'owner',
    done_when: '完成二次确认后交回',
  }, { by: 'landun', now });
  const dLocked = taskDispatch(tLocked, { now });
  assert.equal(dLocked.assignee, 'dun');
  assert.equal(dLocked.blocked_by, 'owner');
  assert.equal(dLocked.block_code, 'explicit_owner_lock');
  assert.equal(dLocked.state, 'manual');
  assert.equal(dLocked.actionable, false);
  assert.deepEqual(dLocked.allowed_actions, []);
  assert.throws(() => dispatchTask(tLocked.id, 'claim', {
    actor: 'dun', opKey: 'v8-claim-locked', now,
  }), /不可领取/);

  // 3. setTask 不能把未完成的 Muse 发布评审任务改派走
  const tPub = createTask({
    title: '修改页脚文案并正式发布',
    project: 'Alpha Calc',
    kind: 'do',
    executor: 'agent',
    assignee: 'huangdou',
    publish_required: true,
    done_when: '修改并发布上线',
  }, { by: 'huangdou', now });
  const cPub = dispatchTask(tPub.id, 'claim', { actor: 'huangdou', opKey: 'v8-pub-clm', now });
  dispatchTask(tPub.id, 'submit_for_review', {
    actor: 'huangdou', opKey: 'v8-pub-sub', claimId: cPub.dispatch.claim_id,
    revision: 'v1-footer', evidence: '草稿截图与回滚点已备齐', now,
  });
  assert.throws(() => setTask(tPub.id, { assignee: 'dun' }, { by: '我', now }), /发布评审流程已绑定原 Muse/);
});

test('v9 三类无害调研短语不再误判 owner_operation，且保留 Dun 委派与真实授权拦截', () => {
  const now = new Date('2026-12-20T20:00:00+08:00');

  // 1. 停止条件：“或涉及付费/私有路径时停止” → 无显式 assignee，保留 Dun 委派且可领取
  const tStopPaid = createTask({
    title: '[经验待转录] AI 搜索与训练爬虫分离',
    project: 'Alpha Calc',
    kind: 'check',
    executor: 'agent',
    context: '停止条件：robots已正确放行搜索bot、或站方明确不要AI搜索曝光、或涉及付费/私有路径时停止，不为显式Allow而改文件。\n\n[dot-op:11111111111111111111111111111111:22222222222222222222222222222222]\n\n黄豆儿 补充：以后如有需要再付款推广',
    done_when: '产出只读审计表，不直接改站；变更后至少等24h再验。',
  }, { by: 'landun', now });
  const d1 = taskDispatch(tStopPaid, { now });
  assert.equal(d1.assignee, 'dun');
  assert.equal(d1.delegated_from_owner, true);
  assert.equal(d1.state, 'ready');
  assert.equal(d1.block_code, null);
  assert.equal(d1.blocked_by, null);
  assert.equal(d1.actionable, true);
  assert.deepEqual(d1.allowed_actions, ['claim']);
  const c1 = dispatchTask(tStopPaid.id, 'claim', { actor: 'dun', opKey: 'v9-c1', now });
  assert.equal(c1.task.assignee, 'dun');
  const r1 = dispatchTask(tStopPaid.id, 'review', {
    actor: 'dun', opKey: 'v9-r1', claimId: c1.dispatch.claim_id,
    evidence: '已整理只读审计结论，未改站', now,
  });
  assert.equal(r1.dispatch.state, 'maybe_done');
  assert.equal(r1.dispatch.reviewer, 'huangdou', '旧卡无结构化提案人，排除首条署名 landun 和执行人 dun');

  // 2. 禁止购买加速档：“付费加速档严禁购买” → 无显式 assignee，保留 Dun 委派且可领取
  const tNoFast = createTask({
    title: '同行外链候选：免费目录收录评估',
    project: 'Alpha Calc',
    kind: 'check',
    executor: 'agent',
    context: 'Basic listing免费、人工审核;免费通道为邮件表单,付费加速档严禁购买;投前须再查。\n\n[dot-op:33333333333333333333333333333333:44444444444444444444444444444444]',
    done_when: '只走免费队列评估(定价必选Freemium)，不买付费档；需发邮件则另行批准。',
  }, { by: 'landun', now });
  const d2 = taskDispatch(tNoFast, { now });
  assert.equal(d2.assignee, 'dun');
  assert.equal(d2.delegated_from_owner, true);
  assert.equal(d2.state, 'ready');
  assert.equal(d2.block_code, null);
  assert.equal(d2.blocked_by, null);
  assert.equal(d2.actionable, true);
  assert.deepEqual(d2.allowed_actions, ['claim']);

  // 3. 竞品价格/许可对比语境：“无终身授权” + “产品名一次性授权、” → 保留原负责人 huangdou 与 release 政策
  const tComp = createTask({
    title: '竞品替代词：credits 对比页',
    project: 'Alpha Calc',
    kind: 'check',
    executor: 'agent',
    assignee: 'huangdou',
    wait_kind: 'none',
    review_policy: 'release',
    context: '竞品免费demo仅20秒且只出PDF、订阅tickets按月重置不累积、无终身授权,大量alternative页面承接此需求。替代:ExamplePitch(免费开源)、ScorePro一次性授权、ToolCard礼品卡票包。\n\n[dot-op:55555555555555555555555555555555:66666666666666666666666666666666]',
    done_when: '对比数据逐项以官网实际为准并标注核查日期，不改TDH，发布另行批准。',
  }, { by: 'landun', now });
  const d3 = taskDispatch(tComp, { now });
  assert.equal(d3.assignee, 'huangdou');
  assert.equal(d3.review_policy, 'release');
  assert.equal(d3.state, 'ready');
  assert.equal(d3.block_code, null);
  assert.equal(d3.blocked_by, null);
  assert.equal(d3.actionable, true);
  assert.deepEqual(d3.allowed_actions, ['claim']);
  // release 政策下 complete 仍进 maybe_done 待独立同伴验收，不能直接关单
  const c3 = dispatchTask(tComp.id, 'claim', { actor: 'huangdou', opKey: 'v9-c3', now });
  const r3 = dispatchTask(tComp.id, 'complete', {
    actor: 'huangdou', opKey: 'v9-done3', claimId: c3.dispatch.claim_id,
    evidence: '已按最新官网核查并中立修正对比草案，未发布', now,
  });
  assert.equal(r3.dispatch.state, 'maybe_done');
  assert.equal(r3.dispatch.reviewer, 'dun', '首条署名 landun 和执行人 huangdou 不可验收');

  // 4. 真实授权/付款操作仍必须严格拦截
  const tRealAuth = createTask({
    title: '竞品对比并开通工具权限',
    project: 'Alpha Calc',
    kind: 'check',
    executor: 'agent',
    context: '竞品替代对比：需要订阅与免费方案核查。请完成一次性授权登录并授权支付。',
    done_when: '完成授权后回报',
  }, { by: 'landun', now });
  const dRealAuth = taskDispatch(tRealAuth, { now });
  assert.equal(dRealAuth.state, 'manual');
  assert.equal(dRealAuth.block_code, 'owner_operation');
  assert.equal(dRealAuth.actionable, false);
  assert.deepEqual(dRealAuth.allowed_actions, []);

  // 5. manual 状态默认 next_action 不得提示“按完成标准执行”
  assert.ok(!/按完成标准执行/.test(dRealAuth.next_action));
});

test('v10 推断不再持久化为显式人工锁，且支持站长受控纠错历史误判提案转同伴复核', () => {
  const now = new Date('2026-12-21T10:15:00+08:00');

  // 1. 匿名复现：新提案含第三方付费 Featured/Spotlight 严禁购买 + 浏览无需账号 → 不落盘 owner_required，蓝提黄批 Dun 负责
  const pClean = proposeTask({
    title: '同行外链候选：免费目录收录评估',
    kind: 'check',
    executor: 'agent',
    review_policy: 'release',
    context: '核对：Submit 免费提交、编辑审核后上线，浏览无需账号；站内有付费Featured/Spotlight位，严禁购买，只走免费队列。\n\n[dot-op:77777777777777777777777777777777:88888888888888888888888888888888]\n\n黄豆儿 补充：此前站长已完成 Google 登录，本次先查重。',
    done_when: '复核后决定是否免费提交；不买付费位、不互链；提交后记录 listing URL/状态/rel。',
  }, { by: 'landun', proposedBy: 'landun', now });
  const reloaded = readTask(pClean.id);
  assert.equal(reloaded.owner_required, undefined);
  assert.equal(reloaded.owner_required_source, undefined);
  const dClean = taskDispatch(reloaded, { now });
  assert.equal(dClean.state, 'proposed');
  assert.equal(dClean.owner_assignee, 'dun');
  assert.equal(dClean.delegated_from_owner, true);
  assert.equal(dClean.approval_tier, 'peer');
  assert.equal(dClean.approver, 'huangdou');
  assert.deepEqual(dClean.allowed_actions, ['approve_followup', 'reject_followup', 'escalate']);
  const approved = approveTask(pClean.id, { guard: t => assert.equal(taskDispatch(t).approver, 'huangdou'), by: 'huangdou', reason: '独立同伴批准先只读查重', now });
  const dApproved = taskDispatch(approved, { now });
  assert.equal(dApproved.state, 'ready');
  assert.equal(dApproved.assignee, 'dun');
  assert.equal(dApproved.actionable, true);

  // 2. 同句后段含真实正向付款/Google 登录/凭据仍必须拦在站长层
  const pMixed = proposeTask({
    title: '同行外链候选：需本人登录',
    kind: 'check',
    executor: 'agent',
    review_policy: 'release',
    context: '站内有付费Featured/Spotlight位，严禁购买，只走免费队列；但表单必须完成 Google 登录并付款 $10。',
    done_when: '完成后记录回执',
  }, { by: 'landun', proposedBy: 'landun', now });
  const dMixed = taskDispatch(readTask(pMixed.id), { now });
  assert.equal(dMixed.approval_tier, 'owner');
  assert.equal(dMixed.approver, 'owner');
  assert.equal(readTask(pMixed.id).owner_required, undefined); // 推断不落盘为显式锁

  // 3. 显式 blocked_by=owner 或 owner_required_source=explicit 永不允许转同伴复核
  const pExplicit = proposeTask({
    title: '同行外链候选：人工指定锁定',
    kind: 'check',
    executor: 'agent',
    review_policy: 'release',
    owner_required: true,
    context: '站内有付费Featured/Spotlight位，严禁购买，只走免费队列。',
    done_when: '仅只读核查',
  }, { by: 'landun', proposedBy: 'landun', now });
  assert.equal(readTask(pExplicit.id).owner_required_source, 'explicit');
  assert.equal(canConvertLegacyOwnerProposalToPeer(readTask(pExplicit.id)), false);
  assert.throws(() => convertProposalToPeer(pExplicit.id, { by: '我', now }), /不符合/);

  // 4. 历史遗留误判（有 owner_required: true 但无 owner_required_source）：确认前仍拦，管理员显式纠错后转同伴且留痕
  const pLegacy = createTask({
    title: '同行外链候选：历史遗留误判',
    kind: 'check',
    executor: 'agent',
    status: 'proposed',
    proposed_by: 'landun',
    review_policy: 'release',
    owner_required: true,
    context: '核对：Submit 免费提交、编辑审核后上线，浏览无需账号；站内有付费Featured/Spotlight位，严禁购买，只走免费队列。',
    done_when: '原完成标准：交次日免费提交并记录 URL',
  }, { by: 'landun', now });
  assert.equal(taskDispatch(pLegacy, { now }).approval_tier, 'owner');
  assert.equal(canConvertLegacyOwnerProposalToPeer(pLegacy), true);
  // 防陈旧校验
  assert.throws(() => convertProposalToPeer(pLegacy.id, { by: '我', expectUpdatedAt: '2020-01-01T00:00:00+08:00', now }), /已被修改/);
  // 新完成标准若仍包含真实付款则拒绝
  assert.throws(() => convertProposalToPeer(pLegacy.id, {
    by: '我', expectUpdatedAt: pLegacy.updated_at, doneWhen: '付款购买 Featured 席位', now,
  }), /仍包含/);
  // 合法纠错：清除遗留误判锁、留痕原完成标准、转为同伴审批（不直接批准）
  const converted = convertProposalToPeer(pLegacy.id, {
    by: '我',
    expectUpdatedAt: pLegacy.updated_at,
    doneWhen: '仅只读核对既往提交与公开收录状态，禁止重投、登录、发信、付费、互链。',
    reason: '原正文系禁止购买付费位的否定说明',
    now,
  });
  assert.equal(converted.status, 'proposed');
  assert.equal(converted.owner_required, undefined);
  assert.ok(converted.context.includes('站长纠错前完成标准：原完成标准：交次日免费提交并记录 URL'));
  const dConv = taskDispatch(converted, { now });
  assert.equal(dConv.approval_tier, 'peer');
  assert.equal(dConv.approver, 'huangdou');
  assert.equal(dConv.owner_assignee, 'dun');
  // 二次提交拒绝
  assert.throws(() => convertProposalToPeer(pLegacy.id, { by: '我', now }), /不符合/);
});

test('v11 分析性付费对象/否定买链/条件后续提案不误锁站长，到期 manual_wait 自动解封，只读清单不误触发发布闸门', () => {
  const now = new Date('2026-12-26T21:30:00+08:00');

  // 1. 分析性“付费墙/付费需求/不真实付款/付费下载入口”不再误判 owner_operation
  const tPaywall = proposeTask({
    title: '[产品QA] frostpost付费墙曝光与seal失败复核',
    kind: 'check',
    executor: 'agent',
    assignee: 'landun',
    context: '核查付费墙查看事件为0、POP付费需求与付费下载入口展示是否清晰，不真实付款，无改站/发布/真实付款。',
    done_when: '产出只读结论与单变量建议，无改站/发布/真实付款。',
  }, { by: 'huangdou', proposedBy: 'huangdou', now });
  const dPaywall = taskDispatch(readTask(tPaywall.id), { now });
  assert.equal(dPaywall.approval_tier, 'peer');
  assert.equal(dPaywall.block_code, null);
  assert.equal(dPaywall.blocked_by, null);

  // 2. “严禁付费买链”“不选付费位”“免费无登录”不再残留买链/付费误判
  const tDirs = proposeTask({
    title: '[GFS上线清单] 导航站外链核查与dirs收口',
    kind: 'check',
    executor: 'agent',
    assignee: 'landun',
    context: '只走免费无登录表单，不选付费位，严禁付费买链，不互链。',
    done_when: '输出外链现状表与免费目录候选清单（严禁付费买链），列明需站长确认的发布/打勾项。',
  }, { by: 'antigravity', proposedBy: 'antigravity', now });
  const dDirs = taskDispatch(readTask(tDirs.id), { now });
  assert.equal(dDirs.approval_tier, 'peer');
  assert.equal(dDirs.publish_required, false);

  // 3. 条件性后续提案（“若连续曝光<10再提案(需站长账号截图或授权)”）不锁当前只读复测
  const tCond = proposeTask({
    title: '[流量异动] longrest GSC展示近零只读复测',
    kind: 'check',
    executor: 'agent',
    assignee: 'huangdou',
    done_when: '只读复测并横向对照；若连续结算日曝光仍<10，再提案GSC索引只读深挖(需站长账号截图或授权)。无改站/发布/TDH/AdSense。',
  }, { by: 'huangdou', proposedBy: 'huangdou', now });
  const dCond = taskDispatch(readTask(tCond.id), { now });
  assert.equal(dCond.approval_tier, 'peer');

  // 4. wait_kind=manual 且已过 next_check_at（且无 blocked_by=owner / status=blocked）自动恢复可执行
  const tManualDue = createTask({
    title: '同行外链候选：GameHub 免费收录复核',
    project: 'Alpha Calc',
    kind: 'check',
    executor: 'agent',
    assignee: 'landun',
    wait_kind: 'manual',
    next_check_at: '2026-12-26T03:10:00+08:00',
    done_when: '站内查重后走免费队列提交并记录 URL',
  }, { by: 'landun', now });
  const dManualDue = taskDispatch(tManualDue, { now });
  assert.equal(dManualDue.state, 'ready');
  assert.equal(dManualDue.actionable, true);
  assert.equal(dManualDue.block_code, null);

  // 未到期的 manual_wait 或显式 blocked_by=owner 仍保持阻塞
  const tManualFuture = createTask({
    title: '同行外链候选：未到复核时间',
    project: 'Alpha Calc',
    kind: 'check',
    executor: 'agent',
    assignee: 'landun',
    wait_kind: 'manual',
    next_check_at: '2026-12-27T03:10:00+08:00',
    done_when: '到点复核',
  }, { by: 'landun', now });
  assert.equal(taskDispatch(tManualFuture, { now }).state, 'manual');

  // 5. setTask 支持管理员清除历史 owner_required 与误挂 pending publish_review
  const tStuck = createTask({
    title: '[GFS上线清单] jepa.click GEO调研',
    project: 'Alpha Calc',
    kind: 'check',
    executor: 'agent',
    assignee: 'huangdou',
    owner_required: true,
    publish_required: true,
    done_when: '输出 GEO 调研报告并列明需站长确认的发布/打勾项',
  }, { by: 'antigravity', now });
  assert.throws(() => setTask(tStuck.id, { owner_required: false, publish_required: false }, { by: '我', now }));
  const cleaned = setTask(tStuck.id, { owner_required: false, publish_required: false }, { ownerAction: true, now });
  assert.equal(cleaned.owner_required, undefined);
  assert.equal(cleaned.publish_required, false);
  const dCleaned = taskDispatch(cleaned, { now });
  assert.equal(dCleaned.state, 'ready');
  assert.equal(dCleaned.publish_required, false);

  // 6. 实测线上漏网之鱼：严禁…付款、漏斗指标(注册/付款、→付款0、付费价值/边界)、禁改代码/发布/付款、AdSense cookie、不构成发布授权、付费Featured不买
  for (const [label, ctx] of [
    ['严禁列表含限制词', '只读重构设计任务（严禁改站、建草稿、发布、提交索引、301/410、付款或发外链）。'],
    ['漏斗转化分析', '漏斗观察:卡在付费墙→注册/付款;300DPI PDF输出0→付款0。印刷付费价值未被触发，诊断免费/付费边界。'],
    ['禁斜杠列表', '禁改代码/发布/付款,修复另走Dot评审。'],
    ['AdSense隐私说明', '实测/privacy-policy 200含AdSense cookie与opt-out说明。'],
    ['不构成发布边界', '本卡不构成发布授权;不改TDH/AdSense。'],
    ['后缀不买说明', '免费提交(付费Featured不买);付费即时发布不买;可选付费赞助位严禁购买;其listing为付费。'],
  ]) {
    const c = proposeTask({
      title: `回归测试：${label}`,
      kind: 'check',
      executor: 'agent',
      assignee: 'landun',
      context: ctx,
      done_when: '产出只读结论，不改站。',
    }, { by: 'huangdou', proposedBy: 'huangdou', now });
    const d = taskDispatch(readTask(c.id), { now });
    assert.equal(d.approval_tier, 'peer', `${label} 不应误锁站长审批`);
    assert.equal(d.block_code, null, `${label} 不应误判阻塞`);
  }
});

test.after(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});


test('发布评审先确定最终状态再算领取标签；普通决策独立互批，硬锁仅暂停', () => {
  const review = buildDispatch({
    status: 'open', assignee: 'huangdou', wait_kind: 'none',
    publish_review: { id: 'rev_000000000001', stage: 'pending', by: 'huangdou', revision: 'draft-1' },
  });
  assert.equal(review.state, 'publish_review');
  assert.equal(review.tag, null);
  assert.equal(review.actionable, false);
  assert.equal(review.tag_label, null);
  assert.deepEqual(review.allowed_actions, ['approve_publish', 'return_publish']);
  const proposal = buildDispatch({ status: 'proposed', kind: 'decide', title: '选择复核样本', proposed_by: 'huangdou', assignee: 'dun' });
  assert.equal(proposal.approval_tier, 'peer');
  assert.equal(proposal.next_actor, 'landun');
  assert.doesNotMatch(proposal.next_action, /站长/);
  const locked = buildDispatch({ status: 'proposed', title: '付款', proposed_by: 'huangdou', assignee: 'landun' });
  assert.equal(locked.approval_tier, 'owner');
  assert.deepEqual(locked.allowed_actions, []);
  assert.match(locked.next_action, /暂停|跳过/);
});

test('独立退回补证刷新验收版本、保留历史；连续两次退回暂停，重试不累计', () => {
  const now = new Date('2026-12-26T05:00:00Z');
  const t = createTask({ title: '核验样本', executor: 'agent', assignee: 'landun', proposed_by: 'dun', status: 'proposed', review_policy: 'release' });
  approveTask(t.id, { guard: row => assert.equal(taskDispatch(row).approver, 'huangdou'), by: 'huangdou', reason: '已核对原提案条件', now });
  const submit = (n) => {
    const claim = dispatchTask(t.id, 'claim', { actor: 'landun', opKey: `proof-claim-${n}`, now });
    return dispatchTask(t.id, 'complete', { actor: 'landun', claimId: claim.dispatch.claim_id, opKey: `proof-send-${n}`, evidence: `核验样本第${n}版`, now });
  };
  const first = submit(1);
  const returned = { actor: 'huangdou', opKey: 'proof-return-1', reviewId: first.dispatch.review_id, reason: '缺少小屏证据', now };
  const back = dispatchTask(t.id, 'return', returned);
  assert.equal(back.dispatch.state, 'ready');
  assert.equal(back.dispatch.assignee, 'landun');
  assert.equal(dispatchTask(t.id, 'return', returned).duplicate, true);
  const second = submit(2);
  assert.notEqual(first.dispatch.review_id, second.dispatch.review_id);
  assert.throws(() => dispatchTask(t.id, 'accept', { ...returned, opKey: 'proof-accept-old', evidence: '验证旧证据' }), /review_id/);
  const paused = dispatchTask(t.id, 'return', { ...returned, opKey: 'proof-return-2', reviewId: second.dispatch.review_id, reason: '仍缺少小屏证据' });
  assert.equal(paused.task.status, 'blocked');
  assert.equal(paused.dispatch.actionable, false);
  assert.deepEqual(paused.dispatch.allowed_actions, []);
  assert.match(paused.dispatch.next_action, /暂停/);
  assert.equal(paused.task.done_at, undefined);
  assert.throws(() => dispatchTask(t.id, 'claim', { actor: 'landun', opKey: 'proof-again', now }), /不可领取/);
  const history = readTask(t.id).review_history;
  assert.deepEqual(history.map(r => r.action), ['approve', 'return', 'return']);
  assert.equal(history[0].reason, '已核对原提案条件');
  assert.equal(history[1].review_id, first.dispatch.review_id);
  assert.equal(history[1].evidence, '核验样本第1版');
  assert.equal(history[1].reason, '缺少小屏证据');
  assert.equal(history[2].review_id, second.dispatch.review_id);
});

test('人工锁优先于活动租约和旧验收，收到回复不能解除人工锁', () => {
  const now = new Date('2026-12-26T05:00:00Z');
  const t = createTask({ title: '对照样本', executor: 'agent', assignee: 'huangdou', wait_kind: 'none' });
  const claim = dispatchTask(t.id, 'claim', { actor: 'huangdou', opKey: 'locked-claim', now });
  setTask(t.id, { owner_required: true }, { now });
  assert.deepEqual(taskDispatch(readTask(t.id), { now }).allowed_actions, []);
  assert.throws(() => dispatchTask(t.id, 'complete', { actor: 'huangdou', claimId: claim.dispatch.claim_id, opKey: 'locked-report', evidence: '旧租约交付', now }));
  const r = createTask({ title: '对照样本', executor: 'agent', assignee: 'landun', review_policy: 'release' });
  const c = dispatchTask(r.id, 'claim', { actor: 'landun', opKey: 'late-lock-claim', now });
  const review = dispatchTask(r.id, 'complete', { actor: 'landun', claimId: c.dispatch.claim_id, opKey: 'late-lock-submit', evidence: '本次对照样本', now });
  setTask(r.id, { blocked_by: 'owner' }, { now });
  assert.deepEqual(taskDispatch(readTask(r.id), { now }).allowed_actions, []);
  assert.throws(() => dispatchTask(r.id, 'accept', { actor: 'huangdou', reviewId: review.dispatch.review_id, opKey: 'late-lock-accept', evidence: '旧版核查结果', now }));
  const reply = recordReplyEvent(r.id, { evidence: '收到普通回复', now });
  assert.equal(reply.blocked_by, 'owner');
});

test('仅允许有效租约有限移交给其他同伴；不转站长、不回环、不重放', () => {
  const t = createTask({ title: '分析样本', executor: 'agent', assignee: 'dun', wait_kind: 'none' });
  const claim = actor => dispatchTask(t.id, 'claim', { actor, opKey: `handoff-${actor}` }).dispatch.claim_id;
  const transfer = (actor, claimId, toAssignee) => dispatchTask(t.id, 'handoff', {
    actor, claimId, toAssignee, opKey: `move-${actor}-${toAssignee}`, reason: '交给更匹配的同伴',
  });
  const c1 = claim('dun');
  assert.throws(() => transfer('dun', c1, 'owner'), /同伴|目标/);
  assert.throws(() => transfer('dun', c1, 'agent_111111111111'), /已注册/);
  const first = transfer('dun', c1, 'huangdou');
  assert.equal(first.dispatch.assignee, 'huangdou');
  assert.equal(transfer('dun', c1, 'huangdou').duplicate, true);
  const c2 = claim('huangdou');
  assert.throws(() => transfer('huangdou', c2, 'dun'), /回环/);
  transfer('huangdou', c2, 'landun');
  const c3 = claim('landun');
  assert.equal(taskDispatch(readTask(t.id)).allowed_actions.includes('handoff'), false);
  assert.throws(() => transfer('landun', c3, 'antigravity'), /上限/);
  assert.equal(readTask(t.id).handoff_history.length, 2);
  assert.equal(readTask(t.id).claimed_by, 'landun');
});

test('其他开工入口替换待验收证据后，旧 review_id 不能验收新证据', async () => {
  const { reviewTask } = await import('../src/tasks.mjs');
  const t = createTask({ title: '核实样本', executor: 'agent', assignee: 'huangdou', review_policy: 'release' });
  const claim = dispatchTask(t.id, 'claim', { actor: 'huangdou', opKey: 'replace-claim' });
  const old = dispatchTask(t.id, 'complete', { actor: 'huangdou', claimId: claim.dispatch.claim_id, opKey: 'replace-submit', evidence: '提交首版样本' });
  assert.throws(() => reviewTask(t.id, { by: 'huangdou', evidence: '改正后的完整样本' }));
  assert.equal(readTask(t.id).review_id, old.dispatch.review_id);
  dispatchTask(t.id, 'return', { actor: 'landun', reviewId: old.dispatch.review_id, opKey: 'replace-return', reason: '需要新增对照样本' });
  const retry = dispatchTask(t.id, 'claim', { actor: 'huangdou', opKey: 'replace-reclaim' });
  const latest = dispatchTask(t.id, 'review', { actor: 'huangdou', claimId: retry.dispatch.claim_id, opKey: 'replace-retry', evidence: '改正后的完整样本' }).task;
  assert.notEqual(taskDispatch(latest).review_id, old.dispatch.review_id);
  assert.throws(() => dispatchTask(t.id, 'accept', { actor: 'landun', reviewId: old.dispatch.review_id, opKey: 'accept-replaced', evidence: '核实旧版结果' }), /review_id/);
});

test('历史已批卡首次退回保存原审批人和理由；查看队列不迁改旧卡', async () => {
  const { updateTask } = await import('../src/tasks.mjs');
  const t = createTask({ title: '核对公开资料', executor: 'agent', assignee: 'dun', review_policy: 'release' });
  updateTask(t.id, x => Object.assign(x, { review_decision: 'approve', reviewed_by: 'huangdou', reviewed_at: '2026-12-01T10:00:00Z', review_reason: '原始审批理由' }));
  taskDispatch(readTask(t.id));
  assert.equal(readTask(t.id).review_history, undefined);
  const c = dispatchTask(t.id, 'claim', { actor: 'dun', opKey: 'legacy-review-claim' });
  const sent = dispatchTask(t.id, 'complete', { actor: 'dun', claimId: c.dispatch.claim_id, opKey: 'legacy-review-send', evidence: '已有公开资料' });
  const back = dispatchTask(t.id, 'return', { actor: 'landun', reviewId: sent.dispatch.review_id, opKey: 'legacy-review-return', reason: '补齐公开出处' });
  assert.equal(back.task.review_history[0].by, 'huangdou');
  assert.equal(back.task.review_history[0].reason, '原始审批理由');
  assert.equal(back.task.review_history[1].by, 'landun');
});

test('连续两次发布退回暂停，历史保留版本；不放宽 Dot 或原 Muse 绑定', () => {
  const t = createTask({ title: '正式发布文案', executor: 'agent', assignee: 'landun', publish_required: true });
  for (const n of [1, 2]) {
    const c = dispatchTask(t.id, 'claim', { actor: 'landun', opKey: `publish-bound-c${n}` });
    const sent = dispatchTask(t.id, 'submit_for_review', { actor: 'landun', opKey: `publish-bound-s${n}`, revision: `v${n}`, claimId: c.dispatch.claim_id, evidence: '截屏和回滚点' });
    const back = dispatchTask(t.id, 'return_publish', { actor: 'dun', opKey: `publish-bound-r${n}`, revision: `v${n}`, reviewId: sent.dispatch.publish_review_id, reason: '缺少公开出处' });
    assert.equal(back.dispatch.state, n === 1 ? 'ready' : 'blocked');
    assert.equal(back.dispatch.publish_owner, 'landun');
  }
  assert.deepEqual(readTask(t.id).review_history.map(r => r.revision), ['v1', 'v2']);
});


test('旧领取入口不跨越已派身份；待审、未到期和硬锁与最终调度一致', async () => {
  const { readiness, claimTask } = await import('../src/tasks.mjs');
  const now = new Date('2026-12-27T05:00:00Z');
  const t = createTask({ title: '抽查样本', assignee: 'dun', executor: 'agent', where: '本地', done_when: '留下核查说明' }, { now });
  for (const patch of [{ blocked_by: 'owner' }, { owner_required: true }, { wait_kind: 'data', next_check_at: '2030-01-01T00:00:00Z' },
    { publish_review: { stage: 'pending', revision: 'x1', id: 'rev_000000000001', by: 'landun' } }]) {
    const row = { ...t, ...patch };
    assert.equal(readiness(row, { now }).ready, taskDispatch(row, { now }).actionable);
  }
  assert.throws(() => claimTask(t.id, { by: 'landun', now }), /指派/);
  assert.equal(readTask(t.id).status, 'open');
});

test('经验回执绑定领取凭证和同一操作载荷；重放或异人不得改写', () => {
  const t = createTask({ title: '复核规则', executor: 'agent', assignee: 'huangdou' });
  const receive = { actor: 'huangdou', opKey: 'proof-book-claim', prepareLessons: () => ['proof-1'] };
  const c = dispatchTask(t.id, 'claim', receive);
  const retried = dispatchTask(t.id, 'claim', { ...receive, prepareLessons: () => ['proof-2'] });
  assert.deepEqual(retried.lessonRefs, ['proof-1']);
  const opts = { actor: 'huangdou', claimId: c.dispatch.claim_id, opKey: 'proof-book-complete', evidence: '真实完成证据', lessonFeedback: [{ lesson_id: 'L-0001', outcome: 'used' }] };
  const done = dispatchTask(t.id, 'complete', opts);
  assert.deepEqual(done.lessonRefs, ['proof-1']);
  assert.equal(dispatchTask(t.id, 'complete', opts).duplicate, true);
  assert.throws(() => dispatchTask(t.id, 'complete', { ...opts, lessonFeedback: [{ lesson_id: 'L-0002', outcome: 'used' }] }), /不同参数/);
  assert.throws(() => dispatchTask(t.id, 'complete', { ...opts, actor: 'landun' }), /不同参数/);
});


test('未发布的 Muse 任务：CLI、自动整理和历史 maybe_done 不得代替 Dot 评审和发布', async () => {
  const { applyTasks, confirmMaybe, reviewTask, updateTask } = await import('../src/tasks.mjs');
  const t = createTask({ title: '正式发布文案', executor: 'agent', assignee: 'landun', publish_required: true, wait_kind: 'none' });
  const c = dispatchTask(t.id, 'claim', { actor: 'landun', opKey: 'dot-required-claim' });
  const sub = dispatchTask(t.id, 'submit_for_review', { actor: 'landun', claimId: c.dispatch.claim_id, opKey: 'dot-required-send', evidence: '预览证据和回滚点', revision: 'draft-1' });
  const reviewId = sub.dispatch.publish_review_id;
  const invalid = 'rev_111111111111';
  for (const stage of ['pending', 'approved']) {
    assert.throws(() => reviewTask(t.id, { by: 'landun', evidence: '已完成所有工作' }), /Dot|发布/);
    for (const source of ['web', 'cli']) {
      const result = applyTasks({ id: '20261227-103030-abcd', source, text: '已完成所有工作' }, [{ action: 'done', ref: t.id, evidence: '已完成所有工作' }]);
      assert.deepEqual(result.maybe, []);
      assert.deepEqual(result.closed, []);
    }
    const mixed = updateTask(t.id, x => { x.maybe_done = { by: 'landun', evidence: '旧入口交验' }; x.review_id = invalid; });
    const d = taskDispatch(mixed);
    assert.equal(d.state, stage === 'pending' ? 'publish_review' : 'ready');
    assert.equal(d.review_id, null);
    assert.throws(() => confirmMaybe(t.id), /Dot|发布/);
    assert.throws(() => dispatchTask(t.id, 'accept', { actor: 'huangdou', opKey: `dot-accept-${stage}`, reviewId: invalid, evidence: '旧记录不足为凭' }));
    if (stage === 'pending') dispatchTask(t.id, 'approve_publish', { actor: 'dun', opKey: 'dot-authorized', reviewId, revision: 'draft-1', evidence: '预览和回滚点齐全' });
  }
  const again = dispatchTask(t.id, 'claim', { actor: 'landun', opKey: 'dot-required-again' });
  const done = dispatchTask(t.id, 'record_publish', { actor: 'landun', claimId: again.dispatch.claim_id, opKey: 'dot-required-published', reviewId, revision: 'draft-1', evidence: '版本与公开页面匹配' });
  assert.equal(done.dispatch.state, 'maybe_done');
  assert.notEqual(done.dispatch.review_id, invalid);
  assert.equal(dispatchTask(t.id, 'accept', { actor: 'huangdou', opKey: 'after-publish', reviewId: done.dispatch.review_id, evidence: '独立复核版本一致' }).task.status, 'done');
});

test('普通与发布两退暂停不能被任意回复恢复领取', () => {
  for (const publish of [false, true]) {
    const t = createTask({ title: '核对样本', executor: 'agent', assignee: 'landun', publish_required: publish, wait_kind: 'none' });
    for (const i of [1, 2]) {
      const cl = dispatchTask(t.id, 'claim', { actor: 'landun', opKey: `pause-claim-${i}` });
      const sub = dispatchTask(t.id, publish ? 'submit_for_review' : 'review', { actor: 'landun', claimId: cl.dispatch.claim_id, opKey: `pause-submit-${i}`, evidence: '样本和版本截图', revision: `v${i}` });
      dispatchTask(t.id, publish ? 'return_publish' : 'return', { actor: publish ? 'dun' : 'huangdou', opKey: `pause-return-${i}`, reviewId: publish ? sub.dispatch.publish_review_id : sub.dispatch.review_id, revision: `v${i}`, reason: '缺少对照样本' });
    }
    const original = readTask(t.id);
    recordReplyEvent(t.id, { evidence: '收到无关回复' });
    const paused = readTask(t.id);
    assert.equal(paused.status, 'blocked');
    assert.equal(paused.review_paused, true);
    assert.equal(paused.blocked_reason, original.blocked_reason);
    assert.equal(paused.wait_kind, original.wait_kind);
    assert.equal(paused.reply_at, undefined);
    assert.throws(() => dispatchTask(t.id, 'claim', { actor: 'landun', opKey: 'third-round' }), /不可领取/);
  }
});


test('能力分配：按本次交付路由，明确指定、原租约、发布人与人工锁不变', () => {
  const route = (title, extra = {}) => taskDispatch({ title, status: 'open', kind: 'check', executor: 'agent', ...extra });
  for (const [title, expected] of [
    ['流量数据分析', 'huangdou'], ['SEO 数据到期复测', 'huangdou'], ['GSC 索引异常诊断', 'huangdou'],
    ['手机端产品体验核查', 'landun'], ['同名变体与历史回执复检', 'landun'], ['外链候选复检，不新投', 'landun'],
    ['开发 SEO 数据采集脚本', 'antigravity'], ['外链工具技术核验', 'antigravity'],
    ['免费外链新投：仅免费目录', 'antigravity'], ['提交新外链到目录', 'antigravity'],
  ]) assert.equal(route(title).owner_assignee, expected, title);
  assert.equal(route('开发 SEO 脚本', { assignee: 'dun' }).owner_assignee, 'dun');
  assert.equal(route('开发 SEO 脚本', { status: 'claimed', claimed_by: 'huangdou', claim_id: 'clm_000000000001', claim_until: '2099-01-01T00:00:00Z' }).owner_assignee, 'huangdou');
  assert.equal(route('开发 SEO 脚本', { blocked_by: 'owner' }).state, 'manual');
  const release = route('开发 SEO 页面并发布上线');
  assert.equal(release.publish_required, true);
  assert.equal(release.publish_reviewer, 'dun');
});

test('只读报告不进发布队列；实际写入、显式要求和历史评审保持原闸门', () => {
  const report = { status: 'open', kind: 'check', title: '只读 SEO 诊断', assignee: 'huangdou',
    done_when: '输出评估报告，列出后续建议。', context: '本次仅交报告；后续发布需另行审批。上线前检查结果存档。' };
  for (const context of [report.context, '只读核验 v2 部署后数据', '只读复核修复版 v2，部署后检查线上状态', '只交诊断报告。发布另走审批。', '输出报告；记录上线时间与发布版本。', '仅做调研。提出上线建议，不实施。',
    '只读评估是否需要发布', '仅交报告，不涉及发布', '只读核验发布前后流量', '仅交复检报告；不涉及改站或发布', '只读复核，不做任何部署', '只读复查，后续如需发布须单独提案']) {
    const d = taskDispatch({ ...report, context });
    assert.equal(d.publish_required, false, context);
    assert.equal(d.review_policy, 'direct', context);
  }
  for (const context of ['只读诊断，然后正式发布', '只读诊断并上线', '输出报告；修改配置并部署', '先检查已发布版本，再发布新版本', '发布正式站点', 'deploy to production',
    '修改站点并发布后检查', '发布项目新版本', '只读复查；修改上线后复测', '修改后发布计划页', '不涉及其他改动，再发布当前版本',
    '请把修复版 v2 部署后检查线上状态', '修改首页，发布后检查', '修改配置。部署后核查服务', '将新页面上线后复盘', '请发布后检查线上状态']) {
    const d = taskDispatch({ ...report, context, publish_required: false, review_policy: 'direct' });
    assert.equal(d.publish_required, true, context);
    assert.equal(d.review_policy, 'release', context);
  }
  assert.equal(taskDispatch({ ...report, publish_required: true }).publish_required, true);
  assert.equal(taskDispatch({ ...report, review_policy: 'release' }).review_policy, 'release');
  const pending = { ...report, publish_required: true, publish_review: { by: 'huangdou', stage: 'pending', revision: 'v3', id: 'rev_000000000001' } };
  const d = taskDispatch(pending);
  assert.equal(d.state, 'publish_review');
  assert.equal(d.next_actor, 'dun');
  assert.equal(d.publish_revision, 'v3');
  assert.match(d.publish_review_warning, /人工复查/);
  assert.match(d.next_action, /人工复查/);
  assert.equal(taskDispatch({ ...pending, context: '必须部署正式变更。' }).publish_review_warning, null);
  const t = createTask(report);
  const lease = dispatchTask(t.id, 'claim', { actor: 'huangdou', opKey: 'report-claim' });
  const args = { actor: 'huangdou', claimId: lease.dispatch.claim_id, evidence: '仅交报告清单' };
  assert.throws(() => dispatchTask(t.id, 'submit_for_review', { ...args, opKey: 'report-submit', revision: 'v1' }), /只读/);
  assert.equal(dispatchTask(t.id, 'complete', { ...args, opKey: 'report-done' }).task.status, 'done');
});

test('历史升级目标 AGY 为提案人：改交有权限的独立同伴，不自验、不改验收版本', async () => {
  const { updateTask } = await import('../src/tasks.mjs');
  const card = createTask({ title: '检查证据', executor: 'agent', assignee: 'huangdou', proposed_by: 'antigravity' });
  const t = updateTask(card.id, t => {
    t.maybe_done = { by: 'huangdou', evidence: '首次证据' };
    t.review_id = 'rev_000000000077';
    t.escalation = { active: true, stage: 'maybe_done', target: 'antigravity', by: 'landun' };
  });
  const canReview = k => ['antigravity', 'dun', 'huangdou'].includes(k);
  const d = taskDispatch(t, { canReview });
  assert.equal(d.reviewer, 'dun');
  assert.deepEqual(d.allowed_actions, ['accept', 'return']);
  assert.equal(taskDispatch(t, { canReview: key => key !== 'dun' && key !== 'landun' }).block_code, 'no_eligible_reviewer');
  const verdict = actor => dispatchTask(t.id, 'accept', { actor, opKey: `verdict-${actor}`, canReview, reviewId: t.review_id, evidence: '独立验证通过' });
  assert.throws(() => verdict('antigravity'), /无权/);
  assert.throws(() => verdict('huangdou'), /自己/);
  assert.equal(verdict('dun').task.status, 'done');
});


test('历史日志只能否决潜在自验，不能仅凭首条署名把有效升级改交同伴', () => {
  const t = { status: 'open', title: '只读核对数据', assignee: 'huangdou', maybe_done: { by: 'huangdou', evidence: '样本记录' },
    reviewer: 'landun', log: [{ by: '蓝墩儿' }] };
  const d = taskDispatch(t);
  assert.equal(d.proposer, 'landun');
  assert.equal(d.reviewer, 'dun');
  const escalated = { ...t, log: [{ by: 'AGY' }], escalation: { active: true, stage: 'maybe_done', target: 'antigravity', by: 'landun' } };
  assert.equal(taskDispatch(escalated).block_code, 'no_eligible_reviewer');
  assert.deepEqual(taskDispatch(escalated).allowed_actions, []);
  assert.equal(taskDispatch({ ...escalated, proposed_by: 'dun' }).reviewer, 'antigravity');
});
