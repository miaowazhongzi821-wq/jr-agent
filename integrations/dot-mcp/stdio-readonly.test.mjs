import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { DatabaseSync } from 'node:sqlite';
import { recordOpsEntry } from './ops-ledger.mjs';

test('stdio pilot exposes only scoped bounded evidence and rejects other tools', { timeout:10_000 }, async t => {
  const JOT_DATA = mkdtempSync(join(tmpdir(),'jot-stdio-'));
  t.after(() => rmSync(JOT_DATA,{recursive:true,force:true}));
  const pair = {engineId:'eng_a',siteId:'s_a'};
  const env = { JOT_DATA, DOT_OPS_SITES_JSON:JSON.stringify([{...pair,domain:'example.com',label:'PRIVATE_FIXTURE'}]) };
  for (let i=0;i<6;i++) assert.equal(recordOpsEntry({...pair,kind:'rank',key:'key-'+i,title:'PRIVATE_FIXTURE',summary:'PRIVATE_SUMMARY'}, {env}).status,'ready');
  const dir = dirname(fileURLToPath(import.meta.url));
  const client = new Client({name:'local-test',version:'0.0.1'});
  const transport = new StdioClientTransport({command:process.execPath,args:[join(dir,'stdio-readonly.mjs')],env,stderr:'pipe'});
  let stderr = '';
  transport.stderr?.on('data', c => { stderr += c; });
  try {
    await client.connect(transport,{timeout:2000});
    const tools = (await client.listTools({}, {timeout:2000})).tools;
    assert.deepEqual(tools.map(x=>x.name),['list_ops_work']);
    assert.equal(tools[0].annotations.readOnlyHint,true);
    const call = (name,args) => client.callTool({name,arguments:args},undefined,{timeout:2000});
    const result = await call('list_ops_work',pair);
    assert.deepEqual(result.structuredContent, {status:'ready',entries:Array.from({length:5},()=>({kind:'rank',status:'proposed'}))});
    assert.doesNotMatch(JSON.stringify(result),/PRIVATE/);
    assert.equal((await call('list_ops_work',{...pair,limit:1})).structuredContent.entries.length,1);
    assert.equal((await call('list_ops_work',{...pair,limit:6})).isError,true);
    assert.equal((await call('list_ops_work',{engineId:'eng_a'})).isError,true);
    assert.deepEqual((await call('list_ops_work',{...pair,engineId:'eng_b'})).structuredContent,{status:'unavailable',entries:[]});
    assert.equal((await call('record_ops_entry',pair)).isError,true);
    assert.doesNotMatch(stderr,/PRIVATE/);
  } finally { await client.close(); }
});

test('true empty ledger stays empty and widened configuration fails closed', { timeout:10_000 }, async t => {
  const JOT_DATA = mkdtempSync(join(tmpdir(),'jot-stdio-empty-'));
  t.after(() => rmSync(JOT_DATA,{recursive:true,force:true}));
  const pair = {engineId:'eng_a',siteId:'s_a'};
  const one = {...pair,domain:'example.com',label:'Pilot'};
  const dir = dirname(fileURLToPath(import.meta.url));
  const ledger = join(JOT_DATA,'ops-ledger.sqlite');
  for (const [prepare,scope,expected] of [
    [() => {}, [one], {status:'unavailable',entries:[]}],
    [() => {const db=new DatabaseSync(ledger);db.exec('CREATE TABLE unrelated(x)');db.close();chmodSync(ledger,0o600);}, [one], {status:'unavailable',entries:[]}],
    [() => {recordOpsEntry({...pair,kind:'rank',key:'temporary',title:'Synthetic',summary:'Synthetic'}, {env:{JOT_DATA,DOT_OPS_SITES_JSON:JSON.stringify([one])}});const db=new DatabaseSync(ledger);db.exec('DELETE FROM entries');db.close();}, [one], {status:'ready',entries:[]}],
    [() => {}, [one,{...one,engineId:'eng_b'}], {status:'not_configured',entries:[]}],
    [() => {writeFileSync(ledger,'corrupt ledger');}, [one], {status:'unavailable',entries:[]}],
  ]) {
    prepare();
    const client = new Client({name:'local-empty-test',version:'0.0.1'});
    const transport = new StdioClientTransport({command:process.execPath,
      args:[join(dir,'stdio-readonly.mjs')],env:{JOT_DATA,DOT_OPS_SITES_JSON:JSON.stringify(scope)},stderr:'pipe'});
    try {
      await client.connect(transport,{timeout:2000});
      const result = await client.callTool({name:'list_ops_work',arguments:pair},undefined,{timeout:2000});
      assert.deepEqual(result.structuredContent,expected);
    } finally { await client.close(); }
  }
});
