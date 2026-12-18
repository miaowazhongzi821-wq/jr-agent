import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const projectionSource = source.slice(source.indexOf('function selectedGfsProjects('), source.indexOf('function pjGfsPaint('));
const project = runInNewContext(`${projectionSource}; selectedGfsProjects`);
const classifySource = source.slice(source.indexOf('const pjPair ='), source.indexOf('function pjLede('));
const classify = runInNewContext(`${classifySource}; ({pjProjectRows,pjGroups})`);
const plain = (value) => JSON.parse(JSON.stringify(value));

test('projects show only saved, currently readable GFS identity pairs', () => {
  const local = [{ name: 'Site', domain: 'example.com' }];
  const unknown = {status:null,domainReady:null,liveVersion:null};
  const settings = { ops: { sites: [
    { engineId: 'eng_a', siteId: 's_shared', label: 'Human label', domain: 'stale.example.com' },
    { engineId: 'eng_b', siteId: 's_shared' },
    { engineId: 'eng_c', siteId: 's_missing', label: 'Not readable' },
  ] } };
  const inventory = { engines: [{ id: 'eng_a', name: '主账号' }], sites: [
    { engineId: 'eng_a', id: 's_shared', name: 'Remote A', domain: 'example.com', status:'live', domainReady:true, liveVersion:23 },
    { engineId: 'eng_b', id: 's_shared', name: 'Remote B', domain: 'example.com' },
    { engineId: 'eng_d', id: 's_shared', name: 'Not in scope', domain: 'example.com' },
    { engineId: 'eng_a', id: 's_shared', name: 'Duplicate', domain: 'example.com' },
  ] };
  assert.deepEqual(plain(project(settings, inventory)), { rows: [
    { engineId: 'eng_a', siteId: 's_shared', label: 'Human label', domain: 'example.com', engineLabel: '主账号', status:'live', domainReady:true, liveVersion:23 },
    { engineId: 'eng_b', siteId: 's_shared', label: 'Remote B', domain: 'example.com', engineLabel: 'GFS 引擎', ...unknown },
  ], unavailable: 1 });
  assert.equal(settings.ops.sites[0].domain, 'stale.example.com');
  assert.equal(inventory.sites.length, 4);
  assert.deepEqual(local, [{ name: 'Site', domain: 'example.com' }]);
});

test('empty settings never project the whole catalog and invalid domains never become links', () => {
  const portfolio = { sites: [{ engineId: 'eng_a', id: 's_a', name: 'A', domain: 'https://x.com/path' }] };
  assert.deepEqual(plain(project(null, portfolio)), { rows: [], unavailable: 0 });
  const selected = { ops: { sites: [{ engineId: 'eng_a', siteId: 's_a' }, { engineId: 'bogus', siteId: 's_a' }] } };
  assert.deepEqual(plain(project(selected, null)), { rows: [], unavailable: 1 });
  assert.equal(project(selected, portfolio).rows[0].domain, '');
});

test('privacy mode skips, aborts, and clears the GFS project read; unmask reloads scope', async () => {
  const end = source.indexOf('async function renderProjects(');
  const js = source.slice(source.indexOf('function selectedGfsProjects('), end);
  const calls = [], callbacks = [];
  const panel = {
    isConnected: true, hidden: true, innerHTML: '',
    replaceChildren() { this.innerHTML = ''; },
  };
  let masked = true;
  const load = runInNewContext(`${js}; pjGfsLoad`, {
    $: () => panel,
    view: {},
    document: { documentElement: { classList: { contains: () => masked } } },
    MutationObserver: class {
      constructor(fn) { callbacks.push(fn); }
      observe() {}
      disconnect() {}
    },
    AbortController,
    esc: (str) => String(str).replaceAll('"', '&quot;'),
    fetch: (url, opts) => new Promise((resolve) => calls.push({ url, opts, done: (data) => resolve({ ok: true, json: async () => data }) })),
  });
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  load(panel, (node,{rows})=>{node.innerHTML=rows.map(r=>r.label).join(',');});
  assert.equal(calls.length, 0);
  masked = false;
  callbacks[0]();
  assert.equal(calls[0].url, '/api/workspace/settings');
  masked = true;
  callbacks[0]();
  assert.equal(calls[0].opts.signal.aborted, true);
  const settings = { ops: { sites: [{ engineId: 'eng_e', siteId: 's_a' }] } };
  calls[0].done(settings);
  await tick();
  assert.equal(calls.length, 1);
  assert.equal(panel.innerHTML, '');
  masked = false;
  callbacks[0]();
  calls[1].done(settings);
  await tick();
  assert.equal(calls[2].url, '/api/gfs/portfolio');
  calls[2].done({ sites: [{ engineId: 'eng_e', id: 's_a', name: 'Sample project', domain: 'example.com' }] });
  await tick();
  assert.match(panel.innerHTML, /Sample project/);
  masked = true;
  callbacks[0]();
  assert.equal(panel.innerHTML, '');
  assert.equal(panel.hidden, true);
});


