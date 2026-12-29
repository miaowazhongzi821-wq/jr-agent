import { effectiveWorkspaceEnv } from './workspace-settings.mjs';
import { DatabaseSync } from 'node:sqlite';
import { isAbsolute, join } from 'node:path';
import { lstatSync, mkdirSync, openSync, closeSync, constants } from 'node:fs';

const identity = { engineId: /^eng_[A-Za-z0-9_-]{1,100}$/, siteId: /^s_[A-Za-z0-9_-]{1,100}$/ };
const host = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/i;
const kinds = new Set(['data', 'rank', 'keyword', 'competitor', 'backlink', 'release']);
const results = new Set(['proposed', 'done', 'blocked']);
const match = (v, r) => typeof v === 'string' && r.test(v);
export const safeText = (v, max) => typeof v === 'string' && v.length <= max && !!v.trim() &&
  !/[<>\p{Cc}\p{Cf}]/u.test(v) &&
  !/(?:https?:\/\/|javascript:|data:text|file:\/\/|\bBearer\s+\S|(?:\b(?:api[-_ ]?key|authorization|secret|password|credential|cookie|token))\s*[:=]|(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AIza)[A-Za-z0-9_-]{8,}|BEGIN [A-Z ]*PRIVATE KEY|[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}|(?:^|\s)(?:\.{1,2}\/|\/(?:home|run|etc|tmp|var|workspace)\/|[A-Z]:\\))/i.test(v);
export const validHost = value => match(value, host) && value.length <= 253 &&
  !/\.(?:localhost|local|lan|internal|onion|invalid|test|example)$/i.test(value);
const keyPattern = /^[a-z0-9][a-z0-9._:-]{0,119}$/i;
const issue = (status, reason) => ({ status, reason });
const validPair = (engineId, siteId) => match(engineId, identity.engineId) && match(siteId, identity.siteId);

function parseSites(env) {
  const raw = env.DOT_OPS_SITES_JSON;
  if (!raw) return null;
  if (typeof raw !== 'string' || raw.length > 64000) throw Error();
  const source = JSON.parse(raw);
  if (!Array.isArray(source) || source.length > 100) throw Error();
  const seen = new Set();
  return source.map(({ engineId, siteId, domain, label }) => {
    const id = engineId + '/' + siteId;
    if (!validPair(engineId, siteId) || !validHost(domain) || !safeText(label, 120) || seen.has(id)) throw Error();
    seen.add(id);
    return { engineId, siteId, domain: domain.toLowerCase(), label: label.trim() };
  });
}

export function opsSites(env = effectiveWorkspaceEnv()) {
  try { return parseSites(env) ?? []; } catch { return []; }
}

function setup(env) {
  let sites;
  try { sites = parseSites(env); }
  catch { return issue('error', 'invalid_ops_site_configuration'); }
  const root = env.JOT_DATA;
  if (!sites?.length || !root) return issue('not_configured', 'ops_configuration_required');
  if (typeof root !== 'string' || !isAbsolute(root)) return issue('error', 'invalid_ops_storage_configuration');
  return { status: 'ready', sites, root };
}

