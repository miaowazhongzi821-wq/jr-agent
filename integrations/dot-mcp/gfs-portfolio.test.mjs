import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readGfsPortfolio, readGfsPortfolioSite, readGfsPvuvDaily } from './gfs-portfolio.mjs';

const url = 'https://edge.example.com/reader/mcp';
const token = 'test_portfolio_token';
const env = { DOT_GFS_PORTFOLIO_MCP_URL: url, DOT_GFS_PORTFOLIO_READ_TOKEN: token };
const engine = { id: 'main', engine_id: 'eng_a', name: 'A', private: 'hidden' };
const sites = [
  { id: 's_a', engine_id: 'eng_a', name: 'One', domain: 'same.example.com', live_version: 7 },
  { id: 's_b', engine_id: 'eng_b', name: 'Two', domain: 'same.example.com', private: 'hidden' },
];
function mock(replies = {}) {
  const calls = [];
  const fetch = async (target, init) => {
    assert.equal(target.href, url);
    assert.equal(init.redirect, 'error');
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer ' + token);
    const msg = JSON.parse(init.body);
    if (msg.method === 'notifications/initialized') return new Response(null, { status: 202 });
    const { name, arguments: args } = msg.params ?? {};
    let result;
    if (msg.method === 'initialize') result = { serverInfo: { name: 'test', version: '1' }, capabilities: { tools: {} }, protocolVersion: msg.params.protocolVersion };
    else {
      assert.equal(msg.method, 'tools/call');
      calls.push([name, args]);
      const supplied = ({ list_engines: { engines: [engine, { id: 'eng_b', name: 'B' }] }, list_sites: ({ engine }) => sites.filter(s => s.engine_id === (engine === 'main' ? 'eng_a' : engine)),
        list_versions: { live_version: 7, versions: [{ version: 8 }, { version: 7, created_at: '2026-12-02T00:00:00Z' }] },
        pvuv_report: { totals: { pv: 0, uv: 0, sessions: 0 }, secret: 'hidden' }, ...replies })[name];
      const data = typeof supplied === 'function' ? supplied(args) : supplied;
      assert.notEqual(data, undefined);
      result = { content: [{ type: 'text', text: JSON.stringify(data) }] };
    }
    return Response.json({ jsonrpc: '2.0', id: msg.id, result });
  };
  return { fetch, calls };
}
test('distinct site IDs keep the same domain on multiple engines, and only expose intended fields', async () => {
  const m = mock();
  const r = await readGfsPortfolio({ env }, m);
  assert.equal(r.status, 'ready');
  assert.deepEqual(r.engines, [{ id: 'eng_a', name: 'A', instanceId:'main', instanceLabel:'主引擎', status: 'ready' }, { id: 'eng_b', name: 'B', instanceId:'main', instanceLabel:'主引擎', status: 'ready' }]);
  assert.deepEqual(r.sites.map(x => [x.id, x.engineId]), [['s_a','eng_a'], ['s_b','eng_b']]);
  assert.ok(!JSON.stringify(r).includes('hidden'));
  assert.equal(m.calls.length, 3);
});
test('single-engine rows with no engine ID receive the stable main engine ID', async () => {
  const m = mock({ list_engines: { engines: [engine] }, list_sites: [{ id: 's_a' }] });
  assert.equal((await readGfsPortfolio({ env }, m)).sites[0].engineId, 'eng_a');
});
test('duplicate IDs across engine scopes stay separate but do not trigger ambiguous detail reads', async () => {
  const m = mock({ list_sites: ({engine}) => [{ id: 's_a', name: engine }] });
  const r = await readGfsPortfolio({ env }, m);
  assert.deepEqual(r.sites.map(s => [s.engineId, s.id]), [['eng_a','s_a'],['eng_b','s_a']]);
  const detail = await readGfsPortfolioSite({ env, id:'s_a', engineId:'eng_b' }, m);
  assert.equal(detail.status, 'partial');
  assert.ok(!m.calls.some(([name]) => name === 'list_versions' || name === 'pvuv_report'));
});
test('one invalid engine response preserves other engine inventory', async () => {
  const m = mock({list_sites: ({engine}) => engine === 'main' ? [{id:'s_a'}] : [{id:'s_b',engine_id:'eng_a'}]});
  const r = await readGfsPortfolio({ env }, m);
  assert.equal(r.status, 'partial');
  assert.deepEqual(r.sites.map(s=>s.id), ['s_a']);
  assert.equal(r.engines.find(e=>e.id==='eng_b').status, 'unavailable');
});
test('detail validates exact pair and calls only curated read methods', async () => {
  const m = mock();
  const rejected = await readGfsPortfolioSite({ env, id: 's_a', engineId: 'eng_b' }, m);
  assert.equal(rejected.reason, 'site_not_in_gfs_inventory');
  assert.equal(m.calls.length, 3);
  const r = await readGfsPortfolioSite({ env, id: 's_a', engineId: 'eng_a', period: '30d' }, m);
  assert.deepEqual(m.calls.slice(6), [['list_versions', { site: 's_a' }],
    ['pvuv_report', { site: 's_a', report: 'overview', params: { period: '30d' } }]]);
  assert.equal(r.release.liveVersion, 7);
  assert.deepEqual(r.pvuv, { status: 'ready', period: '30d', pv: 0, uv: 0, uvClean: null, uvAll: null, sessions: 0, historyQualityNotice: false });
});
test('redirect blocked and errors sanitized; local URLs and pilot creds rejected', async () => {
  let requests = 0;
  const fetch = (_url, init) => {
    requests++;
    assert.equal(init.redirect, 'error');
    return Promise.resolve(new Response(null, { status: 302, headers: { Location: 'https://other.example.com/' } }));
  };
  assert.equal((await readGfsPortfolio({ env }, { fetch })).reason, 'gfs_portfolio_read_failed');
  assert.equal(requests, 1);
  const local = { ...env, DOT_GFS_PORTFOLIO_MCP_URL: 'https://127.0.0.1/mcp' };
  assert.equal((await readGfsPortfolio({ env: local }, { fetch })).reason, 'invalid_gfs_mcp_configuration');
  assert.equal((await readGfsPortfolio({ env: { DOT_GFS_MCP_URL: url, DOT_GFS_READ_TOKEN: token } })).status, 'not_configured');
});
test('native GFS versions and overview with distinct raw and clean visitors', async () => {
  const m = mock({ list_engines: { engines: [engine] }, list_sites: [{ id: 's_a', live_version: 7 }],
    list_versions: [{ version: 7, created_at: 1796169600000, changes: 'private', release: 'private' }],
    pvuv_report: { period: { start: '2026-12-01', end: '2026-12-07' }, pv: 20, uv: 10, uv_clean: 8,
      sessions: 12, uv_approx: false, data_note: 'private' } });
  const params = { env, id: 's_a', engineId: 'eng_a' };
  const r = await readGfsPortfolioSite(params, m);
  assert.equal(r.release.releaseCreatedAt, '2026-12-02T00:00:00.000Z');
  assert.deepEqual(r.pvuv, { status: 'ready', period: '7d', pv: 20, uv: 10, uvClean: 8, uvAll: null,
    sessions: 12, historyQualityNotice: true });
  assert.ok(!JSON.stringify(r).includes('private'));
  const broken = await readGfsPortfolioSite(params, mock({ pvuv_report: { pv: 0, uv: 0, domain_warning: 'private' } }));
  assert.equal(broken.release.status, 'ready');
  assert.deepEqual(broken.pvuv, { status: 'error', reason: 'pvuv_domain_not_registered' });
  const callsBefore = m.calls.length;
  assert.equal((await readGfsPortfolioSite({ ...params, period: '2y' }, m)).reason, 'invalid_pvuv_period');
  assert.equal(callsBefore, m.calls.length);
});

