import { effectiveWorkspaceEnv } from './workspace-settings.mjs';
import { safeText, toEntry, validHost, withBacklinkLedger } from './ops-ledger.mjs';

const indexKey = 'bl-index-20261229';
const states = ['historical', 'reserved', 'submitted', 'live', 'uncertain', 'blocked'];
const next = new Map([
  ['reserve', 'reserved'], ['submit', 'submitted'], ['live', 'live'],
  ['uncertain', 'uncertain'], ['blocked', 'blocked'], ['hold', 'blocked'],
]);
const legacy = { proposed: 'reserved', done: 'submitted', blocked: 'blocked' };
const opsResult = action => action === 'reserve' ? 'proposed' : ['submit', 'live'].includes(action) ? 'done' : 'blocked';
const knownActors = new Set(['antigravity', 'landun', 'huangdou', 'dun', 'owner']);
const error = reason => ({ status: 'error', reason });
const fields = (input, names) => input && typeof input === 'object' && !Array.isArray(input) &&
  Object.keys(input).every(key => names.includes(key));

// A directory host, not an arbitrary URL, is the key. Never retain paths,
// query strings, credentials, ports or user-controlled protocols in the ledger.
function normalizeSource(raw) {
  if (typeof raw !== 'string' || raw.length > 500 || /[\\@\s<>\p{Cc}\p{Cf}]/u.test(raw)) return null;
  const bare = raw.replace(/^https?:\/\//i, '');
  if (!safeText(bare, 500)) return null;
  const source = bare.split(/[/?#]/, 1)[0].toLowerCase().replace(/^(?:www\.)+/, '').replace(/\.$/, '');
  // The existing ops key (bl1: + host) is limited to 120 characters.
  return validHost(source) && source.length <= 116 && !source.endsWith('-') ? source : null;
}

function itemFor(site, source, status, actor, updatedAt, note) {
  if (!Number.isFinite(Date.parse(updatedAt)) || new Date(updatedAt).toISOString() !== updatedAt) throw Error();
  return { engineId: site.engineId, siteId: site.siteId, site: site.domain, source, status,
    actor: knownActors.has(actor) ? actor : null, updatedAt, note };
}

function parseIndex(row, site, locks) {
  const { kind, key, title, summary } = toEntry(row, site);
  if (kind !== row.kind || key !== row.item_key) throw Error();
  const split = summary.lastIndexOf('：');
  const expected = title.match(/(\d+)\s*组/);
  if (split < 0) throw Error();
  const tail = summary.slice(split + 1).trim();
  if (!tail && expected?.[1] === '0') return;
  const hosts = tail.split(/\s+/);
  for (const token of hosts) {
    const source = normalizeSource(token);
    if (!source || /[/?#]/.test(token)) throw Error();
    locks.set(source, { item: itemFor(site, source, 'historical', row.agent_key, row.created_at, '历史禁投索引，非上线证明') });
  }
  if (expected && Number(expected[1]) !== locks.size) throw Error();
}

// Query only the exact authorized pairs. There is deliberately no dashboard
// limit here: search, counts, and every write must see the entire history.
function snapshot(db, sites) {
  const has = name => db?.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name);
  const actors = has('entry_actors');
  const completions = has('ops_completions');
  const select = db?.prepare(`SELECT e.id, e.item_key, e.kind, e.payload, e.created_at,
      ${actors ? 'a.agent_key' : 'NULL AS agent_key'},
      ${completions ? 'c.occurred_at' : 'NULL AS occurred_at'} FROM entries e
      ${actors ? 'LEFT JOIN entry_actors a ON a.entry_id=e.id' : ''}
      ${completions ? 'LEFT JOIN ops_completions c ON c.entry_id=e.id' : ''}
      WHERE e.engine_id=? AND e.site_id=? AND
      ((e.kind='data' AND lower(e.item_key) IN (?,?)) OR (e.kind='backlink' AND e.item_key LIKE 'bl1:%'))`);
  const events = has('backlink_events') ? db.prepare(`SELECT action, actor, note, updated_at
    FROM backlink_events WHERE entry_id=? ORDER BY id`) : null;
  return sites.map(site => {
    const rows = select?.all(site.engineId, site.siteId, indexKey, indexKey + '-v2') ?? [];
    const locks = new Map();
    const indices = rows.filter(row => row.kind === 'data');
    const corrected = indices.filter(row => row.item_key.toLowerCase().endsWith('-v2'));
    const effective = corrected.length ? corrected : indices;
    if (effective.length > 1) throw Error();
    if (effective.length) parseIndex(effective[0], site, locks);
    for (const row of rows) {
      if (row.kind !== 'backlink') continue;
      const entry = toEntry(row, site);
      const source = normalizeSource(row.item_key.slice(4));
      if (!source || entry.kind !== row.kind || entry.key !== row.item_key) throw Error();
      const history = events?.all(row.id) ?? [];
      const last = history.at(-1);
      if (last && (!next.has(last.action) || !mayAct({ agentKey: last.actor }, last.action) ||
          opsResult(last.action) !== entry.result || !safeText(last.note, 500))) throw Error();
      const status = last ? next.get(last.action) : legacy[entry.result];
      const item = itemFor(site, source, status, last?.actor ?? row.agent_key,
        last?.updated_at ?? row.occurred_at ?? row.created_at, last?.note ?? '旧版外链记录');
      const prior = locks.get(source);
      if (prior && (prior.item.status !== 'historical' || status === 'reserved')) {
        // Do not resolve duplicate aliases or an old proposal vs. a static lock by guessing.
        locks.set(source, { item: { ...item, status: 'blocked', actor: null, note: '历史记录冲突，暂停并人工核查' } });
      } else {
        locks.set(source, { item, entry, id: row.id, history, owner: row.agent_key });
      }
    }
    return { site: { ...site, hasIndex: !!effective.length }, locks };
  });
}

export function listBacklinkRegistry(input = {}, { env = effectiveWorkspaceEnv() } = {}) {
  if (!fields(input, ['engineId', 'siteId', 'source', 'q', 'status', 'limit', 'offset'])) return error('invalid_backlink_query');
  const { q, status, limit = 50, offset = 0 } = input;
  const source = normalizeSource(input.source);
  if ((input.source !== undefined && !source) || (q !== undefined && !safeText(q, 120)) ||
      (status !== undefined && !states.includes(status)) || !Number.isSafeInteger(limit) || limit < 1 || limit > 100 ||
      !Number.isSafeInteger(offset) || offset < 0) return error('invalid_backlink_query');
  const needle = q?.trim().toLowerCase();
  return withBacklinkLedger(env, input, false, (db, sites) => {
    let groups;
    try { groups = snapshot(db, sites); } catch { return error('invalid_backlink_history'); }
    const counts = Object.fromEntries(states.map(key => [key, 0]));
    const items = [];
    for (const group of groups) {
      for (const { item } of group.locks.values()) {
        if ((source && source !== item.source) || (status && status !== item.status)) continue;
        if (needle && ![item.site, item.source, item.note, group.site.label].some(v => v.toLowerCase().includes(needle))) continue;
        counts[item.status]++;
        items.push(item);
      }
    }
    items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.source.localeCompare(b.source) ||
      a.engineId.localeCompare(b.engineId) || a.siteId.localeCompare(b.siteId));
    return { status: 'ready', sites: groups.map(group => group.site), items: items.slice(offset, offset + limit), total: items.length, counts };
  });
}

function mayAct(actor, action) {
  if (actor?.agentKey === 'owner') return action === 'hold' && actor.transport === undefined;
  if (actor?.agentKey === 'landun') return action === 'live';
  return actor?.agentKey === 'antigravity' && action !== 'hold';
}

export function changeBacklinkRegistry(input, { env = effectiveWorkspaceEnv(), actor } = {}) {
  if (!fields(input, ['engineId', 'siteId', 'source', 'action', 'note'])) return error('invalid_backlink_change');
  const { action, note = action === 'reserve' ? '已预占，尚未提交' : undefined } = input;
  const source = normalizeSource(input.source);
  if (!source || !next.has(action) || !safeText(note, 500)) return error('invalid_backlink_change');
  if (!mayAct(actor, action)) return error('backlink_action_forbidden');
  const who = actor.agentKey;
  return withBacklinkLedger(env, input, true, (db, sites, save) => {
    let group;
    try { [group] = snapshot(db, sites); } catch { return error('invalid_backlink_history'); }
    const { site, locks } = group;
    const current = locks.get(source);
    if (current && (action === 'reserve' || current.history?.some(e =>
      e.action === action && e.actor === who && e.note === note.trim()))) {
      return { status: 'ready', acquired: false, duplicate: true, item: current.item };
    }
    const verify = action === 'live' && current?.item.status === 'submitted';
    const own = current?.owner === who && current?.item.status === 'reserved';
    if (action === 'hold' || action === 'reserve') {
      if (current) return error('backlink_already_locked');
    } else if (!((who === 'antigravity' && own) || (verify && (who === 'landun' || current.owner === who)))) {
      return error('backlink_transition_denied');
    }
    const now = new Date().toISOString();
    let id = current?.id;
    if (!verify) {
      const key = current?.entry.key ?? 'bl1:' + source;
      const saved = save({ kind: 'backlink', key, title: current?.entry.title ?? '外链查重 | ' + source,
        summary: note.trim(), result: opsResult(action) }, { agentKey: who, agentLabel: who }, now);
      if (saved.status !== 'ready' || saved.duplicate) throw Error();
      id ??= db.prepare("SELECT id FROM entries WHERE engine_id=? AND site_id=? AND kind='backlink' AND item_key=?")
        .get(site.engineId, site.siteId, key).id;
    }
    // Append verification separately: never re-date an old submission or credit
    // the verifier with the submitter's work. No timeout, unlock or overwrite.
    db.exec(`CREATE TABLE IF NOT EXISTS backlink_events (
      id INTEGER PRIMARY KEY, entry_id INTEGER NOT NULL REFERENCES entries(id), action TEXT NOT NULL,
      actor TEXT NOT NULL, note TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(entry_id,action)
    ) STRICT`);
    db.prepare('INSERT INTO backlink_events(entry_id,action,actor,note,updated_at) VALUES(?,?,?,?,?)')
      .run(id, action, who, note.trim(), now);
    return { status: 'ready', acquired: action === 'reserve', duplicate: false,
      item: itemFor(site, source, next.get(action), who, now, note.trim()) };
  });
}
