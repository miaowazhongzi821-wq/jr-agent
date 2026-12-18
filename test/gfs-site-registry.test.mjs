import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeGfsRegistry, projectGfsRegistry, selectGfsRegistryPair } from '../src/gfs-site-registry.mjs';

const local = [{ domain: 'same.test', aliases: ['old.test'], status: 'paused', gsc: 'sc-domain:same.test', stats: 'manual-pg', project: 'Hand-written', timezone: 'UTC' }];
const mk = (engineId, id, domain, extra = {}) => ({ engineId, id, domain, domainReady: true, status: 'published', liveVersion: 12, ...extra });
const stored = (engineId, siteId, label) => ({ engineId, siteId, label, domain: 'stale.test' });
const engines = [
  { id: 'eng_one', status: 'ready', name: '主账号' },
  { id: 'eng_two', status: 'ready', name: '次账号' },
  { id: 'eng_missing', status: 'unavailable', name: '暂不可读' },
];

test('authorized selection overlays exact live domain, without replacing manual data', () => {
  const selected = [stored('eng_one', 's_same', 'Readable title'), stored('eng_two', 's_new', 'Remote'),
    stored('eng_missing', 's_hidden', 'No access')];
  const sites = [mk('eng_one', 's_same', 'same.test'), mk('eng_two', 's_new', 'new.test'),
    mk('eng_one', 's_unselected', 'excluded.test'), mk('eng_missing', 's_hidden', 'hidden.test')];
  const rows = mergeGfsRegistry(local, projectGfsRegistry(selected, { engines, sites }));
  assert.deepEqual(rows.map((item) => item.domain), ['same.test', 'new.test']);
  assert.deepEqual(rows[0], { ...local[0], gfs: { engineId:'eng_one', siteId:'s_same', instanceId:'main', instanceLabel:'主引擎', engineLabel:'主账号',
    name:'Readable title', liveVersion:12, domainReady:true, status:'published' } });
  assert.equal(rows[1].gfsOnly, true);
  assert.equal(rows[1].status, 'live');
  assert.equal(rows[1].stats, null);
  assert.equal(local[0].gfs, undefined);
  assert.strictEqual(mergeGfsRegistry(local, projectGfsRegistry([], { engines, sites })), local);
});

test('domain collisions, aliases, revoked pairs and unknown release never become live bindings', () => {
  const selected = [stored('eng_one', 's_same'), stored('eng_two', 's_lookalike'), stored('eng_one', 's_alias'),
    stored('eng_one', 's_not_live'), stored('eng_one', 's_revoked')];
  const sites = [mk('eng_one', 's_same', 'same.test'), mk('eng_two', 's_lookalike', 'same.test'),
    mk('eng_one', 's_alias', 'old.test'), mk('eng_one', 's_not_live', 'pending.test', { domainReady: false, liveVersion: null }),
    mk('eng_two', 's_revoked', 'revoked.test')];
  const rows = mergeGfsRegistry(local, projectGfsRegistry(selected, { engines, sites }));
  assert.deepEqual(rows.map((r) => [r.domain, r.status]), [['same.test','paused'], ['pending.test','unpublished']]);
  assert.strictEqual(rows[0], local[0]);
  assert.equal(rows[1].gfs.liveVersion, null);
});

test('www canonical matching never duplicates a manual row or picks one of two remote identities', () => {
  const selected = [stored('eng_one', 's_www'), stored('eng_two', 's_apex')];
  const www = mk('eng_one', 's_www', 'www.same.test');
  const apex = mk('eng_two', 's_apex', 'same.test');
  const one = mergeGfsRegistry(local, projectGfsRegistry(selected, { engines, sites: [www] }));
  assert.equal(one.length, 1);
  assert.equal(one[0].domain, 'same.test');
  assert.equal(one[0].gfs.siteId, 's_www');
  const twice = mergeGfsRegistry(local, projectGfsRegistry(selected, { engines, sites: [www, apex] }));
  assert.deepEqual(twice, local);
  assert.equal(mergeGfsRegistry([], projectGfsRegistry(selected, { engines, sites: [www] }))[0].domain, 'same.test');
  const collided = projectGfsRegistry(selected, { engines, sites: [www, apex] });
  assert.equal(selectGfsRegistryPair(collided, 'www.same.test', { engineId:'eng_one', siteId:'s_www' })?.gfs.siteId, 's_www');
  assert.equal(selectGfsRegistryPair(collided, 'same.test', { engineId:'eng_two', siteId:'s_apex' })?.gfs.siteId, 's_apex');
  assert.equal(selectGfsRegistryPair(collided, 'elsewhere.test', { engineId:'eng_two', siteId:'s_apex' }), null);
  assert.equal(selectGfsRegistryPair(collided, 'same.test', { engineId:'eng_one', siteId:'s_apex' }), null);
});