test('Audio pilot separates attribution, export entry and download initiation for closed UTC days', async () => {
  const { readAudioOpsFunnel } = await import('./gfs-portfolio.mjs');
  const replies = {list_engines:{engines:[engine]},list_sites:[{id:'s_a',domain:'audiotomidionline.com'}],
    pvuv_report:{clean_only:true,options:{mode:'ordered',traffic:'clean'},entered:9,steps:[['/mp3-to-midi',9],['audio_upload',7],['midi_convert_success',6],
      ['mp3_clip60_download_started',2]].map(([value,visitors],i)=>({type:i?'event':'page',value,visitors})),
      side_steps:[{value:'full_export_gate_open',visitors:4}],breakdown:{dim:'medium',rows:[{key:'organic',counts:[4,3,2,1]}]}}};
  const m=mock(replies);
  const p={env,now:new Date('2026-12-17T10:00:00Z'),siteId:'s_a',engineId:'eng_a'};
  const r=await readAudioOpsFunnel(p,m);
  assert.deepEqual(r,{status:'ready',window:{start:'2026-12-10',end:'2026-12-16'},counts:[9,7,6,2],organic:[4,3,2,1],fullExportOpened:4,historyQualityNotice:false});
  const call=m.calls.at(-1)[1];
  assert.equal(call.params.traffic,'clean');
  assert.equal(call.params.filters[0].value,'dotqa');
  assert.equal((await readAudioOpsFunnel({...p,engineId:'eng_b'},m)).status,'error');
  const absent=await readAudioOpsFunnel(p,mock({...replies,pvuv_report:{...replies.pvuv_report,breakdown:{dim:'medium',rows:[]}}}));
  assert.equal(absent.organic,null);
  const incident=await readAudioOpsFunnel(p,mock({...replies,pvuv_report:{...replies.pvuv_report,data_note:'fixture issue'}}));
  assert.equal(incident.organic,null);
  const reached=await readAudioOpsFunnel(p,mock({...replies,pvuv_report:{...replies.pvuv_report,options:{mode:'reached',traffic:'clean'}}}));
  assert.equal(reached.status,'error');
});


