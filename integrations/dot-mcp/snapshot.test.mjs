import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeGoogle, buildSnapshot, IRMAA } from './snapshot.mjs';
const config={...IRMAA,startDate:'2026-11-18',endDate:'2026-12-15'};
const home='https://irmaacalc.xyz/', tool=home+'irmaa-calculator';
const q=(query,page,position,impressions=4)=>({query,page,position,impressions,clicks:0});

test('Top40 uses independent visible groups; conflicts and wrong pages never become opportunities',()=>{
  const x=q('2027 irmaa brackets',home,19);
  const r=analyzeGoogle([
    x,{...x,query:' 2027 IRMAA BRACKETS '},
    q('irmaa brackets 2027',home,40),
    q('2027 medicare irmaa brackets',home,40.01),
    q('2027 irmaa calculator',home,15),
    q('irmaa calculator',tool,11),q('irmaa calculator',tool,30),
    q('part b and d irmaa calculator',tool,30),
    q('unrelated keyword',home,13,99),
    q('2027 irmaa income limits',home,25,0),
  ],config.keywordRules);
  assert.deepEqual(r.groups.core,{top40:2,visible:2,ratio:1,clicks:0,impressions:8});
  assert.deepEqual(r.groups.longtail,{top40:1,visible:2,ratio:.5,clicks:0,impressions:8});
  assert.deepEqual(r.opportunities.map(x=>x.position),[19,30]);
  assert.equal(r.conflictingPairs,1);
  assert.equal(r.mismatches[0].targetPage,tool);
});

test('analytics source errors remain independent, weekly dates explicit, property totals never reconstructed from queries',async()=>{
  const r=await buildSnapshot(config,{
    gsc:()=>({total:{impressions:39,clicks:0,position:47.6},queries:[q('2027 irmaa brackets',home,18,2)]}),
    bing:()=>({status:'partial',total:{impressions:5,clicks:0},queries:[],secret:'not-in-response',
      keywordWindow:{startDate:'2026-11-17',endDate:'2026-12-14'},measured:{startDate:'2026-11-18',endDate:'2026-12-13'}}),
    gfs:()=>({gfs:{status:'ready',data:{live_version:13}},pvuv:{status:'error',reason:'pvuv_domain_not_registered'}}),
  });
  assert.equal(r.sources.google.data.total.impressions,39);
  assert.equal(r.analysis.groups.core.impressions,2);
  assert.equal(r.sources.bing.data.partial,true);
  assert.equal(r.sources.bing.data.measured.endDate,'2026-12-13');
  assert.equal(r.sources.bing.data.keywordWindow.endDate,'2026-12-14');
  assert.equal(JSON.stringify(r).includes('not-in-response'),false);
  assert.equal(r.sources.gfs.data.live_version,13);
  assert.deepEqual(r.sources.pvuv,{status:'error',reason:'domain_warning'});
});

test('missing, no rows, authentic zero, authorization and limited requests stay distinct',async()=>{
  const gfs=()=>({gfs:{status:'empty'},pvuv:{status:'ready',data:{entered:0,interacted:0}}});
  const r=await buildSnapshot(config,{gsc:()=>{throw {status:429};},bing:()=>({status:'unavailable',reason:'bing_credentials_unavailable'}),gfs});
  assert.equal(r.analysis,null);
  assert.deepEqual(r.sources.google,{status:'error',reason:'rate_limited'});
  assert.deepEqual(r.sources.bing,{status:'not_configured',reason:'not_configured'});
  assert.deepEqual(r.sources.gfs,{status:'empty'});
  assert.equal(r.sources.pvuv.data.entered,0);
});

test('date checks block providers before calls',async()=>{
  let calls=0;const fn=()=>{calls++;};
  for(const input of [{startDate:'2026-02-30'},{startDate:'2026-01-01'},{startDate:'2026-12-16'}])
    await assert.rejects(buildSnapshot({...config,...input},{gsc:fn,bing:fn,gfs:fn}),{status:400});
  assert.equal(calls,0);
});
