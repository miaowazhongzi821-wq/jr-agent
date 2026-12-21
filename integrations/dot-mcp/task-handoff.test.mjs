import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  buildHandoffReceipt,
  buildHandoffNotificationOpKey,
  maybeSendHandoffNotification,
  computeScheduleWarning,
  validateTaskDependencies,
  evaluateTaskDependencies,
  DEFAULT_EXPLICIT_DEPENDENCIES,
} from './task-handoff.mjs';
import { getPeerInbox, registerPeerHubTools } from './peer-hub.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../..');

function tempEnv(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inf-handoff-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { JOT_DATA: dir };
}

function makePolicyStore() {
  const map = new Map();
  return {
    set(id, policy) {
      map.set(id, { ...policy, capabilities: [...policy.capabilities] });
    },
    revoke(id) {
      map.delete(id);
    },
    getActiveManagedPolicy(id, transport) {
      const p = map.get(id);
      if (!p || p.transport !== transport) return null;
      return { ...p, capabilities: [...p.capabilities] };
    },
  };
}

function managedPrincipal(id, agentKey, capabilities, revision = 1, transport = 'bearer') {
  return {
    id,
    name: agentKey,
    permission: 'custom',
    policy: { agentKey, agentLabel: agentKey, transport, revision, capabilities },
  };
}

function makeScopeDeps({ sites = ['site-a.example', 'other.example'], tasks = {} } = {}) {
  const set = new Set(sites.map(s => s.toLowerCase()));
  return {
    resolveSite(domain) {
      const d = String(domain || '').toLowerCase();
      if (!set.has(d)) throw new Error('Site is outside the authorized ops allowlist.');
      return { domain: d, project: d, label: d };
    },
    readTask(tid) {
      const t = tasks[tid];
      if (!t) throw new Error('Task not found');
      return t;
    },
    taskMatchesSite(task, resolved) {
      return Boolean(task && String(task.site_ref?.domain || '').toLowerCase() === resolved.domain);
    },
  };
}

test('buildHandoffReceipt derives formal receipt fields and never treats note/log/chat as evidence', () => {
  const noteOnlyTask = {
    id: 'T-0010',
    status: 'open',
    site_ref: { domain: 'site-a.example' },
    context: '2026-12-21 huangdou 补充：我觉得做完了，群聊里也说好了。',
    log: [{ at: '2026-12-21T10:00:00+08:00', by: 'huangdou', what: '补充了说明' }],
  };
  const rNote = buildHandoffReceipt({
    site: 'site-a.example',
    task: noteOnlyTask,
    dispatch: { state: 'ready', work_type: 'seo', next_actor: 'huangdou', publish_required: false },
    action: 'handoff',
    actor: 'landun',
  });
  assert.equal(rNote.has_evidence, false);
  assert.equal(rNote.evidence_summary, null);
  assert.equal(rNote.task_id, 'T-0010');
  assert.equal(rNote.site, 'site-a.example');
  assert.equal(rNote.action, 'handoff');
  assert.equal(rNote.actor, 'landun');
  assert.equal(rNote.next_actor, 'huangdou');
  assert.equal(rNote.publish_required, false);
  assert.match(rNote.authority_note, /never count as completion/i);

  const reviewTask = {
    id: 'T-1001',
    status: 'open',
    work_type: 'development',
    site_ref: { domain: 'site-a.example' },
    maybe_done: { evidence: 'commit abc1234 verified with unit tests', entry_id: '20261221-100000-abcd', by: 'antigravity' },
    review_id: 'rev_112233445566',
  };
  const rReview = buildHandoffReceipt({
    site: 'site-a.example',
    task: reviewTask,
    dispatch: {
      state: 'maybe_done',
      work_type: 'development',
      review_id: 'rev_112233445566',
      next_actor: 'dun',
      reviewer: 'dun',
      publish_required: false,
    },
    action: 'review',
    actor: 'antigravity',
  });
  assert.equal(rReview.has_evidence, true);
  assert.match(rReview.evidence_summary, /commit abc1234/);
  assert.equal(rReview.evidence_ref, '20261221-100000-abcd');
  assert.equal(rReview.review_id, 'rev_112233445566');
  assert.equal(rReview.next_actor, 'dun');
  assert.match(rReview.next_step, /dun/);

  const pubTask = {
    id: 'T-0030',
    status: 'open',
    work_type: 'release',
    publish_required: true,
    site_ref: { domain: 'site-a.example' },
    publish_review: {
      id: 'rev_aabbccddeeff',
      revision: 'v2.3.1',
      stage: 'pending',
      evidence: 'preview ok, token=sk-secret1234567890123456789012345',
    },
  };
  const rPub = buildHandoffReceipt({
    site: 'site-a.example',
    task: pubTask,
    dispatch: {
      state: 'publish_review',
      work_type: 'release',
      publish_required: true,
      publish_review_id: 'rev_aabbccddeeff',
      publish_revision: 'v2.3.1',
      next_actor: 'dun',
    },
    action: 'submit_for_review',
    actor: 'antigravity',
  });
  assert.equal(rPub.has_evidence, true);
  assert.equal(rPub.revision, 'v2.3.1');
  assert.equal(rPub.review_id, 'rev_aabbccddeeff');
  assert.equal(rPub.publish_required, true);
  assert.ok(!String(rPub.evidence_summary || '').includes('sk-secret1234567890123456789012345'));
});

