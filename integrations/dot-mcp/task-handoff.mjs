// 任务交接回执、站内最小通知与显式同站依赖校验模块（不重造任务系统）。
// 严格遵循：
// - 只基于正式任务状态与证据派生 handoff_receipt，普通 note/日志/群聊宣称绝不算完成。
// - 站内自动通知仅限已授权托管内置四身份（huangdou / landun / dun / antigravity），复用 PeerHub 链路。
// - 通知失败绝不回滚或重做已成功的原卡动作，明确返回“原卡已成功、通知未确认”提示。
// - 显式依赖仅允许同站、非自身、无环；下游仅在满足门禁时可复查，绝不越权执行或调用 signal_reply。
import { createHash } from 'node:crypto';
import { redact } from '../../src/redact.mjs';
import { isPeerAgentKey, sendPeerMessage } from './peer-hub.mjs';

export const TASK_ID_RE = /^T-\d{4,}$/;

/**
 * 可选的显式依赖映射（下游 -> 同站上游列表）。
 * 默认为空冻结对象，不对任何特定站点或任务号设特例；
 * 调用方可在测试或定制场景通过 explicitMap 注入，生产应使用卡片自身的 depends_on 字段。
 */
export const DEFAULT_EXPLICIT_DEPENDENCIES = Object.freeze({});

/** 会触发站内交接通知的动作集合（仅在真正产生下一位合格内置处理人时才发）。 */
export const HANDOFF_NOTIFY_ACTIONS = new Set([
  'complete',
  'review',
  'handoff',
  'return',
  'submit_for_review',
  'approve_publish',
  'return_publish',
  'record_publish',
  'escalate',
]);

const cleanSingleLine = (v, max = 160) => {
  if (v == null) return null;
  const s = redact(String(v)).text.replace(/\s+/g, ' ').trim();
  if (!s) return null;
  return s.length > max ? `${s.slice(0, max)}…` : s;
};

const formalEvidenceFor = (task, dispatch, action) => {
  if (!task || typeof task !== 'object') return { raw: null, ref: null };
  if (action === 'complete' && task.status === 'done') {
    return { raw: task.evidence || null, ref: task.done_at ? `done:${task.id}` : null };
  }
  if (action === 'accept' && task.status === 'done') {
    return { raw: task.evidence || null, ref: task.reviewed_at ? `accept:${task.id}` : null };
  }
  if (action === 'review' || dispatch?.state === 'maybe_done') {
    const raw = task.maybe_done?.evidence || dispatch?.review_evidence || null;
    const ref = task.maybe_done?.entry_id || dispatch?.review_id || task.review_id || null;
    return { raw, ref };
  }
  if (action === 'submit_for_review' || dispatch?.state === 'publish_review') {
    const raw = task.publish_review?.evidence || dispatch?.publish_evidence || null;
    const ref = task.publish_review?.id || dispatch?.publish_review_id || null;
    return { raw, ref };
  }
  if (action === 'record_publish') {
    const raw = task.publish_review?.publish_evidence || task.maybe_done?.evidence || null;
    const ref = dispatch?.review_id || task.review_id || task.publish_review?.id || null;
    return { raw, ref };
  }
  if (action === 'approve_publish' || action === 'return_publish') {
    const raw = task.publish_review?.reason || dispatch?.publish_review_reason || null;
    const ref = task.publish_review?.id || dispatch?.publish_review_id || null;
    return { raw, ref };
  }
  if (action === 'return') {
    const raw = task.review_reason || null;
    const ref = task.reviewed_at ? `return:${task.id}` : null;
    return { raw, ref };
  }
  if (action === 'signal_reply') {
    const raw = task.reply_evidence || null;
    const ref = task.reply_at ? `reply:${task.id}` : null;
    return { raw, ref };
  }
  if (task.status === 'done' && task.evidence) {
    return { raw: task.evidence, ref: `done:${task.id}` };
  }
  if (task.maybe_done?.evidence) {
    return { raw: task.maybe_done.evidence, ref: task.maybe_done.entry_id || dispatch?.review_id || null };
  }
  if (task.publish_review?.publish_evidence) {
    return { raw: task.publish_review.publish_evidence, ref: task.publish_review.id || null };
  }
  if (task.publish_review?.evidence) {
    return { raw: task.publish_review.evidence, ref: task.publish_review.id || null };
  }
  return { raw: null, ref: null };
};

