import test from 'node:test';
import assert from 'node:assert/strict';
import { readBing } from './bing-read.mjs';

const input = { site:'irmaacalc.xyz', startDate:'2026-12-04', endDate:'2026-12-15' };
const reg = domain => ({ domain, status:'live' });
const day = (date,Clicks,Impressions) => ({Date:date,Clicks,Impressions});
const query = (close,Query,Clicks,Impressions,AvgImpressionPosition) => ({Date:close,Query,Clicks,Impressions,AvgImpressionPosition});
const noArchive = async () => ({ available:false });
const fakeKey = 'fixtureSecret012345678';
function fake({ siteVerified = true, daily = [], weekly = [], calls = [] } = {}) {
  return { registrySite:reg, bingSite:noArchive, readKey:() => fakeKey,
    createClient(key,opts) {
      assert.equal(key,fakeKey);
      assert.equal(opts.tries,1);
      return {
        async userSites() {
          calls.push('GetUserSites');
          return [{ url:'https://unrelated.example/', verified:true },
            { url:'https://www.irmaacalc.xyz/', verified:siteVerified },
            { url:'http://irmaacalc.xyz/', verified:false }];
        },
        async api(method,opts) {
          calls.push([method,opts]);
          assert.deepEqual(opts,{siteUrl:'https://www.irmaacalc.xyz/'});
          if (method==='GetRankAndTrafficStats') {
            if (daily instanceof Error) throw daily;
            return daily;
          }
          if (method==='GetQueryStats') {
            if (weekly instanceof Error) throw weekly;
            return weekly;
          }
          assert.fail('Unexpected API method');
        },
      };
    },
  };
}

test('uses native archive first without discovering or reading any credential', async () => {
  let arg;
  const deps={ registrySite:reg, readKey:() => assert.fail('should not touch credential'),
    async bingSite(options) {
      assert.deepEqual(options,{site:input.site,range:'custom',from:input.startDate,to:input.endDate});
      return { available:true, first_date:'2026-12-04',last_date:'2026-12-10',
        series:[{t:'2026-12-03',clicks:55,impressions:200},{t:'2026-12-04',clicks:2,impressions:10},
          {t:'2026-12-10',clicks:1,impressions:20},{t:'2026-12-15',clicks:0,impressions:0}]};
    },
    async bingTable(options) {
      arg=options;
      return { total:501, weeks:{from:'2026-12-04',to:'2026-12-10',n:1},
        rows:[{key:'retirement example',clicks:1,impressions:20,position:22.7}]};
    }};
  const out=await readBing(input,deps);
  assert.equal(arg.dim,'query');
  assert.equal(arg.limit,500);
  assert.equal(out.source,'bing-archive');
  assert.equal(out.status,'partial');
  assert.deepEqual(out.total,{clicks:3,impressions:30,ctr:.1,position:null});
  assert.deepEqual(out.measured,{startDate:'2026-12-04',endDate:'2026-12-10'});
  assert.deepEqual(out.queries,[{query:'retirement example',page:null,clicks:1,impressions:20,position:22.7}]);
  assert.equal(out.keywordWindow.wholeWeeks,true);
  assert.equal(out.queriesTruncated,true);
});

test('official daily totals, actual weekly dates and impression-weighted query positions stay separate', async () => {
  const calls=[];
  const a=await readBing(input,fake({calls,daily:[day('2026-12-03',9,90),day('2026-12-04',0,0),
    day('/Date(1797043200000)/',2,80),day('2026-12-15',0,20),day('2026-12-16',7,50)],
    weekly:[query('2026-12-04','outside',10,100,2),query('2026-12-11','retirement',1,30,20),
      query('2026-12-18','retirement',2,90,40),query('2026-12-18','missing position',0,3,0)]}));
  assert.equal(calls.length,3);
  assert.equal(a.source,'bing-api');
  assert.equal(a.status,'partial');
  assert.deepEqual(a.total,{clicks:2,impressions:100,ctr:.02,position:null});
  assert.deepEqual(a.keywordWindow,{startDate:'2026-12-04',endDate:'2026-12-17',weeks:2,wholeWeeks:true});
  assert.deepEqual(a.queries,[
    {query:'retirement',page:null,clicks:3,impressions:120,position:35},
    {query:'missing position',page:null,clicks:0,impressions:3,position:null},
  ]);
  assert.equal(a.queryGranularity,'weekly');
});

test('one-day request may use a whole overlapping keyword week without claiming exact daily keywords', async () => {
  const out=await readBing({...input,startDate:'2026-12-09',endDate:'2026-12-09'},
    fake({daily:[day('2026-12-09',0,0)],weekly:[query('2026-12-11','demo',0,2,10)]}));
  assert.equal(out.status,'ok');
  assert.deepEqual(out.total,{clicks:0,impressions:0,ctr:null,position:null});
  assert.equal(out.keywordWindow.startDate,'2026-12-04');
  assert.equal(out.keywordWindow.endDate,'2026-12-10');
  assert.equal(out.queries[0].page,null);
});

test('never substitutes latest archived day for a future request and differentiates no data from zero', async () => {
  const d=fake({daily:[day('2026-12-15',5,50)]});
  d.bingSite=async()=>({available:true,first_date:'2026-12-15',last_date:'2026-12-15',series:[{t:'2026-12-15',clicks:5,impressions:50}]});
  d.bingTable=async()=>({total:0,rows:[],weeks:null});
  const out=await readBing({...input,startDate:'2026-12-25',endDate:'2026-12-26'},d);
  assert.equal(out.status,'no_data');
  assert.equal(out.latest,'2026-12-15');
  assert.equal(out.total,null);
  assert.deepEqual(out.queries,[]);
});

test('stops on paused or unverified sites; never operates on a nonmatching property', async () => {
  const stop=await readBing(input,{registrySite:()=>({domain:input.site,status:'paused'}),readKey:()=>assert.fail('must not read')});
  assert.equal(stop.reason,'site_not_registered_or_paused');
  const calls=[], d=await readBing(input,fake({siteVerified:false,calls}));
  assert.equal(d.reason,'bing_site_unverified_or_missing');
  assert.deepEqual(calls,['GetUserSites']);
});

test('partial upstream failure preserves data and never exposes the key or raw response', async () => {
  const d=await readBing(input,fake({ daily:new Error('request crashed using '+fakeKey),
    weekly:[query('2026-12-11','demo',1,2,10)] }));
  assert.equal(d.status,'partial');
  assert.equal(d.total,null);
  assert.equal(d.queries.length,1);
  assert.equal(d.reason,'bing_endpoint_failed');
  assert.ok(!JSON.stringify(d).includes(fakeKey));
  const missing=await readBing(input,{ registrySite:reg,bingSite:noArchive,readKey:()=>{throw new Error(fakeKey)} });
  assert.equal(missing.reason,'bing_credentials_unavailable');
  assert.ok(!JSON.stringify(missing).includes(fakeKey));
});

test('rejects an invalid calendar date, reversed dates, URL input and overly broad windows', async () => {
  const noRegistry={registrySite:()=>assert.fail('invalid inputs cannot reach dependency')};
  for (const i of [{startDate:'2026-02-30'},{startDate:'2026-12-16'},{startDate:'2020-01-01'},{site:'https://example.com/'}]) {
    await assert.rejects(readBing({...input,...i},noRegistry));
  }
});
