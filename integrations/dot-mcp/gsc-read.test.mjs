import test from 'node:test';
import assert from 'node:assert/strict';
import { GscReadError, readGsc } from './gsc-read.mjs';

const input = { property: 'sc-domain:irmaacalc.xyz', startDate: '2026-11-16', endDate: '2026-12-13' };
const row = (query, path='/', clicks=0, impressions=10, position=18.5) =>
  ({ keys:[query,'https://irmaacalc.xyz'+path], clicks, impressions, position });
const totals = { responseAggregationType:'byProperty', rows: [{clicks:19,impressions:152,position:24.55}] };
const fake = (...responses) => {
  const calls = [];
  const client = { api: async (path, body) => {
    const next = responses[calls.length];
    calls.push({path, body});
    if (next instanceof Error) throw next;
    if (!next) throw new Error('Unexpected call');
    return next;
  }};
  return {client, calls};
};

test('final property totals separate from paged query × page; dates use PT; ties deduplicate', async () => {
  const a = row('irmaa brackets', '/', 5, 14);
  const z = row('form ssa-44','/ssa-44-checker');
  const {client,calls} = fake(totals,{rows:[a,z]}, {rows:[z,row('irmaa brackets','/2027-irmaa-brackets')]}, {rows:[]});
  const out = await readGsc(input,{client,pageSize:2,maxPages:3});
  assert.deepEqual(out.total,{clicks:19,impressions:152,position:24.55,ctr:0.125});
  assert.deepEqual(out.queries[0],{query:'irmaa brackets',page:'https://irmaacalc.xyz/',clicks:5,impressions:14,position:18.5});
  assert.equal(out.timeZone,'America/Los_Angeles');
  assert.equal(out.queryRowsScanned,4);
  assert.equal(out.queries.length,3);
  assert.equal(out.truncated,false);
  assert.equal(out.coverage,'final_rows_only');
  assert.deepEqual(calls.map(x=>x.body.startRow),[undefined,0,2,4]);
  assert.equal(calls[0].body.aggregationType,'byProperty');
  assert.equal(calls[0].body.dimensions,undefined);
  assert.deepEqual(calls[1].body.dimensions,['query','page']);
  assert.equal(calls[1].body.aggregationType,'auto');
  assert.ok(calls.every(({path,body})=>path==='/sites/sc-domain%3Airmaacalc.xyz/searchAnalytics/query' &&
    body.startDate===input.startDate && body.endDate===input.endDate && body.type==='web' && body.dataState==='final'));
});

test('exact pilot URL-prefix property and one-row probe distinguishes 2 from more than 2', async t => {
  for (const more of [false,true]) {
    await t.test('more: '+more,async () => {
      const {client,calls}=fake(totals,{rows:[row('x')]},{rows:[row('y')]},{rows:more?[row('z')]:[]});
      const out=await readGsc({...input,property:'https://irmaacalc.xyz/'},{client,pageSize:1,maxPages:2});
      assert.equal(out.truncated,more);
      assert.equal(out.queries.length,2);
      assert.equal(calls.length,4);
      assert.equal(calls[0].path,'/sites/https%3A%2F%2Firmaacalc.xyz%2F/searchAnalytics/query');
      assert.equal(calls[3].body.startRow,2);
      assert.equal(calls[3].body.rowLimit,1);
    });
  }
});

test('empty finalized response is absence of rows, not a fabricated zero or an auth error', async () => {
  const {client,calls}=fake({responseAggregationType:'byProperty'});
  const out=await readGsc(input,{client});
  assert.equal(out.total,null);
  assert.equal(out.coverage,'no_final_rows');
  assert.deepEqual(out.queries,[]);
  assert.equal(calls.length,1);
});

test('valid property totals survive when Google exposes no query rows', async () => {
  const {client}=fake(totals,{responseAggregationType:'byPage'});
  const out=await readGsc(input,{client});
  assert.equal(out.total.clicks,19);
  assert.deepEqual(out.queries,[]);
  assert.match(out.queryCoverage,/anonymized/);
});

test('malformed dates, range and off-site property fail before a call', async () => {
  const {client,calls}=fake();
  for (const amend of [
    {startDate:'2026-02-30'}, {startDate:'2026-12-14'}, {startDate:'2025-11-01'},
    {property:'sc-domain:other.example'}, {property:'https://irmaacalc.xyz/secret/'},
  ]) await assert.rejects(readGsc({...input,...amend},{client}),e=>e instanceof GscReadError && ['input','property'].includes(e.kind));
  assert.equal(calls.length,0);
});

test('provider errors are classified and never include raw error details', async () => {
  for (const [status,message,kind] of [
    [403,'no permission confidential','property_access'], [401,'invalid token confidential','auth'],
    [429,'too many requests confidential','quota'], [403,'SERVICE_DISABLED confidential','api_disabled'],
    [500,'server confidential','unavailable'], [400,'unknown confidential','provider'],
  ]) {
    const {client}=fake(Object.assign(new Error(message),{status}));
    await assert.rejects(readGsc(input,{client}), e=>e instanceof GscReadError && e.kind===kind && !e.message.includes('confidential'));
  }
});

test('reject malformed data and an off-property URL; do not silently turn either into no traffic', async () => {
  for (const responses of [
    [{rows:'invalid'}], [{error:{message:'do not leak'}}], [{rows:[null]}], [totals,{rows:[{...row('x'),keys:['x','https://irmaacalc.xyz.evil/']}]}],
  ]) {
    const {client}=fake(...responses);
    await assert.rejects(readGsc(input,{client}),e=>e.kind==='response');
  }
});