export function hasFormalTaskEvidence(task) {
  if (!task || typeof task !== 'object') return false;
  if (task.status === 'done') {
    return typeof task.evidence === 'string' && task.evidence.trim().length >= 4;
  }
  return false;
}

function buildNextStep({ dispatch, task, nextActor, publishRequired }) {
  const state = dispatch?.state || task?.status || 'open';
  const stage = dispatch?.publish_stage || null;
  if (state === 'done') return '已完成正式闭环，无需后续动作';
  if (state === 'dropped') return '任务已取消，无需后续动作';
  if (state === 'publish_review') {
    return `等待 ${nextActor || 'dun'} 对精确版本 ${dispatch?.publish_revision || ''} 执行 approve_publish 或 return_publish`.trim();
  }
  if (dispatch?.block_code === 'awaiting_owner_publish_confirm') {
    return `等待站长在 Web 看板确认精确版本 ${dispatch?.publish_revision || ''} 后，再由 AGY 发布并 record_publish`;
  }
  if (state === 'ready' && publishRequired && stage === 'approved') {
    return `版本已获评审通过且站长已确认，请 ${nextActor || 'antigravity'} 核对并发布后 record_publish`;
  }
  if (state === 'ready' && publishRequired && stage === 'returned') {
    return `发布评审已退回，请 ${nextActor || 'antigravity'} 修改后重新 submit_for_review`;
  }
  if (state === 'maybe_done') {
    return `等待独立验收人 ${nextActor || dispatch?.reviewer || ''} 使用 review_id 执行 accept 或 return`.trim();
  }
  if (state === 'claimed') {
    return `当前由 ${dispatch?.claimed_by || nextActor || ''} 持有租约执行中`;
  }
  if (state === 'proposed') {
    return `等待 ${nextActor || dispatch?.approver || '审批人'} 审批后方可领取`;
  }
  if (state === 'waiting_data' || state === 'observing') {
    return `未到检查时间，等到 ${dispatch?.next_check_bj || 'next_check_at'} 后由 ${nextActor || ''} 复核`.trim();
  }
  if (state === 'waiting_reply') {
    return `等待外部回复，收到证据后由 ${nextActor || ''} 通过 signal_reply 解除等待`.trim();
  }
  if (state === 'blocked' || state === 'manual') {
    return dispatch?.reason ? cleanSingleLine(dispatch.reason, 120) : '需先解除阻塞条件';
  }
  return `请 ${nextActor || dispatch?.owner_assignee || ''} 按完成标准领取执行`.trim();
}

/**
 * 派生结构化交接回执 handoff_receipt。
 * 绝不把普通 note / context / 运营日志 / 群聊宣称算作证据或完成状态。
 */
export function buildHandoffReceipt({
  site,
  task,
  dispatch,
  action,
  actor,
  duplicate = false,
  inputRevision = null,
} = {}) {
  const cleanSite = String(site || task?.site_ref?.domain || '').trim().toLowerCase();
  const { raw: evRaw, ref: evRef } = formalEvidenceFor(task, dispatch, action);
  const trimmedEv = typeof evRaw === 'string' ? evRaw.trim() : '';
  const minEvLen = action === 'signal_reply' ? 2 : 4;
  const hasEvidence = trimmedEv.length >= minEvLen;
  const nextActor = dispatch?.next_actor || null;
  const publishRequired = Boolean(dispatch?.publish_required);
  const revision = dispatch?.publish_revision
    || task?.publish_review?.revision
    || (inputRevision ? cleanSingleLine(inputRevision, 120) : null)
    || null;
  const reviewId = dispatch?.review_id || dispatch?.publish_review_id || null;

  return {
    task_id: task?.id || null,
    site: cleanSite || null,
    action: String(action || ''),
    actor: String(actor || ''),
    work_type: dispatch?.work_type || null,
    revision,
    review_id: reviewId,
    status: task?.status || null,
    dispatch_state: dispatch?.state || null,
    has_evidence: hasEvidence,
    evidence_summary: hasEvidence ? cleanSingleLine(trimmedEv, 160) : null,
    evidence_ref: evRef || null,
    next_actor: nextActor,
    publish_required: publishRequired,
    next_step: buildNextStep({ dispatch, task, nextActor, publishRequired }),
    duplicate: Boolean(duplicate),
    authority_note: 'Receipt reflects formal task state only; notes, ops logs, and peer messages never count as completion or authorization.',
  };
}