function withDb(root, write, action) {
  const file = join(root, 'ops-ledger.sqlite');
  if (write) {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const fd = openSync(file, constants.O_CREAT | constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    closeSync(fd);
  }
  let stat;
  try { stat = lstatSync(file); } catch (e) { if (!write && e.code === 'ENOENT') return null; throw e; }
  if (!stat.isFile() || stat.nlink !== 1 || (process.platform !== 'win32' && (stat.mode & 0o077))) throw Error();
  const db = new DatabaseSync(file, { readOnly: !write });
  try {
    db.exec('PRAGMA busy_timeout=3000');
    if (write) db.exec(`CREATE TABLE IF NOT EXISTS entries(
      id INTEGER PRIMARY KEY, engine_id TEXT NOT NULL, site_id TEXT NOT NULL,
      kind TEXT NOT NULL, item_key TEXT NOT NULL, payload TEXT NOT NULL,
      created_at TEXT NOT NULL, proposed_payload TEXT, UNIQUE(engine_id, site_id, kind, item_key)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS ops_entry_site_recent ON entries(engine_id, site_id, id DESC);
    CREATE TABLE IF NOT EXISTS ops_release_dates (
      entry_id INTEGER PRIMARY KEY, occurred_at TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS ops_completions (
      entry_id INTEGER PRIMARY KEY, occurred_at TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS entry_actors (
      entry_id INTEGER PRIMARY KEY, agent_key TEXT NOT NULL, agent_label TEXT NOT NULL
    ) STRICT;`);
    else if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='entries'").get()) return null;
    return action(db);
  } finally { db.close(); }
}
// The digest shares the private volume, not a site's activity stream. Do not
// project these tables through the site dashboard or its recent-items limit.
export function withDailyDb(env, write, action) {
  const state = setup(env);
  if (state.status !== 'ready') return null;
  const root = lstatSync(state.root);
  if (!root.isDirectory() || (root.mode & 0o077)) throw Error('Private data directory required.');
  return withDb(state.root, write, action);
}

export function dailyOpsRows(db, sites, start, end) {
  const allowed = new Map(sites.map(s => [s.engineId + '/' + s.siteId, s]));
  // A proposal's created_at is immutable and is not the date it was done.
  // Older transitions lack a completion timestamp. Never date them by guess.
  // A general ops payload is not a registry receipt. Only trust the first two
  // events on this exact entry, never a subsequent verification or note.
  const history = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='backlink_events'").get()
    ? db.prepare(`SELECT b.id,b.action,b.actor,b.note,b.updated_at FROM backlink_events b
        JOIN entry_actors a ON a.entry_id=b.entry_id AND a.agent_key='antigravity'
        WHERE b.entry_id=? ORDER BY b.id LIMIT 2`) : null;
  const rows = db.prepare(`SELECT e.id,engine_id,site_id,kind,item_key,payload,proposed_payload,created_at,
      CASE WHEN kind='release' THEN r.occurred_at WHEN proposed_payload IS NULL THEN created_at ELSE c.occurred_at END AS event_at
    FROM entries e LEFT JOIN ops_completions c ON c.entry_id=e.id
    LEFT JOIN ops_release_dates r ON r.entry_id=e.id
    WHERE NOT (kind='data' AND item_key LIKE 'bl-index-%')
      AND ((event_at >= ? AND event_at < ?) OR (event_at IS NULL AND created_at < ? AND (kind<>'release' OR created_at >= ?)))
    ORDER BY e.id`).all(start, end, end, start);
  const entries = [];
  let partial = rows.length === 0;
  for (const row of rows) {
    const site = allowed.get(row.engine_id + '/' + row.site_id);
    if (!site) { partial = true; continue; }
    try {
      const entry=toEntry(row, site);
      if (!row.event_at) { if(entry.result==='done') partial=true; continue; }
      if (entry.kind === 'backlink' && /^bl1:/i.test(entry.key) && entry.result === 'done') {
        const [reserve, receipt] = history?.all(row.id) ?? [];
        const proposed = row.proposed_payload && toEntry({ ...row, payload: row.proposed_payload }, site);
        const source = entry.key.slice(4);
        if (!proposed || proposed.kind !== 'backlink' || proposed.result !== 'proposed' ||
            row.kind !== entry.kind || row.item_key !== entry.key || proposed.key !== entry.key ||
            proposed.title !== entry.title || !validHost(source) || /^www\./i.test(source) ||
            entry.key !== 'bl1:' + source.toLowerCase() || source === site.domain.replace(/^www\./, '') ||
            reserve?.action !== 'reserve' || reserve.actor !== 'antigravity' || reserve.note !== proposed.summary ||
            reserve.updated_at !== entry.createdAt || receipt?.actor !== 'antigravity' ||
            !['submit', 'live'].includes(receipt.action) || receipt.note !== entry.summary ||
            receipt.updated_at !== row.event_at || Date.parse(row.event_at) < Date.parse(entry.createdAt)) {
          partial = true;
          continue;
        }
        // toEntry/encode never accepts this field from user-supplied JSON.
        entry.registryReceipt = { id: receipt.id, action: receipt.action, actor: receipt.actor, source, reserveNote: reserve.note };
      }
      entries.push({...entry, occurredAt:row.event_at, ...(entry.kind==='release' ? {releaseCreatedAt:row.event_at} : {})});
    } catch { partial = true; }
  }
  return { entries, partial };
}

function safeUrl(raw, site, kind) {
  if (typeof raw !== 'string' || raw.length > 500 || !/^https:\/\//i.test(raw) ||
      /[%\\?#\s<>\p{Cc}\p{Cf}]/u.test(raw)) throw Error();
  const url = new URL(raw);
  if (!validHost(url.hostname) || url.port || url.username || url.password ||
      !/^\/[a-z0-9_./~-]*$/i.test(url.pathname) ||
      /(?:^|\/)(?:reset|private|credentials?|secrets?|auth|tokens?|oauth|callback)(?:\/|$)/i.test(url.pathname) ||
      /(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AIza)[A-Za-z0-9_-]{8,}/i.test(url.pathname)) throw Error();
  if (kind === 'release' && url.hostname.replace(/^www\./, '') !== site.domain.replace(/^www\./, '')) throw Error();
  return url.href;
}
function encode(input, site) {
  const { kind, key, title, summary, urls = [], releaseVersion, result = 'proposed' } = input;
  if (!kinds.has(kind) || !match(key, keyPattern) || !safeText(key, 120) ||
      !safeText(title, 140) || !safeText(summary, 1200) || !results.has(result) ||
      !Array.isArray(urls) || urls.length > 10 ||
      (releaseVersion !== undefined && (kind !== 'release' || !Number.isSafeInteger(releaseVersion) || releaseVersion < 1))) throw Error();
  const normalizedUrls = [...new Set(urls.map(value => safeUrl(value, site, kind)))].sort();
  if (kind === 'release' && (result !== 'done' || !releaseVersion || key !== 'release-v' + releaseVersion || !normalizedUrls.length)) throw Error();
  return { kind, key, title: title.trim(), summary: summary.trim(), urls: normalizedUrls, result,
    ...(releaseVersion === undefined ? {} : { releaseVersion }) };
}
export function toEntry(row, site) {
  const createdAt = row.created_at;
  if (typeof createdAt !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(createdAt)) throw Error();
  return { engineId: site.engineId, siteId: site.siteId, ...encode(JSON.parse(row.payload), site), createdAt };
}

export function readOpsDashboard({ env = effectiveWorkspaceEnv(), engineId, siteId, limit = 30 } = {}) {
  const state = setup(env);
  const empty = { sites: [], entries: [] };
  if (state.status !== 'ready') return { ...empty, ...state };
  const scoped = engineId !== undefined || siteId !== undefined;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100 || (scoped && !validPair(engineId, siteId))) {
    return { ...empty, ...issue('error', 'invalid_ops_query') };
  }
  const sites = scoped ? state.sites.filter(s => s.engineId === engineId && s.siteId === siteId) : state.sites;
  if (!sites.length) return { ...empty, ...issue('error', 'ops_site_not_allowed') };
  try {
    const entries = withDb(state.root, false, db => {
      const siteFilter = sites.map(() => '(engine_id=? AND site_id=?)').join(' OR ');
      const selected = db.prepare(`SELECT engine_id,site_id,payload,created_at FROM entries
        WHERE ${siteFilter} ORDER BY id DESC LIMIT ?`).all(...sites.flatMap(s => [s.engineId, s.siteId]), limit);
      const siteMap = new Map(sites.map(s => [s.engineId + '/' + s.siteId, s]));
      return selected.map(row => toEntry(row, siteMap.get(row.engine_id + '/' + row.site_id)));
    }) ?? [];
    return { status: 'ready', sites, entries };
  } catch { return { ...empty, ...issue('error', 'ops_storage_unavailable') }; }
}

// A verified retry must work even when >100 newer rows have pushed the
// original out of the dashboard. This lookup never creates or changes a row.
export function recordedRelease(site, key, env) {
  const state = setup(env);
  if (state.status !== 'ready') return false;
  return withDb(state.root, false, db => Boolean(db.prepare(`SELECT 1 FROM entries
    WHERE engine_id=? AND site_id=? AND kind='release' AND item_key=?`).get(site.engineId, site.siteId, key)));
}

function normalizeActorMeta(actor) {
  if (!actor || typeof actor !== 'object') return null;
  const rawKey = typeof actor.agentKey === 'string' ? actor.agentKey.trim() : '';
  const rawLabel = typeof actor.agentLabel === 'string' ? actor.agentLabel.replace(/[\x00-\x1f\x7f<>]/g, '').trim() : '';
  if (!rawKey || !/^[a-z0-9_-]{1,40}$/i.test(rawKey)) return null;
  return { agentKey: rawKey.toLowerCase(), agentLabel: (rawLabel || rawKey).slice(0, 40) };
}

export function readAllOpsEntries({ env = effectiveWorkspaceEnv(), limit = 2000 } = {}) {
  const state = setup(env);
  const empty = { sites: [], entries: [] };
  if (state.status !== 'ready') return { ...empty, ...state };
  const cap = Number.isInteger(limit) ? Math.min(5000, Math.max(1, limit)) : 2000;
  try {
    const entries = withDb(state.root, false, db => {
      const hasTable = (name) => !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name);
      const hasActors = hasTable('entry_actors');
      const hasRelDates = hasTable('ops_release_dates');
      const hasCompletions = hasTable('ops_completions');
      const siteMap = new Map(state.sites.map(s => [s.engineId + '/' + s.siteId, s]));
      const actorCols = hasActors ? 'a.agent_key, a.agent_label' : 'NULL AS agent_key, NULL AS agent_label';
      const relJoin = hasRelDates ? 'LEFT JOIN ops_release_dates r ON r.entry_id = e.id' : '';
      const compJoin = hasCompletions ? 'LEFT JOIN ops_completions c ON c.entry_id = e.id' : '';
      const actorJoin = hasActors ? 'LEFT JOIN entry_actors a ON a.entry_id = e.id' : '';
      const occurredExpr = hasRelDates && hasCompletions
        ? `CASE WHEN e.kind='release' AND r.occurred_at IS NOT NULL THEN r.occurred_at WHEN e.proposed_payload IS NOT NULL AND c.occurred_at IS NOT NULL THEN c.occurred_at ELSE e.created_at END`
        : hasRelDates
          ? `CASE WHEN e.kind='release' AND r.occurred_at IS NOT NULL THEN r.occurred_at ELSE e.created_at END`
          : 'e.created_at';
      const rows = db.prepare(`SELECT e.id, e.engine_id, e.site_id, e.payload, e.created_at,
        ${occurredExpr} AS occurred_at, ${actorCols}
        FROM entries e ${relJoin} ${compJoin} ${actorJoin}
        WHERE NOT (e.kind='data' AND e.item_key LIKE 'bl-index-%')
        ORDER BY e.id DESC LIMIT ?`).all(cap);
      const out = [];
      for (const row of rows) {
        const site = siteMap.get(row.engine_id + '/' + row.site_id);
        if (!site) continue;
        try {
          const entry = toEntry(row, site);
          out.push({
            ...entry,
            rowId: row.id,
            occurredAt: typeof row.occurred_at === 'string' && row.occurred_at ? row.occurred_at : entry.createdAt,
            domain: site.domain,
            siteLabel: site.label,
            agentKey: typeof row.agent_key === 'string' && row.agent_key ? row.agent_key : null,
            agentLabel: typeof row.agent_label === 'string' && row.agent_label ? row.agent_label : null,
          });
        } catch { /* skip malformed historical row */ }
      }
      return out;
    }) ?? [];
    return { status: 'ready', sites: state.sites, entries };
  } catch { return { ...empty, ...issue('error', 'ops_storage_unavailable') }; }
}

export function recordOpsEntry(input = {}, { env = effectiveWorkspaceEnv(), verifiedRelease = null, actor = null } = {}) {
  const state = setup(env);
  if (state.status !== 'ready') return state;
  if (!input || !validPair(input.engineId, input.siteId)) return issue('error', 'invalid_ops_entry');
  const site = state.sites.find(s => s.engineId === input.engineId && s.siteId === input.siteId);
  if (!site) return issue('error', 'ops_site_not_allowed');
  let item;
  try {
    if (Object.keys(input).some(k => !['engineId','siteId','kind','key','title','summary','urls','releaseVersion','result'].includes(k))) throw Error();
    item = encode(input, site);
  } catch { return issue('error', 'invalid_ops_entry'); }
  // Neither another kind nor another spelling may mint, change or replace a lock/index.
  if (/^(?:bl1:|bl-index-)/i.test(item.key)) return issue('error', 'reserved_ops_key');
  try {
    return withDb(state.root, true, db => transaction(db, true, () =>
      saveEntry(db, site, item, actor, verifiedRelease, new Date().toISOString())));
  } catch { return issue('error', 'ops_storage_unavailable'); }
}

function transaction(db, write, action) {
  db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN');
  try {
    const answer = action();
    db.exec('COMMIT');
    return answer;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

// Called inside an existing transaction, including registry check-and-set. Never
// open a second connection between checking history and recording a reservation.
function saveEntry(db, site, item, actor, verifiedRelease, now) {
  const actorMeta = normalizeActorMeta(actor);
  const payload = JSON.stringify(item);
  const values = [site.engineId, site.siteId, item.kind, item.key];
  const existing = db.prepare('SELECT id,payload,proposed_payload,created_at FROM entries WHERE engine_id=? AND site_id=? AND kind=? AND item_key=?').get(...values);
  if (existing && (existing.payload === payload || existing.proposed_payload === payload)) {
    return { status: 'ready', entry: toEntry(existing, site), duplicate: true };
  }
  let id;
  if (!existing) {
    id = db.prepare('INSERT INTO entries(engine_id,site_id,kind,item_key,payload,created_at) VALUES(?,?,?,?,?,?)')
      .run(...values, payload, now).lastInsertRowid;
    // Internal verified source only; payload and dedup semantics stay unchanged.
    const at = verifiedRelease?.releaseCreatedAt;
    if (item.kind === 'release' && verifiedRelease?.liveVersion === item.releaseVersion
      && typeof at === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(at)
      && Number.isFinite(Date.parse(at)) && Date.parse(at) <= Date.parse(now)
      && new Date(at).toISOString().slice(0,19) === at.slice(0,19)) {
      db.prepare('INSERT INTO ops_release_dates VALUES(?,?)').run(id, new Date(at).toISOString());
    }
  } else {
    const prior = toEntry(existing, site);
    if (prior.result !== 'proposed' || item.result === 'proposed' || prior.title !== item.title) {
      return issue('error', 'ops_entry_conflict');
    }
    id = existing.id;
    db.prepare('UPDATE entries SET payload=?, proposed_payload=? WHERE id=?').run(payload, existing.payload, id);
    if (item.result === 'done') db.prepare('INSERT INTO ops_completions(entry_id,occurred_at) VALUES(?,?)').run(id, now);
  }
  if (actorMeta) {
    db.prepare('INSERT OR REPLACE INTO entry_actors(entry_id,agent_key,agent_label) VALUES(?,?,?)')
      .run(id, actorMeta.agentKey, actorMeta.agentLabel);
  }
  return { status: 'ready', entry: toEntry({ payload, created_at: existing?.created_at ?? now }, site),
    duplicate: false, ...(existing ? { updated: true } : {}) };
}

export function withBacklinkLedger(env, { engineId, siteId }, write, action) {
  const state = setup(env);
  if (state.status !== 'ready') return state;
  const scoped = write || engineId !== undefined || siteId !== undefined;
  if (scoped && !validPair(engineId, siteId)) return issue('error', 'invalid_ops_query');
  const sites = scoped ? state.sites.filter(s => s.engineId === engineId && s.siteId === siteId) : state.sites;
  if (!sites.length) return issue('error', 'ops_site_not_allowed');
  try {
    return withDb(state.root, write, db => transaction(db, write, () => {
      const save = (entry, actor, now) => saveEntry(db, sites[0], encode(entry, sites[0]), actor, null, now);
      return action(db, sites, save);
    })) ?? action(null, sites);
  } catch { return issue('error', 'ops_storage_unavailable'); }
}
