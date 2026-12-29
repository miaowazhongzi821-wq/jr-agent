import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { TOOL_CAPABILITY_RULES } from './mcp-policy.mjs';
import { registryWeb } from '../../src/registry-web.mjs';

const pair = { engineId:'eng_fixture', siteId:'s_fixture' };
const row = { ...pair, source:'www.catalog.org', note:'站长已确认暂停' };
test('registry transport requires a verified owner, never a body role or a spoofed session', () => {
  for (const action of ['list','hold']) {
    assert.throws(() => registryWeb(action, { ...row, owner:true }, false), { status:403 });
  }
  for (const malicious of [{ actor:'antigravity' }, {action:'reserve'}, {siteId:1}, {note:''}]) {
    assert.throws(() => registryWeb('hold', {...row, ...malicious}, true), {status:400});
  }
  assert.throws(() => registryWeb('list',{ engineId:'eng_fixture' },true), {status:400});
  assert.throws(() => registryWeb('list',{ offset:'-1' },true), {status:400});
});

test('authenticated web form can only hold a new key, then query its normalized row', t => {
  const dir = mkdtempSync(join(tmpdir(), 'registry-web-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const env={JOT_DATA:dir,DOT_OPS_SITES_JSON:JSON.stringify([{...pair,domain:'sample.org',label:'Fixture'}])};
  // The picker must still work independently of potentially malformed old records.
  const scope=registryWeb('list',{scope:'sites'},true,env);
  assert.deepEqual(scope.sites.map(s=>s.domain),['sample.org']);
  assert.equal(scope.items,undefined);
  assert.throws(()=>registryWeb('list',{scope:'sites',q:'secret'},true,env),{status:400});
  const first=registryWeb('hold',row,true,env);
  assert.equal(first.status,'ready'); assert.equal(first.item.status,'blocked');
  const reply=registryWeb('list',{...pair,source:'catalog.org',limit:'10'},true,env);
  assert.equal(reply.total,1); assert.equal(reply.items[0].actor,'owner');
  assert.equal(reply.items[0].source,'catalog.org');
  assert.notEqual(registryWeb('hold',row,true,env).acquired,true);
  assert.equal(registryWeb('list',{...pair,siteId:'s_other'},true,env).status,'error');
});

test('registry tools use existing least privilege capabilities, separate from tasks', () => {
  assert.deepEqual(TOOL_CAPABILITY_RULES.list_backlink_registry,['sites.read']);
  assert.deepEqual(TOOL_CAPABILITY_RULES.change_backlink_registry,['ops.record']);
});