test('maybeSendHandoffNotification enforces eligibility, deterministic dedup, no self-send, site check, and safe failure warning', (t) => {
  const env = tempEnv(t);
  const store = makePolicyStore();
  const rwCaps = ['tasks.read', 'tasks.propose', 'tasks.report', 'tasks.approve'];
  const pAgy = managedPrincipal('tok-agy', 'antigravity', rwCaps);
  const pRo = managedPrincipal('tok-ro', 'antigravity', ['tasks.read']);
  const pCustom = managedPrincipal('tok-cust', 'agent_0123456789ab', rwCaps);
  const pLegacy = { id: 'tok-leg', name: 'antigravity', permission: 'write' };
  const pDunUrl = { id: 'tok-url', name: 'dun', permission: 'dun_url', dotUrlRole: 'dun' };
  store.set(pAgy.id, pAgy.policy);
  store.set(pRo.id, pRo.policy);
  store.set(pCustom.id, pCustom.policy);

  const scope = makeScopeDeps({
    sites: ['site-a.example', 'other.example'],
    tasks: {
      'T-1001': { id: 'T-1001', site_ref: { domain: 'site-a.example' } },
      'T-0099': { id: 'T-0099', site_ref: { domain: 'other.example' } },
    },
  });
  const verifyTaskLink = (domain, tid) => {
    const resolved = scope.resolveSite(domain);
    if (tid) {
      const task = scope.readTask(tid);
      if (!scope.taskMatchesSite(task, resolved)) throw new Error('cross site');
    }
  };

  const receipt = buildHandoffReceipt({
    site: 'site-a.example',
    task: { id: 'T-1001', status: 'open', work_type: 'development', review_id: 'rev_123456abcdef', maybe_done: { evidence: 'PR #12 merged locally' } },
    dispatch: { state: 'maybe_done', work_type: 'development', review_id: 'rev_123456abcdef', next_actor: 'dun', reviewer: 'dun', publish_required: false },
    action: 'review',
    actor: 'antigravity',
  });

  // Legacy, custom, dun_url, readonly are blocked from auto-notify
  for (const p of [pLegacy, pCustom, pDunUrl, pRo]) {
    const res = maybeSendHandoffNotification({
      principal: p,
      receipt,
      dispatch: { state: 'maybe_done', next_actor: 'dun' },
      opKey: 'op-001',
      getEnv: () => env,
      getActiveManagedPolicy: (id, tr) => store.getActiveManagedPolicy(id, tr),
      verifyTaskLink,
    });
    assert.equal(res.sent, false);
    assert.equal(res.attempted, false);
  }

  // Successful notification to Dun
  const n1 = maybeSendHandoffNotification({
    principal: pAgy,
    receipt,
    dispatch: { state: 'maybe_done', next_actor: 'dun' },
    opKey: 'op-001',
    getEnv: () => env,
    getActiveManagedPolicy: (id, tr) => store.getActiveManagedPolicy(id, tr),
    verifyTaskLink,
  });
  assert.equal(n1.attempted, true);
  assert.equal(n1.sent, true);
  assert.equal(n1.confirmed, true);
  assert.equal(n1.recipient, 'dun');
  assert.equal(n1.duplicate, false);

  const dunInbox = getPeerInbox({ recipient: 'dun', unreadOnly: true }, env);
  assert.equal(dunInbox.items.length, 1);
  assert.equal(dunInbox.items[0].sender, 'antigravity');
  assert.equal(dunInbox.items[0].site, 'site-a.example');
  assert.equal(dunInbox.items[0].task_id, 'T-1001');
  assert.ok(!dunInbox.items[0].body.includes('PR #12'));

  // Deterministic op_key deduplicates even with a different caller opKey for the same review_id
  const keyA = buildHandoffNotificationOpKey({ site: 'site-a.example', taskId: 'T-1001', action: 'review', reviewId: 'rev_123456abcdef', opKey: 'op-001' });
  const keyB = buildHandoffNotificationOpKey({ site: 'site-a.example', taskId: 'T-1001', action: 'review', reviewId: 'rev_123456abcdef', opKey: 'op-999' });
  assert.equal(keyA, keyB);

  const nDup = maybeSendHandoffNotification({
    principal: pAgy,
    receipt,
    dispatch: { state: 'maybe_done', next_actor: 'dun' },
    opKey: 'op-999',
    getEnv: () => env,
    getActiveManagedPolicy: (id, tr) => store.getActiveManagedPolicy(id, tr),
    verifyTaskLink,
  });
  assert.equal(nDup.sent, true);
  assert.equal(nDup.duplicate, true);
  assert.equal(nDup.message_id, n1.message_id);
  assert.equal(getPeerInbox({ recipient: 'dun', unreadOnly: true }, env).items.length, 1);

  // duplicate dispatch skips notification
  const nSkipDup = maybeSendHandoffNotification({
    principal: pAgy,
    receipt,
    dispatch: { state: 'maybe_done', next_actor: 'dun' },
    opKey: 'op-001',
    duplicate: true,
    getEnv: () => env,
    getActiveManagedPolicy: (id, tr) => store.getActiveManagedPolicy(id, tr),
    verifyTaskLink,
  });
  assert.equal(nSkipDup.attempted, false);
  assert.equal(nSkipDup.reason, 'duplicate_dispatch');

  // Self-send blocked
  const selfReceipt = { ...receipt, next_actor: 'antigravity' };
  const nSelf = maybeSendHandoffNotification({
    principal: pAgy,
    receipt: selfReceipt,
    dispatch: { state: 'maybe_done', next_actor: 'antigravity' },
    opKey: 'op-self',
    getEnv: () => env,
    getActiveManagedPolicy: (id, tr) => store.getActiveManagedPolicy(id, tr),
    verifyTaskLink,
  });
  assert.equal(nSelf.attempted, false);
  assert.equal(nSelf.reason, 'self_notification_blocked');

  // Wrong site / cross-site fails safely without throwing and warns not to redo original action
  const wrongSiteReceipt = { ...receipt, site: 'site-a.example', task_id: 'T-0099', review_id: 'rev_wrongsite01' };
  const nWrong = maybeSendHandoffNotification({
    principal: pAgy,
    receipt: wrongSiteReceipt,
    dispatch: { state: 'maybe_done', next_actor: 'dun' },
    opKey: 'op-wrong-site',
    getEnv: () => env,
    getActiveManagedPolicy: (id, tr) => store.getActiveManagedPolicy(id, tr),
    verifyTaskLink,
  });
  assert.equal(nWrong.attempted, true);
  assert.equal(nWrong.sent, false);
  assert.equal(nWrong.confirmed, false);
  assert.match(nWrong.warning, /原卡动作已成功/);
  assert.match(nWrong.warning, /请勿重做原动作/);

  // Simulated send failure also returns explicit warning
  const nFail = maybeSendHandoffNotification({
    principal: pAgy,
    receipt: { ...receipt, review_id: 'rev_failcase001' },
    dispatch: { state: 'maybe_done', next_actor: 'dun' },
    opKey: 'op-fail',
    getEnv: () => env,
    getActiveManagedPolicy: (id, tr) => store.getActiveManagedPolicy(id, tr),
    verifyTaskLink,
    sendMessage: () => { throw Object.assign(new Error('db locked'), { code: 'storage_unavailable' }); },
  });
  assert.equal(nFail.attempted, true);
  assert.equal(nFail.sent, false);
  assert.equal(nFail.confirmed, false);
  assert.equal(nFail.error_code, 'storage_unavailable');
  assert.match(nFail.warning, /通知发送未确认/);

  // Revoked token cannot notify
  store.revoke(pAgy.id);
  const nRev = maybeSendHandoffNotification({
    principal: pAgy,
    receipt: { ...receipt, review_id: 'rev_revoked0001' },
    dispatch: { state: 'maybe_done', next_actor: 'dun' },
    opKey: 'op-rev',
    getEnv: () => env,
    getActiveManagedPolicy: (id, tr) => store.getActiveManagedPolicy(id, tr),
    verifyTaskLink,
  });
  assert.equal(nRev.attempted, false);
  assert.equal(nRev.reason, 'peer_write_not_permitted');
});

