import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import { dailyOpsRows, readAllOpsEntries, readOpsDashboard, recordOpsEntry } from './ops-ledger.mjs';

const pair = { engineId: 'eng_a', siteId: 's_one' };
const other = { engineId: 'eng_b', siteId: 's_one' };
const sites = [{ ...pair, domain: 'first.org', label: 'First' }, { ...other, domain: 'second.org', label: 'Second' }];
const index = 'bl-index-20261229';
const source = 'directory.org';
const actor = { agentKey: 'antigravity', agentLabel: 'AGY' };
const old = '2020-01-01T00:00:00.000Z';
const sample = { ...pair, kind: 'rank', key: 'normal', title: 'Research', summary: 'Ordinary task' };
function fixture(t) {
  const JOT_DATA = mkdtempSync(join(tmpdir(), 'bl-registry-'));
  t.after(() => rmSync(JOT_DATA, { recursive: true, force: true }));
  return { JOT_DATA, DOT_OPS_SITES_JSON: JSON.stringify(sites) };
}
const file = env => join(env.JOT_DATA, 'ops-ledger.sqlite');
function inspect(env, fn) {
  const db = new DatabaseSync(file(env));
  try { return fn(db); } finally { db.close(); }
}
// Replay old persisted rows directly: the general-purpose writer must no longer mint them.
function seed(env, rows) {
  assert.equal(recordOpsEntry(sample, { env }).status, 'ready');
  inspect(env, db => {
    db.exec('BEGIN');
    const insert = db.prepare('INSERT INTO entries(engine_id,site_id,kind,item_key,payload,created_at) VALUES(?,?,?,?,?,?)');
    for (const { scope = pair, key, kind = 'backlink', result = 'done', title = 'Archive', summary = 'receipt', who } of rows) {
      const payload = JSON.stringify({ kind, key, title, summary, urls: [], result });
      const id = insert.run(scope.engineId, scope.siteId, kind, key, payload, old).lastInsertRowid;
      if (who) db.prepare('INSERT INTO entry_actors VALUES(?,?,?)').run(id, who, 'private@example.org');
    }
    db.exec('COMMIT');
  });
}
async function registry(env) {
  const { listBacklinkRegistry, changeBacklinkRegistry } = await import('./backlink-registry.mjs');
  return {
    list: (filters = {}) => listBacklinkRegistry(filters, { env }),
    change: (action, props = {}, who = actor.agentKey) => changeBacklinkRegistry({
      ...pair, source, action, ...(action === 'reserve' ? {} : { note: 'verified receipt' }), ...props,
    }, { env, actor: { agentKey: who, agentLabel: who } }),
  };
}

test('old writer cannot forge or override reserved keys under any kind or case; other work is untouched', t => {
  const env = fixture(t);
  for (const key of ['bl1:directory.org', 'BL1:WWW.Directory.org', index, `${index}-v2`, 'BL-INDEX-20261229-V3']) {
    for (const kind of ['backlink', 'data', 'rank']) {
      assert.equal(recordOpsEntry({ ...sample, key, kind }, { env, actor }).status, 'error');
    }
  }
  assert.equal(existsSync(file(env)), false);
  const ordinary = { ...sample, kind: 'backlink' };
  assert.equal(recordOpsEntry(ordinary, { env }).duplicate, false);
  assert.equal(recordOpsEntry({ ...ordinary, result: 'done' }, { env }).updated, true);
});

