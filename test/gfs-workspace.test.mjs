import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { get } from 'node:http';
import { spawn } from 'node:child_process';

async function freePort() {
  const listener = createServer();
  await new Promise((resolve, reject) => listener.once('error', reject).listen(0, '127.0.0.1', resolve));
  const { port } = listener.address();
  await new Promise(resolve => listener.close(resolve));
  return port;
}

test('blank GFS workspace serves the original shell and preserves integrated routes and request fences', async () => {
  const port = await freePort();
  const data = await mkdtemp(join(tmpdir(), 'jr-gfs-workspace-'));
  // Explicitly isolate test from inherited backend secrets and external sync.
  const server = spawn(process.execPath, ['src/server.mjs'], { env: {
    PATH: process.env.PATH, HOME: data, JOT_DATA: data, JOT_PORT: String(port),
    JOT_AI: 'none', JOT_CONNECT_SYNC: '0', JOT_WORKSPACE_MODE: 'gfs'
  }, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  server.stdout.on('data', chunk => { output += chunk; });
  server.stderr.on('data', chunk => { output += chunk; });
  const url = `http://127.0.0.1:${port}`;
  try {
    let home;
    for (let i = 0; i < 60 && !home; i++) {
      home = await fetch(url, { signal: AbortSignal.timeout(500) }).catch(() => null);
      if (!home) await new Promise(resolve => setTimeout(resolve, 65));
    }
    assert.ok(home, output);
    assert.equal(home.status, 200);
    const shell = await home.text();
    const brand = 'inf-agent';
    assert.ok(shell.includes(`<title>${brand}</title>`));
    assert.ok(shell.includes(`name="apple-mobile-web-app-title" content="${brand}"`));
    assert.ok(shell.includes(`aria-label="${brand} 首页"`));
    const manifest = await (await fetch(url + '/manifest.webmanifest')).json();
    assert.deepEqual([manifest.name, manifest.short_name], [brand, brand]);
    assert.deepEqual([manifest.id, manifest.start_url, manifest.scope], ['/', '/', '/']);
    const offline = await (await fetch(url + '/offline.html')).text();
    assert.ok(offline.includes(`<h1>${brand} 没在运行</h1>`));
    assert.match(shell, /src="app\.js"/);
    for (const hash of ['#/overview', '#/todos', '#/settings']) assert.ok(shell.includes(hash), hash);
    for (const dedicated of ['data-tab="gfs"', 'data-tab="ops"']) assert.ok(!shell.includes(dedicated), dedicated);
    assert.equal(await (await fetch(url + '/?workspace=local')).text(), shell);
    for (const [path, route] of [
      ['/gfs-portfolio.html', '/#/overview?source=gfs'],
      ['/ops-dashboard.html', '/#/todos?section=ops'],
      ['/workspace-settings.html', '/#/settings?section=workspace'],
      ['/dot-ir-analytics.html', '/#/traffic'],
    ]) {
      const redirect = await fetch(url + path, { redirect: 'manual' });
      assert.ok([301, 302, 303, 307, 308].includes(redirect.status), path);
      assert.equal(redirect.headers.get('location'), route);
      const embedded = await fetch(url + path + '?embedded=1', { redirect: 'manual' });
      assert.equal(embedded.status, 302, path);
      assert.equal(embedded.headers.get('location'), route);
    }
    for (const file of ['/gfs-portfolio.js', '/ops-dashboard.js']) assert.equal((await fetch(url + file)).status, 200);
    assert.match(shell, /id="gfs-portfolio-template"/);
    assert.match(shell, /id="ops-dashboard-template"/);
    assert.doesNotMatch(shell, /ws-tab-pilot|IRMAA 单站连接/);
    const catalog = await fetch(url + '/api/gfs/portfolio');
    assert.equal(catalog.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await catalog.json(), { status: 'not_configured', reason: 'portfolio_read_access_required', engines: [], sites: [] });
    assert.equal((await fetch(url + '/api/gfs/portfolio', {headers:{Origin:'https://outside.example','Sec-Fetch-Site':'cross-site'}})).status, 403);
    assert.equal(await new Promise((resolve, reject) => get(url + '/api/gfs/portfolio', {headers:{Host:'outside.example'}}, res => { res.resume(); resolve(res.statusCode); }).on('error', reject)), 403);
    assert.equal((await fetch(url + '/api/gfs/portfolio', {method:'POST',headers:{'content-type':'application/json'},body:'{}'})).status, 405);
    assert.equal((await fetch(url + '/api/gfs/portfolio/site?engineId=eng_a&id=s_a&period=forever')).status, 400);
    assert.equal((await fetch(url + '/api/gfs/portfolio/site?engineId=eng_a&id=s_a')).status, 200);
  } finally {
    server.kill();
    await new Promise(resolve => server.once('close', resolve));
    await rm(data, { recursive:true, force:true });
  }
});