/**
 * 生成确定性交接通知 op_key（基于站点 + 卡 + 动作 + 稳定版本/review_id/原操作键），
 * 防止重复提交和循环回放；绝不对外回显原 op_key。
 */
export function buildHandoffNotificationOpKey({
  site,
  taskId,
  action,
  reviewId = null,
  revision = null,
  opKey = null,
} = {}) {
  const cleanSite = String(site || '').trim().toLowerCase();
  const cleanTaskId = String(taskId || '').trim().toUpperCase();
  const cleanAction = String(action || '').trim().toLowerCase();
  const stableToken = String(reviewId || revision || opKey || 'none').trim();
  const hash = createHash('sha256')
    .update(`${cleanSite}|${cleanTaskId}|${cleanAction}|${stableToken}`)
    .digest('hex')
    .slice(0, 24);
  return `hf_${hash}`;
}

/**
 * 在 dispatch_followup 成功后按资格向唯一真实 next_actor/reviewer 发送最小站内通知。
 * 绝不借用他人身份、绝不自发、绝不把敏感正文写入消息体、失败绝不抛出也不重做原卡动作。
 */
export function maybeSendHandoffNotification({
  principal,
  receipt,
  dispatch,
  opKey,
  duplicate = false,
  getEnv,
  getActiveManagedPolicy,
  verifyTaskLink = null,
  sendMessage = sendPeerMessage,
} = {}) {
  if (!receipt || !HANDOFF_NOTIFY_ACTIONS.has(receipt.action)) {
    return null;
  }
  const isManaged = principal?.permission === 'custom' && Boolean(principal?.policy);
  const policy = isManaged ? principal.policy : null;
  if (!isManaged || !policy || !isPeerAgentKey(policy.agentKey)) {
    return { attempted: false, sent: false, confirmed: false, reason: 'not_eligible_identity' };
  }
  if (duplicate) {
    return { attempted: false, sent: false, confirmed: false, reason: 'duplicate_dispatch' };
  }

  // complete 未进入 maybe_done（已直接 done）无需通知下一处理人
  if (receipt.action === 'complete' && receipt.dispatch_state !== 'maybe_done') {
    return { attempted: false, sent: false, confirmed: false, reason: 'no_next_actor_action' };
  }

  const target = receipt.next_actor;
  if (!target || !isPeerAgentKey(target)) {
    return { attempted: false, sent: false, confirmed: false, reason: 'no_builtin_peer_recipient' };
  }
  if (target === policy.agentKey) {
    return { attempted: false, sent: false, confirmed: false, reason: 'self_notification_blocked' };
  }

  // 实时复核托管策略（撤权、改角色、改 revision 或无 peer-hub 写能力则绝不发信）
  const env = typeof getEnv === 'function' ? getEnv() : null;
  let live = null;
  try {
    live = typeof getActiveManagedPolicy === 'function'
      ? getActiveManagedPolicy(principal.id, policy.transport, env)
      : null;
  } catch {
    live = null;
  }
  const liveMatch = live
    && live.revision === policy.revision
    && live.agentKey === policy.agentKey
    && isPeerAgentKey(live.agentKey);
  const liveSet = liveMatch ? new Set(live.capabilities || []) : null;
  if (!liveSet || !liveSet.has('tasks.read') || !(liveSet.has('tasks.propose') || liveSet.has('tasks.report'))) {
    return { attempted: false, sent: false, confirmed: false, reason: 'peer_write_not_permitted' };
  }

  const detOpKey = buildHandoffNotificationOpKey({
    site: receipt.site,
    taskId: receipt.task_id,
    action: receipt.action,
    reviewId: receipt.review_id,
    revision: receipt.revision,
    opKey,
  });

  const awaitingOwnerConfirm = dispatch?.block_code === 'awaiting_owner_publish_confirm';
  const kind = awaitingOwnerConfirm ? 'message' : 'task_request';
  const refParts = [
    receipt.review_id ? `ref=${receipt.review_id}` : null,
    receipt.revision ? `rev=${receipt.revision}` : null,
    receipt.work_type ? `type=${receipt.work_type}` : null,
    receipt.publish_required ? 'publish_required=true' : null,
  ].filter(Boolean);
  const body = cleanSingleLine(
    `[Handoff] ${receipt.site} ${receipt.task_id} (${receipt.action}) -> ${receipt.dispatch_state}. Next: ${target}.${refParts.length ? ` ${refParts.join(' ')}` : ''} ${awaitingOwnerConfirm ? 'Awaiting owner exact-version confirmation before publish.' : 'Please check formal task state via list_site_work/dispatch_followup.'}`,
    400,
  );

  try {
    const out = sendMessage({
      sender: live.agentKey,
      to: target,
      kind,
      body,
      opKey: detOpKey,
      site: receipt.site,
      taskId: receipt.task_id,
      verifyTaskLink,
    }, env);
    return {
      attempted: true,
      sent: true,
      confirmed: true,
      duplicate: Boolean(out?.duplicate),
      recipient: target,
      message_id: out?.message?.id || null,
      thread_id: out?.message?.thread_id || null,
    };
  } catch (err) {
    const code = typeof err?.code === 'string' ? err.code : 'notify_failed';
    return {
      attempted: true,
      sent: false,
      confirmed: false,
      recipient: target,
      error_code: code,
      warning: '原卡动作已成功，但站内通知发送未确认，请勿重做原动作；必要时请通过 agent_send 或人工补发通知。',
    };
  }
}