test('full history: exact site scope, v2 replaces even a later v1, static holds are not submissions', async t => {
  const env = fixture(t);
  const { list, change } = await registry(env);
  assert.equal(list().total, 0);
  assert.equal(list().sites[0].hasIndex, false);
  assert.equal(existsSync(file(env)), false);
  seed(env, [
    { kind: 'data', key: `${index}-v2`, title: '索引 2 组', summary: '私有：勿转发：WWW.Directory.ORG. other.net' },
    { kind: 'data', key: index, summary: '错行：obsolete.org' },
    { kind: 'data', key: index, scope: other, summary: '别站：secret.net' },
    { key: 'bl1:pending.org', result: 'proposed', who: 'landun' },
    { key: 'bl1:done.org', result: 'done' },
    { key: 'bl1:stopped.org', result: 'blocked' },
    ...Array.from({ length: 5001 }, (_, i) => ({ key: `noise-${i}`, kind: 'rank' })),
  ]);
  const result = list({ ...pair, limit: 2 });
  assert.deepEqual(result.sites, [{ ...sites[0], hasIndex: true }]);
  assert.equal(result.total, 5);
  assert.equal(result.items.length, 2);
  assert.deepEqual(result.counts, { historical: 2, reserved: 1, submitted: 1, live: 0, uncertain: 0, blocked: 1 });
  assert.equal(list({ ...pair, offset: 2 }).items.length, 3);
  assert.equal(list({ ...pair, q: 'DiRectory' }).total, 1);
  assert.equal(list({ ...other, status: 'historical' }).total, 1);
  assert.doesNotMatch(JSON.stringify(list(pair)), /secret|second|obsolete|private|私有/);
  assert.equal(list({ ...pair, source: 'https://www.DIRECTORY.org./item?q=1' }).items[0].status, 'historical');
  assert.notEqual(change('reserve').acquired, true);
  assert.equal(change('live', {}, 'landun').status, 'error');
  assert.equal(change('reserve', other).acquired, true);
  assert.equal(change('reserve', { source: 'obsolete.org' }).acquired, true);
  const digest = inspect(env, db => dailyOpsRows(db, sites, old, '2021-01-01T00:00:00.000Z'));
  assert.equal(digest.entries.some(e => e.key.startsWith(index)), false);
});

test('corrupt effective index fails closed only in its own scope; superseded rows need not parse', async t => {
  const env = fixture(t);
  seed(env, [
    { kind: 'data', key: index, summary: '索引：directory.org' },
    { kind: 'data', key: `${index}-v2`, title: '32 组', summary: '缺失：one.net' },
    { kind: 'data', key: index, scope: other, summary: '损坏' },
    { kind: 'data', key: `${index}-v2`, scope: other, summary: '修正：valid.org' },
  ]);
  const { list, change } = await registry(env);
  assert.equal(list(pair).status, 'error');
  assert.equal(change('reserve', { source: 'new.org' }).status, 'error');
  assert.equal(list(other).items[0].source, 'valid.org');
  assert.equal(change('reserve', other).acquired, true);
});

test('only first new reservation is actionable; no expiry, no downgrade or cross-agent receipts', async t => {
  const env = fixture(t);
  const { list, change } = await registry(env);
  for (const who of ['master', 'landun', 'dun', 'huangdou', 'owner', 'unknown']) {
    assert.equal(change('reserve', {}, who).status, 'error');
  }
  for (const action of ['submit', 'live', 'blocked', 'uncertain', 'hold']) assert.equal(change(action).status, 'error');
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(old) });
  const fresh = change('reserve', { source: 'HTTPS://www.DIRECTORY.org./apply?tag=abc#top' });
  assert.equal(fresh.acquired, true);
  assert.equal(fresh.duplicate, false);
  assert.deepEqual([fresh.item.actor, fresh.item.source, fresh.item.status], ['antigravity', source, 'reserved']);
  t.mock.timers.setTime(Date.parse('2026-01-01T00:00:00.000Z'));
  assert.equal(change('reserve').acquired, false);
  assert.equal(change('reserve').duplicate, true);
  assert.equal(change('live', {}, 'landun').status, 'error');
  assert.equal(change('submit', {}, 'landun').status, 'error');
  assert.equal(change('hold', {}, 'owner').status, 'error');
  const submit = change('submit');
  assert.equal(submit.item.status, 'submitted');
  assert.equal(submit.acquired, false);
  assert.equal(change('submit').duplicate, true);
  assert.equal(change('submit', { note: 'different receipt' }).status, 'error');
  const live = change('live', { note: 'public anchor verified' }, 'landun');
  assert.equal(live.item.actor, 'landun');
  assert.equal(live.item.status, 'live');
  assert.equal(change('live', { note: 'public anchor verified' }, 'landun').duplicate, true);
  assert.equal(change('submit').duplicate, true);
  assert.equal(change('blocked').status, 'error');
  assert.equal(change('reserve').acquired, false);
  assert.deepEqual(list().items, [live.item]);
  const [entry] = readAllOpsEntries({ env }).entries;
  assert.equal(entry.key, 'bl1:directory.org');
  assert.equal(entry.agentKey, 'antigravity');
  assert.equal(entry.result, 'done');
  assert.equal(entry.occurredAt, submit.item.updatedAt);
});