test('explicit same-site dependency map (example.test T-1001 -> T-1002), evidence gate, waiting_data gate, and cycle rejection', () => {
  assert.deepEqual(DEFAULT_EXPLICIT_DEPENDENCIES, {});
  const explicitMap = {
    'site-a.example': {
      'T-1002': ['T-1001'],
    },
  };

  const tasks = {
    'T-1001': { id: 'T-1001', site_ref: { domain: 'site-a.example' }, status: 'open' },
    'T-1002': { id: 'T-1002', site_ref: { domain: 'site-a.example' }, status: 'open' },
    'T-0050': { id: 'T-0050', site_ref: { domain: 'other.example' }, status: 'done', evidence: 'done on other site' },
    'T-0060': { id: 'T-0060', site_ref: { domain: 'site-a.example' }, status: 'open', depends_on: ['T-0061'] },
    'T-0061': { id: 'T-0061', site_ref: { domain: 'site-a.example' }, status: 'open', depends_on: ['T-0060'] },
    'T-0070': { id: 'T-0070', site_ref: { domain: 'site-a.example' }, status: 'open', depends_on: ['T-0071'] },
    'T-0071': { id: 'T-0071', site_ref: { domain: 'site-a.example' }, status: 'open', depends_on: ['T-0072'] },
    'T-0072': { id: 'T-0072', site_ref: { domain: 'site-a.example' }, status: 'open' },
  };
  const scope = makeScopeDeps({ sites: ['site-a.example', 'other.example'], tasks });

  // Upstream open -> waiting_upstream
  const depOpen = evaluateTaskDependencies({
    task: tasks['T-1002'],
    site: 'site-a.example',
    dispatch: { state: 'waiting_data', actionable: false },
    readTask: scope.readTask,
    taskMatchesSite: scope.taskMatchesSite,
    explicitMap,
  });
  assert.equal(depOpen.status, 'waiting_upstream');
  assert.equal(depOpen.all_satisfied, false);
  assert.equal(depOpen.can_execute_now, false);

  // Upstream done WITHOUT evidence -> still NOT satisfied
  tasks['T-1001'].status = 'done';
  tasks['T-1001'].evidence = '';
  const depNoEv = evaluateTaskDependencies({
    task: tasks['T-1002'],
    site: 'site-a.example',
    dispatch: { state: 'ready', actionable: true },
    readTask: scope.readTask,
    taskMatchesSite: scope.taskMatchesSite,
    explicitMap,
  });
  assert.equal(depNoEv.status, 'waiting_upstream');
  assert.equal(depNoEv.upstream[0].has_evidence, false);
  assert.equal(depNoEv.upstream[0].satisfied, false);

  // Upstream done WITH real evidence, downstream gated by waiting_data -> satisfied_gated
  tasks['T-1001'].evidence = 'v1.4 verified live HTTP 200';
  const depGated = evaluateTaskDependencies({
    task: tasks['T-1002'],
    site: 'site-a.example',
    dispatch: { state: 'waiting_data', actionable: false },
    readTask: scope.readTask,
    taskMatchesSite: scope.taskMatchesSite,
    explicitMap,
  });
  assert.equal(depGated.status, 'satisfied_gated');
  assert.equal(depGated.label, '依赖已满足可复查');
  assert.equal(depGated.all_satisfied, true);
  assert.equal(depGated.can_execute_now, false);
  assert.match(depGated.gate_reason, /waiting_data/);
  assert.match(depGated.gate_reason, /signal_reply/);

  // Upstream done WITH real evidence, downstream ready -> satisfied_reviewable
  const depReady = evaluateTaskDependencies({
    task: tasks['T-1002'],
    site: 'site-a.example',
    dispatch: { state: 'ready', actionable: true },
    readTask: scope.readTask,
    taskMatchesSite: scope.taskMatchesSite,
    explicitMap,
  });
  assert.equal(depReady.status, 'satisfied_reviewable');
  assert.equal(depReady.can_execute_now, true);

  // Reject self, cross-site, missing, 2-node cycle, and 3-node cycle
  assert.equal(validateTaskDependencies({ taskId: 'T-1002', site: 'site-a.example', dependsOn: ['T-1002'], ...scope, explicitMap }).code, 'self_dependency');
  assert.equal(validateTaskDependencies({ taskId: 'T-1002', site: 'site-a.example', dependsOn: ['T-0050'], ...scope, explicitMap }).code, 'cross_site_dependency');
  assert.equal(validateTaskDependencies({ taskId: 'T-1002', site: 'site-a.example', dependsOn: ['T-9999'], ...scope, explicitMap }).code, 'missing_dependency');
  assert.equal(validateTaskDependencies({ taskId: 'T-0060', site: 'site-a.example', dependsOn: ['T-0061'], ...scope, explicitMap }).code, 'dependency_cycle');
  assert.equal(validateTaskDependencies({ taskId: 'T-0072', site: 'site-a.example', dependsOn: ['T-0070'], ...scope, explicitMap }).code, 'dependency_cycle');
});