/**
 * 提示 next_check_at 晚于截止日期 due 的排期时序异常。
 * 统一按 Asia/Shanghai 日历日期比较。
 */
export function computeScheduleWarning(task, dispatch) {
  const due = typeof task?.due === 'string' ? task.due.trim() : '';
  const nextCheckAt = dispatch?.next_check_at || task?.next_check_at || null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(due) || !nextCheckAt) return null;
  const ms = Date.parse(nextCheckAt);
  if (Number.isNaN(ms)) return null;
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(ms));
  const map = Object.fromEntries(parts.map(p => [p.type, p.value]));
  const checkDateBj = `${map.year}-${map.month}-${map.day}`;
  if (checkDateBj <= due) return null;
  const nextBj = dispatch?.next_check_bj || checkDateBj;
  return {
    code: 'next_check_after_due',
    due,
    next_check_at: nextCheckAt,
    check_date_bj: checkDateBj,
    message: `next_check_at（${nextBj}）晚于截止日期 due（${due}），请核查排期时序`,
  };
}

function getRawDependsOn(task, siteDomain, explicitMap = DEFAULT_EXPLICIT_DEPENDENCIES) {
  if (Array.isArray(task?.depends_on) && task.depends_on.length > 0) {
    return { ids: task.depends_on, source: 'task_field' };
  }
  const domain = String(siteDomain || task?.site_ref?.domain || '').trim().toLowerCase();
  const siteMap = explicitMap && domain && typeof explicitMap[domain] === 'object' ? explicitMap[domain] : null;
  const mapped = siteMap && task?.id && Array.isArray(siteMap[task.id]) ? siteMap[task.id] : null;
  if (mapped && mapped.length > 0) {
    return { ids: mapped, source: 'explicit_map' };
  }
  return { ids: [], source: 'none' };
}