test('a gateway HTTP authorization rejection does not look like missing traffic', async () => {
  for (const status of [401,403]) {
    let count = 0;
    const fetch = async () => {
      count++;
      return new Response('private diagnostic', {status});
    };
    const r = await readGfsPortfolio({env},{fetch});
    assert.deepEqual(r, {engines:[],sites:[],status:'error',reason:'gfs_authorization_failed'});
    assert.equal(count, 1);
  }
});

test('readGfsPvuvDaily 逐日单日区间查，返回按日行', async () => {
  const m = mock({ pvuv_report: ({ params }) => ({ pv: 3, uv: 2, uv_clean: 1, uv_all: 4, sessions: 2, period: params.period }) });
  const r = await readGfsPvuvDaily({ env, sites: [{ id: 's_a', engineId: 'eng_a' }], dates: ['2026-12-17', '2026-12-16'] }, m);
  assert.equal(r.status, 'ready');
  assert.deepEqual(r.rows.map(x => [x.date, x.pv, x.uv, x.uvAll]),
    [['2026-12-16', 3, 2, 4], ['2026-12-17', 3, 2, 4]]);
  assert.deepEqual(m.calls.filter(([n]) => n === 'pvuv_report').map(([, a]) => a.params.period).sort(),
    ['2026-12-16..2026-12-16', '2026-12-17..2026-12-17']);
});
test('extra instance merges inventory with namespaced engine IDs and instance labels', async () => {
  const env2 = { ...env, DOT_GFS_INSTANCES_JSON: JSON.stringify([
    { id:'wiki', label:'游戏 wiki', url:'https://wiki.example.com/mcp', token:'wiki_token_123456' }]) };
  const fetch = async (target, init) => {
    const msg = JSON.parse(init.body);
    if (msg.method === 'notifications/initialized') return new Response(null, { status: 202 });
    let result;
    if (msg.method === 'initialize') result = { serverInfo:{name:'t',version:'1'}, capabilities:{tools:{}}, protocolVersion:msg.params.protocolVersion };
    else {
      const { name, arguments: args } = msg.params;
      const wiki = target.href.startsWith('https://wiki.example.com');
      assert.equal(new Headers(init.headers).get('authorization'), 'Bearer ' + (wiki ? 'wiki_token_123456' : token));
      const data = name === 'list_engines'
        ? { engines: wiki ? [{ id:'eng_a', name:'WikiEngine' }] : [engine, { id:'eng_b', name:'B' }] }
        : name === 'list_sites'
          ? (wiki ? [{ id:'s_w', engine_id:'eng_a', name:'Wiki One', domain:'wiki.example.com' }]
                  : sites.filter(s => s.engine_id === (args.engine === 'main' ? 'eng_a' : args.engine)))
          : { totals:{ pv:5, uv:3, sessions:3 } };
      result = { content:[{ type:'text', text:JSON.stringify(data) }] };
    }
    return Response.json({ jsonrpc:'2.0', id:msg.id, result });
  };
  const r = await readGfsPortfolio({ env: env2 }, { fetch });
  assert.equal(r.status, 'ready');
  const wikiSite = r.sites.find(s => s.id === 's_w');
  assert.equal(wikiSite.engineId, 'eng_wiki__a');
  assert.equal(wikiSite.instanceId, 'wiki');
  assert.equal(wikiSite.instanceLabel, '游戏 wiki');
  assert.ok(r.engines.some(e => e.id === 'eng_wiki__a' && e.instanceId === 'wiki'));
  assert.ok(r.sites.some(s => s.engineId === 'eng_a' && s.instanceId === 'main'));
});