test('manual holds only by owner; negative outcomes remain locked and are not counted as done', async t => {
  const env = fixture(t);
  const { list, change } = await registry(env);
  const { changeBacklinkRegistry } = await import('./backlink-registry.mjs');
  assert.equal(changeBacklinkRegistry({ ...pair, action: 'hold', source, note: 'do not submit' },
    { env, actor: { agentKey: 'owner', transport: 'bearer' } }).status, 'error');
  const hold = change('hold', {}, 'owner');
  assert.equal(hold.item.status, 'blocked');
  assert.equal(hold.item.actor, 'owner');
  assert.equal(change('hold', {}, 'owner').duplicate, true);
  assert.equal(change('hold', { note: 'replace' }, 'owner').status, 'error');
  assert.notEqual(change('reserve').acquired, true);
  assert.equal(change('live', {}, 'landun').status, 'error');
  for (const action of ['uncertain', 'blocked', 'live']) {
    const props = { source: `${action}.org` };
    assert.equal(change('reserve', props).acquired, true);
    assert.equal(change(action, props).item.status, action);
    assert.equal(change(action, props).duplicate, true);
    assert.notEqual(change('reserve', props).acquired, true);
    assert.equal(change('submit', props).status, 'error');
  }
  assert.deepEqual(list().counts, { historical: 0, reserved: 0, submitted: 0, live: 1, uncertain: 1, blocked: 2 });
  assert.equal(readOpsDashboard({ env }).entries.filter(e => e.result === 'done').length, 1);
});

test('legacy ownership is enforced even for old aliases and an absent actor', async t => {
  const env = fixture(t);
  seed(env, [
    { key: 'bl1:www.directory.org', who: 'landun', result: 'proposed' },
    { key: 'bl1:orphan.org', result: 'proposed' },
    { key: 'BL1:WWW.Mine.ORG', result: 'proposed', who: 'antigravity' },
    { key: 'bl1:old.org', result: 'done' },
  ]);
  const { change, list } = await registry(env);
  assert.notEqual(change('reserve').acquired, true);
  assert.equal(change('submit').status, 'error');
  assert.equal(change('submit', { source: 'orphan.org' }).status, 'error');
  assert.equal(change('submit', { source: 'mine.org' }).item.status, 'submitted');
  assert.equal(change('live', { source: 'old.org' }, 'landun').item.status, 'live');
  assert.equal(list().total, 4);
});

test('rejects unscoped changes, unauthorized filters, injected or unsafe fields without echoing them', async t => {
  const env = fixture(t);
  const { list, change } = await registry(env);
  for (const filters of [{ siteId: pair.siteId }, { ...pair, engineId: 'eng_other' }, { offset: -1 }, { limit: 101 },
    { status: 'done' }, { unknown: 'field' }, { q: 'password=abc' }, { source: 'http://localhost/' }]) {
    assert.equal(list(filters).status, 'error');
  }
  for (const props of [{ engineId: undefined }, { ...pair, siteId: 's_unlisted' }, { actor }, { agentKey: 'owner' },
    { result: 'done' }, { status: 'live' }, { note: 'person@example.org' }, { note: 'https://secret.net' },
    { note: 'password=abc' }, { note: '<b>bad</b>' }, { note: 'x'.repeat(501) },
    ...['localhost', 'https://x:abc@user.org', 'a.local', 'x.internal', 'a-.org', '127.0.0.1', 'x.org:4000',
      'ftp://other.org', 'https://other.org/?token=abc', 'bad\\host.org', 'https:///other.org', 'x.org\ny.org'].map(source => ({ source }))]) {
    const error = change('reserve', props);
    assert.equal(error.status, 'error', JSON.stringify(props));
    assert.doesNotMatch(JSON.stringify(error), /secret|person|other\.org|password|abc/);
  }
  assert.equal(change('hold', { note: '' }, 'owner').status, 'error');
  assert.equal(existsSync(file(env)), false);
});

