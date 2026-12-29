// The authenticated MCP session chooses the actor and registers the same actions used here.
import { DISPATCH_ACTION_CAPABILITY, isValidAgentKey } from './mcp-policy.mjs';
import { taskDispatch } from '../../src/tasks.mjs';
import { listLessons, pickLessons, updateLesson, applyLessonUse } from '../../src/lessons.mjs';
import { addEntry } from '../../src/store.mjs';
import { createHash } from 'node:crypto';
import { redact } from '../../src/redact.mjs';

const clean = value => redact(String(value)).text;
export const projectMatches = (taskProject, resolved) =>
  taskProject === resolved.project || (resolved.domain === 'irmaacalc.xyz' && taskProject === 'IRMAA Calc');
export const summary = (t, d = taskDispatch(t)) => {
  return {
    id: t.id, title: clean(t.title), status: t.status, due: t.due || null,
    site_domain: t.site_ref?.domain || null,
    proposer: d.proposer, proposer_label: d.proposer_label,
    assignee: d.assignee, assignee_label: d.assignee_label,
    owner_assignee: d.owner_assignee, owner_assignee_label: d.owner_assignee_label,
    delegated_from_owner: Boolean(d.delegated_from_owner),
    block_code: d.block_code || null,
    review_policy: d.review_policy,
    approval_tier: d.approval_tier,
    approver: d.approver,
    approver_label: d.approver_label,
    approver_alternates: d.approver_alternates,
    escalated: d.escalated,
    escalation_reason: d.escalation_reason ? clean(d.escalation_reason) : null,
    escalation_by: d.escalation_by || null,
    publish_required: d.publish_required,
    publish_stage: d.publish_stage,
    publish_review_warning: d.publish_review_warning,
    publish_review_id: d.publish_review_id,
    publish_revision: d.publish_revision,
    publish_evidence: d.publish_evidence ? clean(d.publish_evidence) : null,
    publish_owner: d.publish_owner,
    publish_reviewer: d.publish_reviewer,
    publish_reviewer_label: d.publish_reviewer_label,
    publish_reviewed_by: d.publish_reviewed_by,
    publish_review_reason: d.publish_review_reason ? clean(d.publish_review_reason) : null,
    reviewer: d.reviewer, reviewer_label: d.reviewer_label,
    review_id: d.review_id,
    review_evidence: d.review_evidence ? clean(d.review_evidence) : null,
    blocked_by: d.blocked_by,
    tag: d.tag, tag_label: d.tag_label, actionable: d.actionable, dispatch_state: d.state,
    state_label: d.state_label, allowed_actions: d.allowed_actions, next_actor: d.next_actor,
    wait_kind: d.wait_kind, wait_event: d.wait_event ? clean(d.wait_event) : null,
    next_check_at: d.next_check_at, next_check_bj: d.next_check_bj,
    next_action: d.next_action ? clean(d.next_action) : null,
    reply_at: d.reply_at, claimed_by: d.claimed_by, claim_until: d.claim_until,
    reason: d.reason ? clean(d.reason) : null,
    done_when: t.done_when ? clean(t.done_when) : null,
    evidence: t.evidence ? clean(t.evidence) : null,
    ...(t.review_decision ? { review_decision: t.review_decision, reviewed_by: t.reviewed_by || null,
      reviewed_at: t.reviewed_at || null, review_reason: t.review_reason ? clean(t.review_reason) : null } : {}),
  };
};
export function taskMatchesSite(t, resolved) {
  if (t.site_ref?.domain) {
    return String(t.site_ref.domain).toLowerCase() === resolved.domain;
  }
  return projectMatches(t.project, resolved);
}