test('src/tasks.mjs setTask persists depends_on and rejects self, cross-site, and cycle', (t) => {
  const env = tempEnv(t);
  const script = `
    import assert from 'node:assert/strict';
    import { createTask, setTask, readTask } from './src/tasks.mjs';
    const a = createTask({ title: 'Site A task 1', executor: 'agent', site_ref: { domain: 'site-a.example', engineId: 'eng_1', siteId: 's_1' } });
    const b = createTask({ title: 'Site A task 2', executor: 'agent', site_ref: { domain: 'site-a.example', engineId: 'eng_1', siteId: 's_1' } });
    const c = createTask({ title: 'Site B task 1', executor: 'agent', site_ref: { domain: 'other.example', engineId: 'eng_1', siteId: 's_2' } });
    setTask(b.id, { depends_on: [a.id] });
    assert.deepEqual(readTask(b.id).depends_on, [a.id]);
    assert.throws(() => setTask(a.id, { depends_on: [a.id] }), /不能依赖自身/);
    assert.throws(() => setTask(a.id, { depends_on: [c.id] }), /禁止跨站依赖/);
    assert.throws(() => setTask(a.id, { depends_on: [b.id] }), /循环依赖/);
    console.log('OK');
  `;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: REPO_ROOT,
    env: { ...process.env, JOT_DATA: env.JOT_DATA },
    encoding: 'utf8',
  });
  assert.equal(out.trim(), 'OK');
});