/**
 * 校验同站、非自身、无环的显式上游依赖。
 */
export function validateTaskDependencies({
  taskId,
  site,
  dependsOn = null,
  readTask,
  taskMatchesSite,
  explicitMap = DEFAULT_EXPLICIT_DEPENDENCIES,
} = {}) {
  const cleanId = String(taskId || '').trim().toUpperCase();
  const cleanSite = site && typeof site === 'object' ? String(site.domain || '').toLowerCase() : String(site || '').trim().toLowerCase();
  const resolvedSite = site && typeof site === 'object' ? site : { domain: cleanSite, project: cleanSite, label: cleanSite };
  if (!TASK_ID_RE.test(cleanId)) {
    return { ok: false, code: 'invalid_task_id', message: '下游任务编号格式无效' };
  }
  let targetTask = null;
  try {
    targetTask = typeof readTask === 'function' ? readTask(cleanId) : null;
  } catch {
    targetTask = null;
  }
  const rawDeps = Array.isArray(dependsOn)
    ? dependsOn
    : getRawDependsOn(targetTask || { id: cleanId, site_ref: { domain: cleanSite } }, cleanSite, explicitMap).ids;
  if (!Array.isArray(rawDeps) || rawDeps.length === 0) {
    return { ok: true, dependsOn: [], code: null, message: null };
  }

  const normalized = [];
  const seen = new Set();
  for (const item of rawDeps) {
    const depId = String(item || '').trim().toUpperCase();
    if (!TASK_ID_RE.test(depId)) {
      return { ok: false, code: 'invalid_dependency', message: `依赖编号格式无效：${String(item || '')}` };
    }
    if (depId === cleanId) {
      return { ok: false, code: 'self_dependency', message: `任务 ${cleanId} 不能依赖自身` };
    }
    if (!seen.has(depId)) {
      seen.add(depId);
      normalized.push(depId);
    }
  }

  const matchesSite = (t) => {
    if (!t) return false;
    if (typeof taskMatchesSite === 'function') return Boolean(taskMatchesSite(t, resolvedSite));
    if (t.site_ref?.domain) return String(t.site_ref.domain).toLowerCase() === cleanSite;
    return Boolean(resolvedSite.project && t.project === resolvedSite.project);
  };

  for (const depId of normalized) {
    let depTask;
    try {
      depTask = readTask(depId);
    } catch {
      return { ok: false, code: 'missing_dependency', message: `上游依赖任务不存在：${depId}` };
    }
    if (!depTask) {
      return { ok: false, code: 'missing_dependency', message: `上游依赖任务不存在：${depId}` };
    }
    if (!matchesSite(depTask)) {
      return { ok: false, code: 'cross_site_dependency', message: `禁止跨站依赖：${depId} 不属于站点 ${cleanSite}` };
    }
  }

  // DFS 拒环检测（以 cleanId 的候选 dependsOn 覆盖作为起始边）
  const visiting = new Set();
  const visited = new Set();
  const dfs = (curId) => {
    if (visiting.has(curId)) return true;
    if (visited.has(curId)) return false;
    visiting.add(curId);
    let nextDeps = [];
    if (curId === cleanId) {
      nextDeps = normalized;
    } else {
      let curTask = null;
      try { curTask = readTask(curId); } catch { curTask = null; }
      if (curTask && matchesSite(curTask)) {
        nextDeps = getRawDependsOn(curTask, cleanSite, explicitMap).ids
          .map(x => String(x || '').trim().toUpperCase())
          .filter(x => TASK_ID_RE.test(x));
      }
    }
    for (const d of nextDeps) {
      if (dfs(d)) return true;
    }
    visiting.delete(curId);
    visited.add(curId);
    return false;
  };
  if (dfs(cleanId)) {
    return { ok: false, code: 'dependency_cycle', message: `检测到循环依赖，拒绝 ${cleanId}` };
  }
  return { ok: true, dependsOn: normalized, code: null, message: null };
}