test('two independent SQLite connections racing for the same normalized source get only one acquisition', async t => {
  const env = fixture(t);
  const moduleUrl = new URL('./backlink-registry.mjs', import.meta.url).href;
  const run = raw => new Promise((resolve, reject) => {
    const worker = new Worker(`const { parentPort, workerData } = require('node:worker_threads');
      import(workerData.moduleUrl).then(m => parentPort.postMessage(m.changeBacklinkRegistry(workerData.input, workerData.options)));`,
      { eval: true, workerData: { moduleUrl, input: { ...pair, action: 'reserve', source: raw }, options: { env, actor } } });
    worker.once('error', reject);
    worker.once('message', resolve);
  });
  const answers = await Promise.all([run('www.Directory.org.'), run('https://directory.org/form')]);
  assert.ok(answers.every(x => x.status === 'ready'), JSON.stringify(answers));
  assert.equal(answers.filter(x => x.acquired).length, 1);
  assert.equal(answers.filter(x => x.duplicate).length, 1);
});

test('conflicting historic aliases are locked, and a legacy import is not a calendar event', async t => {
  const env = fixture(t);
  seed(env, [
    { kind: 'data', key: index, summary: '锁：directory.org overlap.org' },
    { key: 'bl1:directory.org', result: 'proposed', who: 'antigravity' },
    { key: 'bl1:overlap.org', result: 'blocked' },
    { key: 'bl1:alias.org', result: 'blocked' },
    { key: 'bl1:www.alias.org', result: 'done' },
  ]);
  const { list, change } = await registry(env);
  assert.equal(list().counts.blocked, 3);
  assert.equal(change('submit').status, 'error');
  assert.equal(change('live', { source: 'alias.org' }, 'landun').status, 'error');
  assert.equal(readAllOpsEntries({ env }).entries.some(e => e.key === index), false);
  assert.equal(readOpsDashboard({ env }).entries.some(e => e.key === index), true);
});

test('a failing receipt rolls back the ops result, completion and event together', async t => {
  const env = fixture(t);
  const { list, change } = await registry(env);
  const first = change('reserve');
  inspect(env, db => db.exec(`CREATE TRIGGER reject_receipt BEFORE INSERT ON backlink_events
    WHEN NEW.action='submit' BEGIN SELECT RAISE(ABORT, 'private database error'); END`));
  assert.deepEqual(change('submit'), { status: 'error', reason: 'ops_storage_unavailable' });
  assert.deepEqual(list().items, [first.item]);
  assert.equal(readOpsDashboard({ env }).entries[0].result, 'proposed');
  assert.equal(inspect(env, db => db.prepare('SELECT count(*) AS n FROM ops_completions').get().n), 0);
  assert.equal(change('reserve').acquired, false);
});

test('corrupted metadata can neither synthesize a live link nor expose a private string', async t => {
  const env = fixture(t);
  const { list, change } = await registry(env);
  assert.equal(change('reserve').acquired, true);
  inspect(env, db => db.exec("UPDATE backlink_events SET action='live'"));
  assert.equal(list().status, 'error');
  inspect(env, db => db.exec("UPDATE backlink_events SET action='reserve', updated_at='private@example.org'"));
  assert.equal(list().status, 'error');
  assert.doesNotMatch(JSON.stringify(list()), /private/);
  assert.equal(change('reserve', { source: 'else.org' }).status, 'error');
});

test('malformed saved index payload cannot masquerade as an authoritative directory list', async t => {
  const env = fixture(t);
  seed(env, [{ kind: 'data', key: index, summary: '锁：directory.org' }]);
  inspect(env, db => db.prepare("UPDATE entries SET payload=json_set(payload,'$.key','other-key') WHERE item_key=?").run(index));
  const { list, change } = await registry(env);
  assert.equal(list().status, 'error');
  assert.equal(change('reserve', { source: 'else.org' }).status, 'error');
});