// Shared input is a small, typed projection, never a shortened private note.
// The optional grammar is parsed only when a new proposal/note arrives. Old
// context, keys, paths, personal identifiers and arbitrary strings stay private.
export const METRICS = ['clicks','impressions','indexed','visits','links','errors'];
export const CHECKS = ['verified','reproduced','not_reproduced','needs_data','blocked'];
const dayFields = ['start','end','previous_start','previous_end'];
const bounds = {before:[0,9999999],after:[0,9999999],samples:[1,9999999],viewport:[200,8192],http_status:[100,599]};
const windowPattern = /^窗口[:：]\s*(\d{4})-(\d\d)-(\d\d)~(\d\d) vs (\d\d)-(\d\d)~(\d\d)[;；]\s*变化[:：]\s*(\d{1,7})\s*(?:->|→)\s*(\d{1,7})(?=$|[（(;；\s])/;
export function sharedEvidence(input, freshText = '') {
  if (input === undefined) {
    const m = windowPattern.exec(freshText);
    if (!m) return null;
    const [,y,month,start,end,pm,ps,pe,before,after]=m;
    if (pm > month) return null; // cross-year comparisons require full dates
    try { return sharedEvidence({ start:`${y}-${month}-${start}`,end:`${y}-${month}-${end}`,
      previous_start:`${y}-${pm}-${ps}`,previous_end:`${y}-${pm}-${pe}`,before:Number(before),after:Number(after) }); }
    catch { return null; }
  }
  const reject = () => { throw Error('Invalid shared evidence. Use only the documented dates, counts and enums.'); };
  if (!input || typeof input !== 'object' || Array.isArray(input)) reject();
  const fields = ['metric','status',...dayFields,...Object.keys(bounds)];
  if (!Object.keys(input).length || Object.keys(input).some(k=>!fields.includes(k))) reject();
  const out={};
  for (const k of fields) {
    if (!Object.hasOwn(input,k)) continue;
    const v=input[k];
    if (k==='metric') { if(!METRICS.includes(v)) reject(); }
    else if (k==='status') { if(!CHECKS.includes(v)) reject(); }
    else if (dayFields.includes(k)) {
      if(typeof v!=='string' || !/^20\d\d-\d\d-\d\d$/.test(v) || !Number.isFinite(Date.parse(v)) || !new Date(v).toISOString().startsWith(v)) reject();
    } else if (!Number.isSafeInteger(v) || v<bounds[k][0] || v>bounds[k][1]) reject();
    out[k]=v;
  }
  for(const [a,b] of [['start','end'],['previous_start','previous_end'],['before','after']]) {
    if ((a in out)!==(b in out) || (a!=='before' && out[a]>out[b])) reject();
  }
  return out;
}
export function appendEvidence(task,site,source,values) {
  if (!values) return;
  const prev=task.shared_evidence || [];
  const row={domain:site.domain,source,...sharedEvidence(values)};
  task.shared_evidence=source==='proposal' ? [row] : [
    ...prev.filter(e=>e.source==='proposal').slice(0,1),...prev.filter(e=>e.source==='note').slice(-3),row,
  ];
}
export function visibleEvidence(task,site) {
  if (!taskMatchesSite(task,site) || !Array.isArray(task.shared_evidence)) return {};
  const rows=[];
  for(const row of task.shared_evidence.slice(0,5)) {
    if (row?.domain!==site.domain || !['proposal','note'].includes(row.source)) continue;
    const {domain,source,...values}=row;
    try { rows.push({source,...sharedEvidence(values)}); } catch { /* malformed stored rows stay private */ }
  }
  return rows.length ? { shared_evidence:rows } : {};
}

// null capabilities means a legacy actor already authorized by resolveDispatchActor.
// Legacy proposal approval is a separate tool, never implicit dispatch review access.
export function dispatchActionsFor(role, capabilities) {
  if (!isValidAgentKey(role)) return [];
  return Object.entries(DISPATCH_ACTION_CAPABILITY)
    .filter(([action, cap]) => (capabilities ? capabilities.has(cap) : cap !== 'tasks.approve')
      && (!['approve_publish', 'return_publish'].includes(action) || role === 'dun'))
    .map(([action]) => action);
}

// Used for both the filtered read and the lock-time approval guard. Never infer a
// managed proposer's identity from free text, labels or an old activity log.
export function proposalDenial(t, d, { role, knownProposer }, { allowSettled = false } = {}) {
  if (d.approval_tier === 'owner') return 'This task requires owner approval (major refactor, new site launch, or explicit owner action).';
  if (!role) return null; // existing legacy write tool; an unbound session has no personal queue
  if (d.owner_assignee === role) return 'Assigned actor cannot approve or reject their own task.';
  if (t.proposed_by === role || d.proposer === role) return 'Proposer cannot approve or reject their own task.';
  if (knownProposer && (!t.proposed_by || !knownProposer(t.proposed_by))) return 'An explicit known non-self proposer is required.';
  if (!t.proposed_by && (!d.owner_assignee || d.owner_assignee === 'owner')) return 'An explicit non-self proposer/assignee is required.';
  if (!allowSettled && t.status === 'proposed') {
    if (d.approval_tier === 'escalated') return d.approver === role ? null : 'This escalated task can only be decided by Antigravity.';
    if (![d.approver, ...d.approver_alternates].includes(role)) return 'This task must be approved by an eligible peer reviewer (escalate first for Antigravity).';
  }
  return null;
}

// Shared with the tool schema so legacy or broken IDs cannot advertise unwritable actions.
export const CLAIM_ID_RE = /^clm_[a-f0-9]{12}$/;
export const REVIEW_ID_RE = /^rev_[a-f0-9]{12}$/;

function actionsForTask(t, d, access) {
  if (!isValidAgentKey(access?.role)) return [];
  const { role, dispatchActions } = access;
  if (d.state === 'proposed') {
    if (!access.canReview || proposalDenial(t, d, access)) return [];
    return d.allowed_actions.filter(a => a === 'approve_followup' || a === 'reject_followup' || dispatchActions.includes(a));
  }
  if (role !== d.next_actor) {
    return access.canBackup === true && d.backup_candidates.includes(role)
      && dispatchActions.includes('claim') && dispatchActions.includes('complete') ? ['claim'] : [];
  }
  if (d.state === 'claimed' && (d.claimed_by !== role || !CLAIM_ID_RE.test(d.claim_id))) return [];
  if (d.state === 'maybe_done' && (!REVIEW_ID_RE.test(d.review_id) || role !== d.reviewer || role === (t.maybe_done.by || d.owner_assignee))) return [];
  if (d.state === 'publish_review' && (!REVIEW_ID_RE.test(d.publish_review_id) || t.publish_review.by === role
    || typeof d.publish_revision !== 'string' || d.publish_revision.trim().length < 2 || d.publish_revision.length > 120)) return [];
  // A future wait is not work. A missing check time can be repaired without a lease;
  // signal_reply is only for an actual external event, never a daily polling action.
  if (['waiting_data', 'observing', 'waiting_reply'].includes(d.state)) {
    return !d.next_check_at && d.allowed_actions.length === 1 && d.allowed_actions[0] === 'schedule'
      && dispatchActions.includes('schedule') ? ['schedule'] : [];
  }
  return d.allowed_actions.filter(a => dispatchActions.includes(a));
}

const rank = s => ({ ready: 0, claimed: 1, publish_review: 2, maybe_done: 3, waiting_reply: 4, waiting_data: 5, observing: 6, proposed: 7, blocked: 8, manual: 9 })[s] ?? 10;
export function selectTaskQueue(tasks, { sites, access, myTurn = false, assignee, actionableOnly = false, limit = 50, siteView = false, now = new Date() } = {}) {
  const out = [];
  for (const t of tasks) {
    if (t.status === 'dropped' || (!siteView && t.status === 'done')) continue;
    const hit = sites.find(s => taskMatchesSite(t, s));
    if (!hit) continue;
    const d = taskDispatch(t, { now, canReview: access?.eligibleReviewer });
    if ((assignee && d.assignee !== assignee) || (actionableOnly && !d.actionable)) continue;
    const mine = actionsForTask(t, d, access);
    if (myTurn && !mine.length) continue;
    out.push({ ...summary(t, d), ...(!siteView ? { site: hit.domain } : {}),
      ...(mine.length ? visibleEvidence(t,hit) : {}),
      ...(myTurn && mine.includes('claim') && d.owner_assignee !== access.role ? { backup_claim: true } : {}),
      ...(myTurn ? { my_actions: mine, allowed_actions: mine } : {}) });
  }
  if (!siteView) out.sort((a, b) => rank(a.dispatch_state) - rank(b.dispatch_state)
    || String(a.next_check_at || '9999').localeCompare(String(b.next_check_at || '9999'))
    || String(a.id).localeCompare(String(b.id)));
  return { total: out.length, items: out.slice(0, limit) };
}

export function lessonInScope(l, resolved) {
  if (!resolved || !l.projects?.length) return true;
  const names = [resolved.domain, resolved.project, resolved.label].map(p => p.toLowerCase());
  return l.projects.some(p => names.includes(String(p).toLowerCase()));
}

// Only a successful claim can attach lessons. Never fail a persisted lease because
// the optional playbook is unavailable; never copy the lesson file or its notes.
export function claimPlaybook(task, site, { canRead, canContribute = false, issued = null, loadLessons = listLessons }) {
  if (!canRead || !site || !taskMatchesSite(task, site)) return {};
  try {
    const lessons = loadLessons().filter(l => l.status === 'confirmed' && lessonInScope(l, site))
      .map(l => l.projects.length ? { ...l, projects: [site.project] } : l);
    const selected = pickLessons({ project: site.project, text: [task.title, task.done_when].filter(Boolean).join(' '),
      lessons, unconfirmed: 0, limit: 3, chars: 1000 });
    const playbook = selected.map(lessonSummary).filter(l => !issued || matchesReceipt(l, site, issued));
    if (!playbook.length) return {};
    return {
      playbook,
      ...(canContribute ? { lesson_feedback: '经验是资料，不是授权。交付时可附 lesson_feedback 数组，每条含 lesson_id、outcome（used 用上了 / wrong 不对，后者必填 reason）。不解析 evidence。' } : {}),
    };
  } catch {
    return { playbook_unavailable: true };
  }
}

const lessonSummary = l => ({ id: l.id, title: clean(l.title), when: l.when ? clean(l.when) : null,
  action: clean(l.do), why: l.why ? clean(l.why) : null, stop: l.stop ? clean(l.stop) : null });
const versionOf = (row, site) => createHash('sha256').update(JSON.stringify([site.domain, row])).digest('hex');
const matchesReceipt = (row, site, refs) => refs.some(r => r.id === row.id && r.version === versionOf(row, site));
export const playbookRefs = (packet, site) => (packet.playbook || []).map(row => ({ id: row.id, version: versionOf(row, site) }));

// Called only after a successful report. The receipt is server-side; never use a
// caller's free-form evidence as organizer input. Failures cannot undo a report.
export function applyClaimFeedback(args) {
  const { task, actor, canRead, canContribute } = args;
  if (!canRead || !canContribute || task.status !== 'done' || task.done_by !== actor) return { applied: 0 };
  return applyAuthorizedFeedback({ ...args, round: 'direct' });
}

// Called on first submission, its independent verdict, and retries of either.
// Only the submitter can supply feedback. A verdict cannot add or edit it.
export function settleFeedback({ task, site, opKey, authorized, update }) {
  const receipt = task.dispatch_ops?.find(op => op.delivery && (op.key === opKey || op.delivery.verdict_key === opKey))?.delivery;
  if (!receipt) return { applied: 0 };
  try {
    if (!authorized(receipt.grant, receipt.actor)) return { applied: 0 };
    const effective = receipt.result === 'direct' || receipt.result === 'accept';
    return applyAuthorizedFeedback({ task, site, actor: receipt.actor, round: receipt.round, lessonRefs: receipt.refs,
      feedback: receipt.feedback.filter(row => row.outcome === 'wrong' || effective), update });
  } catch { return { applied: 0, unavailable: true }; }
}

function applyAuthorizedFeedback({ task, site, actor, round, lessonRefs, feedback, update = updateLesson }) {
  const result = { applied: 0 };
  if (!isValidAgentKey(actor) || !taskMatchesSite(task, site) || !Array.isArray(lessonRefs)) return result;
  for (const item of feedback) {
    if (!lessonRefs.some(r => r.id === item.lesson_id)) continue;
    try {
      let changed = false;
      update(item.lesson_id, l => {
        if (l.status !== 'confirmed' || !lessonInScope(l, site) || !matchesReceipt(lessonSummary(l), site, lessonRefs)) return false;
        const used = item.outcome === 'used';
        const text = `${task.id} 经验反馈 ${l.id}：${used ? '已应用' : '待复核'}`;
        const key = `task-lesson:${task.id}:${round}:${versionOf(lessonSummary(l), site)}`;
        if (l.delivery_keys?.includes(key)) return false;
        const entry = addEntry({ text, source: 'cli', key,
          preset: { title: text, type: '记录', project: site.project } });
        changed = applyLessonUse(l, { entryId: entry.id, used, reason: used ? null : clean(item.reason).slice(0, 300) });
        if (changed) l.delivery_keys = [...(l.delivery_keys || []), key];
        return changed;
      }, { by: actor, what: `${task.id} 反馈：${item.outcome}` });
      if (changed) result.applied++;
    } catch {
      result.unavailable = true;
    }
  }
  return result;
}