/**
 * 评估任务显式同站上游依赖状态。
 * 只有上游正式 status==='done' 且具备真实 evidence、依赖校验全部通过时，才标为“依赖已满足可复查”。
 * 若下游受 waiting_data / 审批 / 租约门禁限制，仍明确 can_execute_now=false，绝不自动放行。
 */
export function evaluateTaskDependencies({
  task,
  site,
  dispatch = null,
  readTask,
  taskMatchesSite,
  explicitMap = DEFAULT_EXPLICIT_DEPENDENCIES,
} = {}) {
  const cleanSite = site && typeof site === 'object' ? String(site.domain || '').toLowerCase() : String(site || task?.site_ref?.domain || '').trim().toLowerCase();
  const resolvedSite = site && typeof site === 'object' ? site : { domain: cleanSite, project: cleanSite, label: cleanSite };
  const { ids, source } = getRawDependsOn(task, cleanSite, explicitMap);
  if (!ids.length) {
    return {
      depends_on: [],
      source: 'none',
      valid: true,
      error_code: null,
      error_message: null,
      all_satisfied: false,
      status: 'none',
      label: null,
      can_execute_now: Boolean(dispatch?.state === 'ready' && dispatch?.actionable),
      gate_reason: null,
      upstream: [],
    };
  }

  const validation = validateTaskDependencies({
    taskId: task?.id,
    site: resolvedSite,
    dependsOn: ids,
    readTask,
    taskMatchesSite,
    explicitMap,
  });
  if (!validation.ok) {
    return {
      depends_on: ids.map(x => String(x || '').trim().toUpperCase()),
      source,
      valid: false,
      error_code: validation.code,
      error_message: validation.message,
      all_satisfied: false,
      status: 'invalid',
      label: '依赖校验未通过',
      can_execute_now: false,
      gate_reason: validation.message,
      upstream: [],
    };
  }

  const upstream = [];
  let allSatisfied = true;
  for (const depId of validation.dependsOn) {
    const up = readTask(depId);
    const hasEv = hasFormalTaskEvidence(up);
    const done = up?.status === 'done';
    const satisfied = done && hasEv;
    if (!satisfied) allSatisfied = false;
    let reason;
    if (!done) {
      reason = `上游尚未正式 done（当前状态：${up?.status || 'unknown'}）`;
    } else if (!hasEv) {
      reason = '上游虽标 done 但缺少真实 evidence，不算依赖满足';
    } else {
      reason = '上游已正式 done 且具备真实 evidence';
    }
    upstream.push({
      id: depId,
      site: cleanSite,
      status: up?.status || null,
      has_evidence: hasEv,
      evidence_summary: hasEv ? cleanSingleLine(up.evidence, 120) : null,
      satisfied,
      reason,
    });
  }

  if (!allSatisfied) {
    return {
      depends_on: validation.dependsOn,
      source,
      valid: true,
      error_code: null,
      error_message: null,
      all_satisfied: false,
      status: 'waiting_upstream',
      label: '等待上游完成',
      can_execute_now: false,
      gate_reason: '显式上游依赖尚未全部满足（需正式 done 且有真实 evidence）',
      upstream,
    };
  }

  const readyNow = Boolean(dispatch && dispatch.state === 'ready' && dispatch.actionable);
  if (readyNow) {
    return {
      depends_on: validation.dependsOn,
      source,
      valid: true,
      error_code: null,
      error_message: null,
      all_satisfied: true,
      status: 'satisfied_reviewable',
      label: '依赖已满足可复查',
      can_execute_now: true,
      gate_reason: null,
      upstream,
    };
  }

  const stateLabel = dispatch?.state || task?.status || 'gated';
  return {
    depends_on: validation.dependsOn,
    source,
    valid: true,
    error_code: null,
    error_message: null,
    all_satisfied: true,
    status: 'satisfied_gated',
    label: '依赖已满足可复查',
    can_execute_now: false,
    gate_reason: `上游依赖已满足，但当前任务受 ${stateLabel} 门禁限制，不可越权直接执行（禁止用 signal_reply 越权或自动改卡/验收）`,
    upstream,
  };
}
