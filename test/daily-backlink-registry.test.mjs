import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { changeBacklinkRegistry } from '../integrations/dot-mcp/backlink-registry.mjs';
import { dailyOpsRows } from '../integrations/dot-mcp/ops-ledger.mjs';
import { buildDigest, digestCounts, opsFacts, readDailyDigest, recordDailyFacts, runDigestTick } from '../src/daily-digest.mjs';
import { batchHash, fact, fingerprint, scopeHash } from '../src/daily-facts.mjs';

const sites = ['alpha.org', 'beta.org'].map((domain, i) => ({ engineId: `eng_${i}`, siteId: 's_same', domain, label: 'Site' }));
const source = 'directory.org';
const receipt = '已提交，收到队列回执';
const direct = '公开直链已核验';
const day = '2026-12-29';
const before = '2026-12-28T15:59:59.999Z';
const first = '2026-12-28T16:00:00.000Z';
const after = '2026-12-29T16:00:00.000Z';
function fixture(t) {
  const JOT_DATA = mkdtempSync(join(tmpdir(), 'registry-daily-'));
  t.after(() => rmSync(JOT_DATA, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(before) });
  const env = { JOT_DATA, DOT_OPS_SITES_JSON: JSON.stringify(sites), JOT_DAILY_PROJECTS: 'fixture' };
  const at = instant => t.mock.timers.setTime(Date.parse(instant));
  const write = (action, host = source, note, index = 0, agentKey = 'antigravity') => {
    const { engineId, siteId } = sites[index];
    const result = changeBacklinkRegistry({ engineId, siteId, action, source: host, note }, { env, actor: { agentKey } });
    assert.equal(result.status, 'ready', JSON.stringify(result));
    return result;
  };
  const inspect = fn => {
    const db = new DatabaseSync(join(JOT_DATA, 'ops-ledger.sqlite'));
    try { return fn(db); } finally { db.close(); }
  };
  const extract = (scope = sites, date = day) => inspect(db => {
    const { entries } = dailyOpsRows(db, scope, before, '2027-01-02T00:00:00.000Z');
    return opsFacts({ day: date, sites: scope, entries }).facts;
  });
  return { at, write, env, inspect, extract };
}

test('registry first receipt counts once on its Beijing completion day, not reservation or verification day', t => {
  const { write, at, extract } = fixture(t);
  write('reserve', 'https://WWW.Directory.org./queue?q=abc');
  at(first);
  write('submit', source, receipt);
  assert.equal(write('submit', source, receipt).duplicate, true);
  at(after);
  write('live', source, direct, 0, 'landun');
  const facts = extract();
  assert.equal(facts.length, 1);
  const [row] = facts;
  assert.equal(row.occurredAt, first);
  assert.equal(row.kind, 'submitted');
  assert.equal(row.subject, fingerprint(source));
  assert.equal(row.site, sites[0].domain);
  assert.deepEqual(extract(sites, '2026-12-28'), []);
  assert.deepEqual(extract(sites, '2026-12-30'), []);
  assert.deepEqual(extract([sites[1]]), []);
  const local = fact(day, 'submitted', row.site, fingerprint(source), 'receipt', fingerprint('workstation-receipt'));
  assert.equal(digestCounts([local, ...facts]).submitted, 1);
  const result = buildDigest({ day, facts, coverage: 'partial' });
  assert.match(result.text, /外链提交 1 条/);
  assert.doesNotMatch(JSON.stringify(result), /directory|队列回执|公开直链|antigravity/);
});

test('immediate live receipt is one submission; same source on another authorized target remains distinct', t => {
  const { write, at, extract } = fixture(t);
  write('reserve');
  write('reserve', source, undefined, 1);
  at(first);
  write('live', source, direct);
  write('submit', source, receipt, 1);
  const facts = extract();
  assert.equal(digestCounts(facts).submitted, 2);
  assert.equal(digestCounts(facts).live, 0);
  assert.equal(extract([sites[1]])[0].site, 'beta.org');
});

