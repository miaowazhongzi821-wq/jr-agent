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

test('blank GFS workspace serves portfolio without a code folder, retains legacy and fences browser requests', async () => {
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
    assert.match(await home.text(), /<title>GFS 站点总览<\/title>/);
    assert.match(await (await fetch(url + '/?workspace=local')).text(), /src="app\.js"/);
    assert.equal((await fetch(url + '/gfs-portfolio.js')).status, 200);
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