test('computeScheduleWarning flags next_check_at later than due in Asia/Shanghai', () => {
  const warn = computeScheduleWarning(
    { due: '2026-12-20' },
    { next_check_at: '2026-12-21T02:35:00+08:00', next_check_bj: '2026-12-21 02:35' },
  );
  assert.equal(warn.code, 'next_check_after_due');
  assert.equal(warn.due, '2026-12-20');
  assert.equal(warn.check_date_bj, '2026-12-21');

  assert.equal(computeScheduleWarning({ due: '2026-12-21' }, { next_check_at: '2026-12-21T15:00:00Z' }), null);
  assert.equal(computeScheduleWarning({ due: null }, { next_check_at: '2026-12-21T15:00:00Z' }), null);
  assert.equal(computeScheduleWarning({ due: '2026-12-20' }, { next_check_at: null }), null);
});

test('agent_inbox stays backward compatible by default and returns ready_tasks / schedule_warning / dependency_notices only when requested', async (t) => {
  const env = tempEnv(t);
  const store = makePolicyStore();
  const scope = makeScopeDeps();
  const p = managedPrincipal('tok-hd', 'huangdou', ['tasks.read']);
  store.set(p.id, p.policy);

  const mcp = new McpServer({ name: 'inbox-test', version: '0.1.0' }, { capabilities: { tools: {} } });
  registerPeerHubTools((name, spec, handler) => {
    mcp.registerTool(name, spec, handler);
    return true;
  }, {
    principal: p,
    getEnv: () => env,
    getActiveManagedPolicy: (id, tr) => store.getActiveManagedPolicy(id, tr),
    ...scope,
    listReadyTasks: ({ agentKey }) => ({
      ready_tasks: [{
        id: 'T-1001',
        site: 'site-a.example',
        title: 'Check SEO meta',
        status: 'open',
        dispatch_state: 'ready',
        next_actor: agentKey,
        actionable: true,
        allowed_actions: ['claim'],
        due: '2026-12-20',
        next_check_at: '2026-12-22T02:35:00+08:00',
        schedule_warning: { code: 'next_check_after_due', due: '2026-12-20', check_date_bj: '2026-12-22' },
      }],
      ready_tasks_total: 1,
      dependency_notices: [{
        id: 'T-1002',
        site: 'site-a.example',
        dispatch_state: 'waiting_data',
        dependency_status: 'satisfied_gated',
        dependency_label: '依赖已满足可复查',
        can_execute_now: false,
      }],
    }),
  });

  const [ct, st] = InMemoryTransport.createLinkedPair();
  await mcp.connect(st);
  const client = new Client({ name: 'inbox-client', version: '0.1.0' });
  await client.connect(ct);
  t.after(async () => { await client.close(); await mcp.close(); });

  // Default call omits ready_tasks / dependency_notices (100% backward compatible)
  const defRes = await client.callTool({ name: 'agent_inbox', arguments: {} });
  assert.equal(defRes.isError, undefined);
  const defData = JSON.parse(defRes.content[0].text);
  assert.deepEqual(Object.keys(defData).sort(), ['agent', 'has_more', 'items', 'next_cursor']);

  // Explicit false also omits
  const falseRes = await client.callTool({ name: 'agent_inbox', arguments: { include_ready_tasks: false } });
  const falseData = JSON.parse(falseRes.content[0].text);
  assert.equal(falseData.ready_tasks, undefined);

  // Explicit true returns ready_tasks + schedule_warning + dependency_notices
  const readyRes = await client.callTool({ name: 'agent_inbox', arguments: { include_ready_tasks: true } });
  assert.equal(readyRes.isError, undefined);
  const readyData = JSON.parse(readyRes.content[0].text);
  assert.equal(readyData.ready_tasks_total, 1);
  assert.equal(readyData.ready_tasks[0].id, 'T-1001');
  assert.equal(readyData.ready_tasks[0].schedule_warning.code, 'next_check_after_due');
  assert.equal(readyData.ready_tasks[0].context, undefined);
  assert.equal(readyData.dependency_notices[0].id, 'T-1002');
  assert.equal(readyData.dependency_notices[0].can_execute_now, false);

  // Revoked policy rejects include_ready_tasks immediately
  store.revoke(p.id);
  const revRes = await client.callTool({ name: 'agent_inbox', arguments: { include_ready_tasks: true } });
  assert.equal(revRes.isError, true);
  assert.match(revRes.content[0].text, /unauthorized/);
});
