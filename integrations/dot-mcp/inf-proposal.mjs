import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { dirs } from '../../src/config.mjs';
import { Index } from '../../src/store.mjs';
import { projectNames, addProject } from '../../src/projects.mjs';
import { proposeTask, taskDispatch, withFileLock } from '../../src/tasks.mjs';
import { ASSIGNEES, WAIT_KINDS, WORK_TYPES, normalizeCheckAt, isValidAssignee } from '../../src/task-dispatch.mjs';
import { CUSTOM_AGENT_KEY_RE } from './mcp-policy.mjs';
import { listMcpAgents } from './mcp-tokens.mjs';
import { redact } from '../../src/redact.mjs';
import { opsSites } from './ops-ledger.mjs';

const LEGACY_SITE = 'irmaacalc.xyz';
const LEGACY_PROJECT = 'IRMAA Calc';
const KEY_RE = /^[a-zA-Z0-9._:-]{1,90}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const digest = v => createHash('sha256').update(v).digest('hex');
const markerOf = (key, value) => `[dot-op:${digest(key)}:${digest(JSON.stringify(value))}]`;
const matchesKey = (field, marker) => String(field || '').includes(marker.slice(0, marker.lastIndexOf(':') + 1));
const clean = v => redact(String(v)).text;

function safe(v) {
  const raw = String(v);
  if (redact(raw).hits > 0 || /\[dot-op:|<\/?(?:script|iframe)\b|-----BEGIN [A-Z ]+PRIVATE KEY-----/i.test(raw)) {
    throw new Error('Sensitive or unsupported text. Save a short, non-secret summary instead.');
  }
  return raw;
}

function validDate(s) {
  if (typeof s !== 'string' || !DATE_RE.test(s)) throw new Error('Use an existing calendar date.');
  const d = new Date(`${s}T00:00:00.000Z`);
  if (Number.isNaN(+d) || d.toISOString().slice(0, 10) !== s) throw new Error('Use an existing calendar date.');
  return s;
}

function boundedText(v, field, max) {
  if (typeof v !== 'string') throw new Error(`${field} is required.`);
  const s = v.trim();
  if (!s || s.length > max) throw new Error(`${field} must be 1..${max} characters.`);
  return safe(s);
}

/**
 * Resolve an ops-allowlisted domain to its project mapping.
 * Preserves legacy IRMAA Calc project name mapping when present.
 */
export function resolveOpsSite(domain) {
  const d = String(domain || '').trim().toLowerCase();
  const hit = opsSites().find(x => x.domain === d);
  if (d === LEGACY_SITE && projectNames().includes(LEGACY_PROJECT)) {
    return { domain: d, project: LEGACY_PROJECT, label: hit?.label || 'IRMAA Calc 2027' };
  }
  if (hit) return { domain: d, project: hit.label, label: hit.label };
  throw new Error('Site is outside the authorized ops allowlist.');
}

const projectMatches = (taskProject, resolved) =>
  taskProject === resolved.project || (resolved.domain === LEGACY_SITE && taskProject === LEGACY_PROJECT);

const taskSummary = t => {
  const d = taskDispatch(t);
  return {
    id: t.id,
    title: clean(t.title),
    status: t.status,
    project: t.project || null,
    kind: t.kind || null,
    executor: t.executor || null,
    due: t.due || null,
    proposer: d.proposer,
    proposer_label: d.proposer_label,
    work_type: d.work_type,
    work_type_label: d.work_type_label,
    suggested_assignee: d.suggested_assignee,
    owner_confirmed_at: d.owner_confirmed_at,
    owner_confirmed_revision: d.owner_confirmed_revision,
    assignee: d.assignee,
    assignee_label: d.assignee_label,
    owner_assignee: d.owner_assignee,
    owner_assignee_label: d.owner_assignee_label,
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
    publish_review_id: d.publish_review_id,
    publish_revision: d.publish_revision,
    publish_evidence: d.publish_evidence ? clean(d.publish_evidence) : null,
    publish_owner: d.publish_owner,
    publish_reviewer: d.publish_reviewer,
    publish_reviewer_label: d.publish_reviewer_label,
    publish_reviewed_by: d.publish_reviewed_by,
    publish_review_reason: d.publish_review_reason ? clean(d.publish_review_reason) : null,
    reviewer: d.reviewer,
    reviewer_label: d.reviewer_label,
    review_id: d.review_id,
    review_evidence: d.review_evidence ? clean(d.review_evidence) : null,
    blocked_by: d.blocked_by,
    owner_lock_source: d.owner_lock_source || null,
    tag: d.tag,
    tag_label: d.tag_label,
    actionable: d.actionable,
    dispatch_state: d.state,
    state_label: d.state_label,
    allowed_actions: d.allowed_actions,
    next_actor: d.next_actor,
    wait_kind: d.wait_kind,
    wait_event: d.wait_event ? clean(d.wait_event) : null,
    next_check_at: d.next_check_at,
    next_check_bj: d.next_check_bj,
    next_action: d.next_action ? clean(d.next_action) : null,
    reply_at: d.reply_at,
    claimed_by: d.claimed_by,
    claim_until: d.claim_until,
    reason: d.reason ? clean(d.reason) : null,
    done_when: t.done_when ? clean(t.done_when) : null,
    evidence: t.evidence ? clean(t.evidence) : null,
    ...(t.review_decision ? {
      review_decision: t.review_decision,
      reviewed_by: t.reviewed_by || null,
      reviewed_at: t.reviewed_at || null,
      review_reason: t.review_reason ? clean(t.review_reason) : null,
    } : {}),
  };
};

/**
 * Create (or idempotently replay) a proposed task for an ops-allowlisted site.
 * Shared by both MCP (`propose_followup`) and web flows.
 */
export function proposeInfTask(input, actor = '站长', { proposedBy = null } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('Invalid proposal input.');
  }
  const resolved = resolveOpsSite(input.site);
  const key = typeof input.key === 'string' ? input.key.trim() : '';
  if (!KEY_RE.test(key)) {
    throw new Error('Invalid operation key (must match /^[a-zA-Z0-9._:-]{1,90}$/).');
  }
  const title = boundedText(input.title, 'title', 60);
  const detail = boundedText(input.detail, 'detail', 2000);
  const criteria = boundedText(input.acceptance, 'acceptance', 1000);
  const due = input.due === undefined || input.due === null || input.due === '' ? undefined : validDate(input.due);
  const assignee = input.assignee && isValidAssignee(input.assignee) ? input.assignee : undefined;
  if (input.assignee !== undefined && input.assignee !== null && input.assignee !== '' && !assignee) {
    throw new Error(`assignee must be one of ${ASSIGNEES.join(', ')} or a registered agent key.`);
  }
  if (assignee && CUSTOM_AGENT_KEY_RE.test(assignee)) {
    const known = listMcpAgents().some(a => a.key === assignee);
    if (!known) throw new Error('Unknown custom agent assignee.');
  }
  const blockedBy = input.blocked_by === 'owner' ? 'owner' : undefined;
  if (input.blocked_by !== undefined && input.blocked_by !== null && input.blocked_by !== '' && !blockedBy) {
    throw new Error('blocked_by must be owner.');
  }
  const waitKind = input.wait_kind && WAIT_KINDS.includes(input.wait_kind) ? input.wait_kind : undefined;
  if (input.wait_kind !== undefined && input.wait_kind !== null && input.wait_kind !== '' && !waitKind) {
    throw new Error(`wait_kind must be one of ${WAIT_KINDS.join(', ')}.`);
  }
  const nextCheckAt = input.next_check_at === undefined || input.next_check_at === null || input.next_check_at === ''
    ? undefined
    : normalizeCheckAt(input.next_check_at, { assignee: assignee || 'huangdou' });
  if (input.next_check_at !== undefined && input.next_check_at !== null && input.next_check_at !== '' && !nextCheckAt) {
    throw new Error('next_check_at must be YYYY-MM-DD or valid ISO datetime.');
  }
  const reviewPolicy = input.review_policy === undefined || input.review_policy === null || input.review_policy === ''
    ? undefined
    : (['direct', 'release'].includes(String(input.review_policy)) ? String(input.review_policy) : undefined);
  if (input.review_policy !== undefined && input.review_policy !== null && input.review_policy !== '' && !reviewPolicy) {
    throw new Error('review_policy must be direct or release.');
  }
  const publishRequired = input.publish_required === undefined || input.publish_required === null
    ? undefined
    : Boolean(input.publish_required);
  if (input.publish_required !== undefined && input.publish_required !== null && typeof input.publish_required !== 'boolean') {
    throw new Error('publish_required must be a boolean.');
  }
  const reviewer = input.reviewer === undefined || input.reviewer === null || input.reviewer === ''
    ? undefined
    : (isValidAssignee(String(input.reviewer)) && String(input.reviewer) !== 'owner' ? String(input.reviewer) : undefined);
  if (input.reviewer !== undefined && input.reviewer !== null && input.reviewer !== '' && !reviewer) {
    throw new Error('reviewer must be a valid agent key.');
  }
  const waitEvent = input.wait_event ? boundedText(input.wait_event, 'wait_event', 300) : undefined;
  const nextAction = input.next_action ? boundedText(input.next_action, 'next_action', 300) : undefined;
  const workType = input.work_type === undefined || input.work_type === null || input.work_type === ''
    ? undefined
    : String(input.work_type).trim();
  if (workType !== undefined && !WORK_TYPES.includes(workType)) {
    throw new Error(`work_type must be one of: ${WORK_TYPES.join(', ')}.`);
  }
  const hasNewDispatch = workType !== undefined || assignee !== undefined || blockedBy !== undefined || reviewPolicy !== undefined || reviewer !== undefined || waitKind !== undefined || nextCheckAt !== undefined || waitEvent !== undefined || nextAction !== undefined;
  const trustedProposer = isValidAssignee(proposedBy) && proposedBy !== 'owner' ? proposedBy : null;
  const autoOpen = Boolean(trustedProposer && reviewPolicy === 'direct' && blockedBy !== 'owner' && assignee !== 'owner');

  fs.mkdirSync(dirs.state, { recursive: true });
  return withFileLock(path.join(dirs.state, 'dot-irmaa-mcp'), 'Dot IRMAA operations', () => {
    if (!projectNames().includes(resolved.project)) addProject({ name: resolved.project });
    const sig = hasNewDispatch
      ? [title, detail, criteria, due || null, assignee || null, blockedBy || null, waitKind || null, nextCheckAt || null, waitEvent || null, nextAction || null, ...(reviewPolicy !== undefined || reviewer !== undefined ? [reviewPolicy || null, reviewer || null] : []), ...(publishRequired !== undefined ? [publishRequired] : []), ...(workType !== undefined ? [workType] : [])]
      : [title, detail, criteria, due || null];
    const mark = markerOf(
      'proposal:' + (resolved.domain === LEGACY_SITE ? '' : resolved.domain + ':') + key,
      sig,
    );
    const ix = new Index();
    ix.refresh();
    const existing = ix.allTasks().find(t => projectMatches(t.project, resolved) && matchesKey(t.context, mark));
    if (existing) {
      if (!String(existing.context || '').includes(mark)) {
        throw new Error('Operation key already used with different follow-up content.');
      }
      return { site: resolved.domain, task: taskSummary(existing), duplicate: true };
    }
    const t = proposeTask({
      title,
      project: resolved.project,
      kind: 'check',
      executor: 'agent',
      ...(workType ? { work_type: workType } : {}),
      ...(assignee ? { assignee } : {}),
      ...(blockedBy ? { blocked_by: blockedBy } : {}),
      ...(reviewPolicy ? { review_policy: reviewPolicy } : {}),
      ...(publishRequired !== undefined ? { publish_required: publishRequired } : {}),
      ...(reviewer ? { reviewer } : {}),
      ...(waitKind ? { wait_kind: waitKind } : {}),
      ...(nextCheckAt ? { next_check_at: nextCheckAt } : {}),
      ...(waitEvent ? { wait_event: waitEvent } : {}),
      ...(nextAction ? { next_action: nextAction } : {}),
      context: `${detail}\n\n${mark}`,
      done_when: criteria,
      due,
    }, { by: String(actor || '站长').trim() || '站长', proposedBy: trustedProposer, autoOpen });
    return { site: resolved.domain, task: taskSummary(t), duplicate: false };
  });
}
