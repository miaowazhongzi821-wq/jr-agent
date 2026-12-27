import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { opsSites, readOpsDashboard, recordOpsEntry, dailyOpsRows, withDailyDb } from './ops-ledger.mjs';

const pair = { engineId: 'eng_a', siteId: 's_a' };
const alt = { engineId: 'eng_b', siteId: 's_a' };
const sites = [{ ...pair, domain: 'example.com', label: 'First' }, { ...alt, domain: 'example.org', label: 'Second' }];
const sample = { ...pair, kind: 'keyword', key: 'rank-week-1', title: 'Review new terms', summary: 'Compare rankings' };
function fixture(t) {
  const JOT_DATA = mkdtempSync(join(tmpdir(), 'ops-ledger-test-'));
  t.after(() => rmSync(JOT_DATA, { recursive: true, force: true }));
  return { JOT_DATA, DOT_OPS_SITES_JSON: JSON.stringify(sites) };
}
test('scopes shared site IDs by engine, persists writes, and rejects mismatched keys', t => {
  const env = fixture(t);
  assert.deepEqual(opsSites(env), sites);
  assert.deepEqual(readOpsDashboard({ env }).entries, []);
  const created = recordOpsEntry(sample, { env });
  assert.equal(created.status, 'ready');
  assert.match(created.entry.createdAt, /Z$/);
  assert.ok(recordOpsEntry(sample, { env }).duplicate);
  assert.equal(recordOpsEntry({ ...sample, summary: 'Different' }, { env }).reason, 'ops_entry_conflict');
  assert.equal(recordOpsEntry({ ...sample, ...alt }, { env }).status, 'ready');
  assert.deepEqual(readOpsDashboard({ ...pair, env }).entries, [created.entry]);
  assert.equal(readOpsDashboard({ env, limit: 1 }).entries[0].engineId, alt.engineId);
  assert.equal(recordOpsEntry({ ...sample, engineId: 'eng_c' }, { env }).reason, 'ops_site_not_allowed');
});
test('exact retry is idempotent after terminal transition and does not downgrade', t => {
  const env = fixture(t);
  const created = recordOpsEntry(sample, { env });
  const terminal = { ...sample, result: 'done', summary: 'Compared 3 rows.' };
  const changed = recordOpsEntry(terminal, { env });
  assert.equal(changed.updated, true);
  assert.equal(changed.entry.createdAt, created.entry.createdAt);
  assert.ok(recordOpsEntry(terminal, { env }).duplicate);
  const saved = recordOpsEntry(sample, { env });
  assert.equal(saved.duplicate, true);
  assert.equal(saved.entry.result, 'done');
  assert.equal(recordOpsEntry({ ...terminal, result: 'blocked' }, { env }).reason, 'ops_entry_conflict');
});
test('a completed proposal belongs to the completion day without changing dashboard timestamps', t => {
  const env=fixture(t), before='2025-05-01T15:00:00.000Z', completion='2025-05-02T15:00:00.000Z';
  t.mock.timers.enable({apis:['Date'],now:Date.parse(before)});
  const pending=recordOpsEntry(sample,{env});
  t.mock.timers.setTime(Date.parse(completion));
  const done=recordOpsEntry({...sample,result:'done'},{env});
  assert.equal(done.entry.createdAt,pending.entry.createdAt);
  assert.deepEqual(Object.keys(done.entry),Object.keys(pending.entry));
  const rows=(a,b)=>withDailyDb(env,false,db=>dailyOpsRows(db,sites,a,b));
  const midnight='2025-05-01T16:00:00.000Z', end='2025-05-02T16:00:00.000Z';
  assert.deepEqual(rows(before,midnight).entries,[]);
  assert.equal(rows(midnight,end).entries[0].occurredAt,completion);
  withDailyDb(env,true,db=>db.exec('DELETE FROM ops_completions'));
  assert.equal(rows(midnight,end).partial,true);
  assert.deepEqual(rows(before,midnight).entries,[]);
});