test('no inferred first submission from a hold, proposal, unconfirmed receipt, old bl1 or arbitrary note', t => {
  const { at, write, inspect, extract } = fixture(t);
  at(first);
  write('reserve');
  write('hold', 'manual.org', '暂停', 0, 'owner');
  for (const action of ['blocked', 'uncertain']) {
    write('reserve', action + '.org');
    write(action, action + '.org', receipt);
  }
  const examples = ['模拟：' + receipt, '未提交，未收到队列回执', '复检已有条目，' + receipt, '结果不明', '准备提交', 'unverified receipt', '未获确认，' + receipt];
  for (const [i, note] of examples.entries()) {
    write('reserve', `bad${i}.org`);
    write('submit', `bad${i}.org`, note);
  }
  write('reserve', 'alpha.org');
  write('submit', 'alpha.org', receipt);
  const fake = { kind: 'backlink', key: 'bl1:legacy.org', title: '外链查重 | legacy.org', summary: receipt,
    result: 'done', urls: [], registryReceipt: { action: 'submit', actor: 'antigravity' } };
  inspect(db => db.prepare('INSERT INTO entries(engine_id,site_id,kind,item_key,payload,created_at) VALUES(?,?,?,?,?,?)')
    .run('eng_0', 's_same', fake.kind, fake.key, JSON.stringify(fake), first));
  assert.deepEqual(extract(), []);
});

test('missing evidence marks partial coverage, and a prose date cannot move a real receipt', t => {
  const { at, write, inspect } = fixture(t);
  write('reserve');
  write('reserve', 'ambiguous.org');
  write('reserve', 'simulated.org', '模拟预占');
  at(first);
  write('submit', source, '2026-12-28 23:59 已提交，收到队列回执');
  write('submit', 'ambiguous.org', '回执未获确认');
  write('submit', 'simulated.org', receipt);
  const { entries } = inspect(db => dailyOpsRows(db, sites, before, after));
  const output = opsFacts({ day, sites, entries });
  assert.equal(output.coverage, 'partial');
  assert.equal(output.facts.length, 1);
  assert.equal(output.facts[0].subject, fingerprint(source));
  assert.equal(output.facts[0].occurredAt, first);
});

test('mismatched event, proposal, actor or timestamp is not trusted', t => {
  const { at, write, inspect, extract } = fixture(t);
  write('reserve');
  at(first);
  write('submit', source, receipt);
  assert.equal(extract().length, 1);
  for (const mutation of [
    "UPDATE entry_actors SET agent_key='landun'",
    "UPDATE backlink_events SET actor='landun' WHERE action='submit'",
    "UPDATE backlink_events SET actor='landun' WHERE action='reserve'",
    "UPDATE backlink_events SET note='changed' WHERE action='submit'",
    "UPDATE entries SET item_key='bl1:wrong.org'",
    "UPDATE entries SET proposed_payload=json_set(proposed_payload,'$.key','bl1:wrong.org')",
    "UPDATE ops_completions SET occurred_at='2026-12-28T16:00:01.000Z'",
    "DELETE FROM backlink_events WHERE action='reserve'",
  ]) {
    const rows = inspect(db => {
      db.exec('BEGIN');
      db.exec(mutation);
      return dailyOpsRows(db, sites, before, after);
    }); // closing this isolated connection rolls back the mutation
    assert.deepEqual(opsFacts({ day, sites, entries: rows.entries }).facts, [], mutation);
  }
});

test('sealed digest includes first AGY submit but never counts a later verifier as a new submission',
  { skip: process.platform === 'win32' ? 'POSIX private volume required by daily digest' : false }, t => {
    const { env, at, write, inspect } = fixture(t);
    write('reserve');
    at(first);
    write('submit', source, receipt);
    const run = iso => {
      const now = new Date(iso);
      assert.equal(runDigestTick({ env, now }).status, 'final');
      return readDailyDigest({ env, now }).text;
    };
    const draft = runDigestTick({ env, now: new Date('2026-12-30T00:59:00Z') });
    assert.equal(draft.status, 'draft');
    assert.equal(inspect(db => db.prepare('SELECT count(*) AS n FROM daily_firsts').get().n), 0);
    assert.match(run('2026-12-30T01:00:00Z'), /外链提交 1 条/);
    assert.equal(inspect(db => db.prepare('SELECT count(*) AS n FROM daily_firsts').get().n), 1);
    at('2026-12-30T05:00:00Z');
    write('live', source, direct, 0, 'landun');
    const replay = fact('2026-12-30', 'submitted', sites[0].domain, fingerprint(source), 'receipt', fingerprint('late-workstation'));
    const pack = { day: '2026-12-30', scope: scopeHash(sites.map(s => s.domain), ['fixture']), coverage: 'partial', facts: [replay] };
    recordDailyFacts({ ...pack, batch: batchHash(pack), index: 0, total: 1 },
      { env, actor: 'antigravity', now: new Date('2026-12-31T00:59:00Z') });
    assert.doesNotMatch(run('2026-12-31T01:00:00Z'), /外链提交|公开直链/);
  });
