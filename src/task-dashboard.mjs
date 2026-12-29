import { ASSIGNEES, isValidAssignee, normalizeCheckAt, resolveProposer } from './task-dispatch.mjs';

// Dispatch has already applied the Beijing shift, received replies, manual locks and leases.
// In particular, a historical wait_kind alone must not keep a due check out of the work queue.
const waiting = new Set(['waiting_data', 'waiting_reply', 'observing']);
const metrics = ['created', 'completed', 'backlog', 'blocked', 'overdue', 'waiting', 'review', 'proposed'];
const bjDate = ms => new Date(ms + 8 * 3600_000).toISOString().slice(0, 10);
const stamp = raw => Date.parse(normalizeCheckAt(raw) || '');

export function groupTodos(rows, now = new Date()) {
  const today = bjDate(+now);
  const groups = { proposed: [], overdue: [], today: [], upcoming: [], undated: [], waiting: [] };
  for (const t of rows) {
    if (t.dispatch.state === 'proposed') groups.proposed.push(t);
    else if (waiting.has(t.dispatch.state)) groups.waiting.push(t);
    else if (!t.due) groups.undated.push(t);
    else if (t.due < today) groups.overdue.push(t);
    else if (t.due === today) groups.today.push(t);
    else groups.upcoming.push(t);
  }
  const byDue = (a, b) => a.due.localeCompare(b.due);
  groups.overdue.sort(byDue);
  groups.upcoming.sort(byDue);
  const check = t => t.dispatch.next_check_at ? Date.parse(t.dispatch.next_check_at) : Infinity;
  groups.waiting.sort((a, b) => check(a) - check(b));
  return groups;
}

function completedBy(t) {
  // accept stores the reviewer in done_by. Ignore an old acceptance if a reopened
  // card was closed again later via direct delivery.
  const accepted = Array.isArray(t.review_history) && t.review_history.findLast(e => e?.action === 'accept'
    && (!e.at || stamp(e.at) === stamp(t.done_at)));
  if (accepted?.submitted_by) return accepted.submitted_by;
  const legacyReview = t.done_by && (t.done_by === t.reviewer || t.done_by === t.reviewed_by)
    && (t.reviewed_at ? stamp(t.reviewed_at) === stamp(t.done_at) : t.review_policy !== 'direct');
  if (accepted || legacyReview) return t.assignee;
  return t.done_by === '我' ? 'owner' : t.done_by || t.assignee;
}

// Owner-only projection. Keep only stable actor keys and task IDs for navigation;
// never forward user-supplied labels, titles, evidence, history or claim data.
export function taskDashboard(tasks, rows, { now = new Date(), agents = [] } = {}) {
  const date = bjDate(+now);
  const today = raw => {
    const ms = stamp(raw);
    return Number.isFinite(ms) && bjDate(ms) === date;
  };
  const members = new Map();
  const totals = Object.fromEntries(metrics.map(k => [k, 0]));
  const publishChecks = [], backups = [];
  const member = key => {
    if (!members.has(key)) members.set(key, { key, ...Object.fromEntries(metrics.map(k => [k, []])) });
    return members.get(key);
  };
  const actor = key => isValidAssignee(key) ? key : 'unknown';
  const add = (key, metric, id) => {
    member(key)[metric].push(id);
    totals[metric]++;
  };
  ASSIGNEES.forEach(member);
  for (const a of agents) if (isValidAssignee(a.key)) member(a.key);
  for (const t of tasks) {
    if (today(t.created_at)) add(actor(resolveProposer(t).key), 'created', t.id);
    if (t.status === 'done' && today(t.done_at)) add(actor(completedBy(t)), 'completed', t.id);
  }
  for (const { id, due, dispatch: d } of rows) {
    if (d.publish_review_warning) publishChecks.push(id);
    if (d.backup_candidate && d.state === 'ready') backups.push(id);
    if (d.state === 'proposed') add('proposed', 'proposed', id);
    else if (d.state === 'maybe_done' || d.state === 'publish_review') {
      add(d.block_code === 'no_eligible_reviewer' || !d.assignee ? 'unreviewable' : actor(d.assignee), 'review', id);
    } else if (waiting.has(d.state)) add(actor(d.owner_assignee), 'waiting', id);
    else if (d.state === 'ready' || d.state === 'claimed') {
      const key = actor(d.claimed_by || d.owner_assignee);
      add(key, 'backlog', id);
      if (due && due < date) add(key, 'overdue', id);
    } else add(d.blocked_by === 'owner' ? 'owner' : actor(d.owner_assignee), 'blocked', id);
  }
  return { date, open: rows.length, members: [...members.values()], totals, publishChecks, backups };
}
