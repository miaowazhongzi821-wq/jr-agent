import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { dirs } from '../../src/config.mjs';
import { Index } from '../../src/store.mjs';
import { projectNames, addProject } from '../../src/projects.mjs';
import { proposeTask, withFileLock } from '../../src/tasks.mjs';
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

const taskSummary = t => ({
  id: t.id,
  title: clean(t.title),
  status: t.status,
  project: t.project || null,
  kind: t.kind || null,
  executor: t.executor || null,
  due: t.due || null,
  context: t.context ? clean(t.context) : '',
  done_when: t.done_when ? clean(t.done_when) : null,
});

/**
 * Create (or idempotently replay) a proposed task for an ops-allowlisted site.
 * Shared by both MCP (`propose_followup`) and web flows.
 */
export function proposeInfTask(input, actor = '站长') {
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

  fs.mkdirSync(dirs.state, { recursive: true });
  return withFileLock(path.join(dirs.state, 'dot-irmaa-mcp'), 'Dot IRMAA operations', () => {
    if (!projectNames().includes(resolved.project)) addProject({ name: resolved.project });
    const mark = markerOf(
      'proposal:' + (resolved.domain === LEGACY_SITE ? '' : resolved.domain + ':') + key,
      [title, detail, criteria, due || null],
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
      context: `${detail}\n\n${mark}`,
      done_when: criteria,
      due,
    }, { by: String(actor || '站长').trim() || '站长' });
    return { site: resolved.domain, task: taskSummary(t), duplicate: false };
  });
}