test('unified project rows hide cache projections, keep actual local work, and separate same-domain tuples',()=>{
  const a={engineId:'eng_a',siteId:'s_shared',domain:'example.com',label:'GFS A',status:'live'};
  const b={...a,engineId:'eng_b',label:'GFS B'};
  const c={...a,engineId:'eng_c',label:'GFS C',status:'paused'};
  const local=[
    {name:'Auto A',gfs_projection_only:true,gfs_refs:[a]},
    {name:'Manual B',gfs_refs:[b],quiet:null},
    {name:'Echo of domain',domain:'example.com',quiet:null},
    {name:'Old',quiet:150,status:{kind:'idle'}},
    {name:'Manual paused',stage:'暂停',quiet:0},
  ];
  const projected=classify.pjProjectRows(local,[],[a,b,c]);
  // 项目页只展示 GFS 站：无 GFS 关联的本地项目（Echo/Old/Manual paused）不出现
  assert.deepEqual(plain(projected.map(r=>[r.name, r.gfs.map(ref=>ref.engineId)])),[
    ['Manual B',['eng_b']],['GFS A',['eng_a']],['GFS C',['eng_c']],
  ]);
  const sameName=classify.pjProjectRows([{name:'Echo',gfs_refs:[a]},{name:'Other',gfs_refs:[a]}],[],[a]);
  assert.equal(sameName.filter(r=>r.remote).length,1);
  assert.equal(sameName.filter(r=>!r.remote&&r.gfs.length).length,0);
  const groups=Object.fromEntries(classify.pjGroups(projected,new Map()).map(([title,rows])=>[title,rows.map(x=>x.name)]));
  assert.deepEqual(plain(groups),{'项目与站点':['Manual B','GFS A'],'已暂停或归档':['GFS C']});
  assert.deepEqual(plain(classify.pjProjectRows([], [c], [c])),[]);
});

test('site todos are generated from search, links and ops data only',()=>{
  const src=source.slice(source.indexOf('function pjTodosFor('),source.indexOf('let pjTodosCache'));
  const pjTodosFor=runInNewContext(`${src}; pjTodosFor`);
  const data={
    gsc:{status:'ok',rows:{'a.com':{clicks:{now:4,prev:20},impressions:{now:1000},top:'longshots game'}}},
    bing:{status:'ok',rows:{}},
    links:{status:'ok',rows:{}},
    ops:{'a.com':[{result:'proposed',title:'补外链'}]},
  };
  const todos=pjTodosFor('a.com',data);
  assert.ok(todos.some(t=>t.includes('无 Bing 数据')));
  assert.ok(todos.some(t=>t.includes('点击下跌 80%')));
  assert.ok(todos.some(t=>t.includes('曝光高点击低')));
  assert.ok(todos.some(t=>t.includes('外链缺失')));
  assert.ok(todos.some(t=>t.includes('台账待办：补外链')));
  assert.ok(pjTodosFor('jepa.click',data).some(t=>t.includes('无 GSC 数据')));
  // 数据源没读到时不下结论
  assert.deepEqual(plain(pjTodosFor('a.com',{})),[]);
});