test('release enforces live version idempotency key and site-only URLs', t => {
  const env = fixture(t);
  const release = { ...sample, kind:'release', releaseVersion: 2, key: 'release-v2', result: 'done', urls:['https://example.com/test'] };
  for (const override of [{ key: 'other-key' }, { result: 'proposed' }, { urls: [] }, { urls: ['https://example.org/test'] }]) {
    assert.equal(recordOpsEntry({ ...release, ...override }, { env }).reason, 'invalid_ops_entry');
  }
  assert.equal(recordOpsEntry(release, { env }).status, 'ready');
  assert.equal(recordOpsEntry(release, { env }).duplicate, true);
});
test('rejects sensitive content, HTML, private paths and unsafe URLs without echoing them', t => {
  const env = fixture(t);
  for (const input of [{ summary: '<b>hello</b>' }, { summary: 'password: secret123' },
    { summary: 'Stored in /run/secrets/thing' }, { summary: 'someone@example.com' },
    { urls: ['https://abc@example.com/a'] }, { urls: ['https://example.com/a?token=secret123'] },
    { urls: ['https://example.com/a#token'] }, { urls: ['https://127.0.0.1/a'] }, { urls: ['https://example.com/a/%74oken/value'] },
    { urls: ['https://example.com/a/token/value'] }, { path: '/etc/passwd' }]) {
    assert.deepEqual(recordOpsEntry({ ...sample, ...input }, { env }), { status: 'error', reason: 'invalid_ops_entry' });
  }
  assert.deepEqual(readOpsDashboard({ env }).entries, []);
});
test('configuration and local storage errors return static codes, and symlinks are refused', t => {
  const env = fixture(t);
  assert.equal(readOpsDashboard({ env: {} }).status, 'not_configured');
  assert.equal(readOpsDashboard({ env: { ...env, DOT_OPS_SITES_JSON: '{not-json' } }).reason, 'invalid_ops_site_configuration');
  assert.equal(readOpsDashboard({ env, engineId: 'eng_a' }).reason, 'invalid_ops_query');
  symlinkSync('/etc/passwd', join(env.JOT_DATA, 'ops-ledger.sqlite'));
  assert.equal(recordOpsEntry(sample, { env }).reason, 'ops_storage_unavailable');
  assert.equal(readOpsDashboard({ env }).reason, 'ops_storage_unavailable');
});

test('release date comes only from the verified live version; old records and retries do not acquire insertion dates',async t=>{
  const {recordVerifiedOpsRelease}=await import('./ops-release.mjs');
  const env=fixture(t);
  const input={...pair,releaseVersion:2,title:'正式上线',summary:'只作核验摘要',urls:['https://example.com/']};
  const at='2024-12-19T15:59:59.123Z';
  const readSite=async()=>({status:'ready',site:{id:pair.siteId,engineId:pair.engineId,domain:'example.com',status:'live',domainReady:true},release:{status:'ready',liveVersion:2,releaseCreatedAt:at}});
  assert.equal((await recordVerifiedOpsRelease({...input,releaseCreatedAt:at},{env,readSite})).status,'error');
  const record=await recordVerifiedOpsRelease(input,{env,readSite});
  assert.equal(record.duplicate,false);assert.equal('releaseCreatedAt' in record.entry,false);
  const read=(start,end)=>withDailyDb(env,true,db=>dailyOpsRows(db,sites,start,end));
  assert.equal(read('2024-12-18T16:00:00Z','2024-12-19T16:00:00Z').entries[0].releaseCreatedAt,at);
  assert.equal(read(record.entry.createdAt,'2099-01-01T00:00:00Z').entries.length,0);
  for(let i=0;i<101;i++) assert.equal(recordOpsEntry({...sample,key:`other-${i}`},{env}).status,'ready');
  const retry=()=>recordVerifiedOpsRelease(input,{env,readSite:()=>assert.fail('retry must not read remote version')});
  assert.equal((await retry()).duplicate,true);
  const old={...input,kind:'release',key:'release-v1',releaseVersion:1,result:'done'};
  assert.equal(recordOpsEntry(old,{env}).duplicate,false);
  const saved=read(record.entry.createdAt,'2099-01-01T00:00:00Z');
  assert.equal(saved.partial,true);assert.equal(saved.entries.filter(r=>r.kind==='release').length,0);
});
