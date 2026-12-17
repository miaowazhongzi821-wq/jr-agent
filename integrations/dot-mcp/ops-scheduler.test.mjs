import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { getOpsJobs, runOpsTick } from './ops-scheduler.mjs';
import { readOpsDashboard } from './ops-ledger.mjs';

const mon = new Date('2026-06-01T10:00:00Z');
const env = { JOT_OPS_SCHEDULE: '1' };
const due = (now, e = env) => getOpsJobs({ now, env: e }).filter(j => j.due).map(j => j.kind);
const site = { engineId: 'eng_test', siteId: 's_test', domain: 'example.com', label: 'Fixture' };

test('Beijing local day, opt-in, weekly and monthly windows without previous-day catchup', () => {
  assert.deepEqual(due(mon, {}), []);
  assert.deepEqual(due(new Date(mon - 1)), []);
  assert.deepEqual(due(mon), ['data','rank','competitor']);
  assert.deepEqual(due(mon, { ...env, JOT_OPS_KEYWORD_WATCH: '1' }), ['data','rank','keyword','competitor']);
  assert.deepEqual(due(new Date('2026-06-04T10:30:00Z')), ['data','rank','backlink']);
  assert.deepEqual(due(new Date('2026-06-01T16:00:00Z')), []);
});

test('records an exact-site zero and placeholders once across invocations', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jot-ops-tick-'));
  try {
    const settings = { ...env, JOT_DATA: dir, DOT_OPS_SITES_JSON: JSON.stringify([site]) };
    let reads = 0;
    const options = { now: mon, env: settings, readSite: async (input) => {
      reads++; assert.equal(input.id, site.siteId); assert.equal(input.engineId, site.engineId);
      return { status: 'ready', site: { id: site.siteId, engineId: site.engineId, domain: site.domain }, pvuv: { status: 'ready', period: '7d', pv: 0 } };
    }};
    assert.equal((await runOpsTick(options)).recorded, 3);
    assert.equal((await runOpsTick(options)).skipped, 3);
    assert.equal(reads, 1);
    const {entries} = readOpsDashboard({ env: settings });
    const data = entries.find(e => e.kind === 'data');
    assert.equal(data.result, 'done');
    assert.match(data.summary, /pv=0/);
    assert.equal(data.key, 'schedule:eng_test:s_test:data:2026-06-01');
    assert.equal(entries.find(e => e.kind === 'rank').result, 'proposed');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('unverified PVUV remains blocked; crossing midnight does not backfill', async () => {
  const entries = [];
  const args = { now: mon, env, sites: [site], readState: async () => ({status:'ready', entries}),
    record: async e => { entries.push(e); return {status:'ready'}; },
    readSite: async () => ({ site: { id: site.siteId, engineId: 'eng_other' }, pvuv: { status: 'ready', period:'7d', pv:123 } }) };
  await runOpsTick({ ...args, clock: () => new Date('2026-06-01T16:01:00Z') });
  assert.equal(entries.length, 0);
  await runOpsTick(args);
  const data = entries.find(e => e.kind === 'data');
  assert.equal(data.result, 'blocked');
  assert.doesNotMatch(data.summary, /123/);
});
