import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const projectionSource = source.slice(source.indexOf('function selectedGfsProjects('), source.indexOf('function pjGfsPaint('));
const project = runInNewContext(`${projectionSource}; selectedGfsProjects`);
const plain = (value) => JSON.parse(JSON.stringify(value));

test('projects show only saved, currently readable GFS identity pairs', () => {
  const local = [{ name: 'Site', domain: 'example.com' }];
  const settings = { ops: { sites: [
    { engineId: 'eng_a', siteId: 's_shared', label: 'Human label', domain: 'stale.example.com' },
    { engineId: 'eng_b', siteId: 's_shared' },
    { engineId: 'eng_c', siteId: 's_missing', label: 'Not readable' },
  ] } };
  const inventory = { engines: [{ id: 'eng_a', name: '主账号' }], sites: [
    { engineId: 'eng_a', id: 's_shared', name: 'Remote A', domain: 'example.com' },
    { engineId: 'eng_b', id: 's_shared', name: 'Remote B', domain: 'example.com' },
    { engineId: 'eng_d', id: 's_shared', name: 'Not in scope', domain: 'example.com' },
    { engineId: 'eng_a', id: 's_shared', name: 'Duplicate', domain: 'example.com' },
  ] };
  assert.deepEqual(plain(project(settings, inventory)), { rows: [
    { engineId: 'eng_a', siteId: 's_shared', label: 'Human label', domain: 'example.com', engineLabel: '主账号' },
    { engineId: 'eng_b', siteId: 's_shared', label: 'Remote B', domain: 'example.com', engineLabel: 'GFS 引擎' },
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
  load();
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
