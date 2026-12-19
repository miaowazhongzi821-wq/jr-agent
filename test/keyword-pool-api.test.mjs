import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

async function waitForUi(baseUrl) {
  for (let i = 0; i < 40; i++) {
    try {
      const res = await fetch(`${baseUrl}/healthz`);
      if (res.status === 200) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('UI server did not start in time');
}

test('/api/inf/keywords is disabled when JOT_WORKSPACE_MODE is not gfs', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inf-kw-nogfs-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const port = await freePort();
  const child = spawn(process.execPath, ['src/server.mjs'], {
    cwd: ROOT,
    env: { ...process.env, JOT_DATA: dir, JOT_PORT: String(port), JOT_WORKSPACE_MODE: '', JOT_AI: 'none' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => child.kill('SIGTERM'));

  const baseUrl = `http://127.0.0.1:${port}`;
  await waitForUi(baseUrl);

  const res = await fetch(`${baseUrl}/api/inf/keywords`);
  assert.equal(res.status, 403);
});

test('/api/inf/keywords enforces origin, restricts actions, and completes owner decision flow', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inf-kw-api-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const port = await freePort();
  const child = spawn(process.execPath, ['src/server.mjs'], {
    cwd: ROOT,
    env: { ...process.env, JOT_DATA: dir, JOT_PORT: String(port), JOT_WORKSPACE_MODE: 'gfs', JOT_AI: 'none' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => child.kill('SIGTERM'));

  const baseUrl = `http://127.0.0.1:${port}`;
  await waitForUi(baseUrl);

  // Cross-origin POST denied
  const cross = await fetch(`${baseUrl}/api/inf/keywords`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: 'https://evil.example',
    },
    body: JSON.stringify({ action: 'discover', input: {} }),
  });
  assert.equal(cross.status, 403);

  // Missing Origin POST denied
  const noOrigin = await fetch(`${baseUrl}/api/inf/keywords`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'discover', input: {} }),
  });
  assert.equal(noOrigin.status, 403);

  // Extra forged body fields rejected with 400
  const forgedField = await fetch(`${baseUrl}/api/inf/keywords`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: baseUrl },
    body: JSON.stringify({ action: 'discover', actor: { id: 'dun', role: 'dun' }, input: {} }),
  });
  assert.equal(forgedField.status, 400);

  // Non-owner actions (claim / review / evidence) rejected on Web UI API
  for (const forbiddenAction of ['claim', 'evidence', 'review']) {
    const r = await fetch(`${baseUrl}/api/inf/keywords`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: baseUrl,
      },
      body: JSON.stringify({ action: forbiddenAction, input: { id: 'kw_1' } }),
    });
    assert.equal(r.status, 400);
  }

  // Valid discover from Web UI
  const discRes = await fetch(`${baseUrl}/api/inf/keywords`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: baseUrl,
    },
    body: JSON.stringify({
      action: 'discover',
      input: {
        keyword: 'terminal diagram fit checker',
        key: 'ui-fit-1',
        category: 'tool',
        intent: 'Check ASCII diagram width fit in terminal',
        source_url: 'https://news.ycombinator.com/item?id=12345',
        evidence_summary: 'HN frontpage request',
      },
    }),
  });
  assert.equal(discRes.status, 200);
  const created = (await discRes.json()).item;
  assert.equal(created.status, 'discovered');

  // Cannot decide while still in discovered status
  const earlyDecide = await fetch(`${baseUrl}/api/inf/keywords`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: baseUrl,
    },
    body: JSON.stringify({
      action: 'decide',
      input: { id: created.id, expected_version: created.version, decision: 'approve_new_site', reason: 'too early' },
    }),
  });
  assert.equal(earlyDecide.status, 409);

  // Advance via backend module to owner_review, then test version conflict and valid decide
  const kp = await import('../src/keyword-pool.mjs');
  const hdClaim = kp.claimKeyword({ id: created.id }, { id: 'tok-hd', role: 'huangdou' }, { env: { JOT_DATA: dir } });
  kp.reviewKeyword({
    id: created.id,
    claim_id: hdClaim.claim.claim_id,
    key: 'hd-1',
    verdict: 'pass_to_qa',
    seo_class: 'b_aged',
    reason: 'Aged niche site exists',
    evidence_url: 'https://example.com/serp',
    metrics: { niche_site_age_days: 240 },
  }, { id: 'tok-hd', role: 'huangdou' }, { env: { JOT_DATA: dir } });
  const ldClaim = kp.claimKeyword({ id: created.id }, { id: 'tok-ld', role: 'landun' }, { env: { JOT_DATA: dir } });
  const ready = kp.reviewKeyword({
    id: created.id,
    claim_id: ldClaim.claim.claim_id,
    key: 'ld-1',
    verdict: 'to_owner',
    reason: 'QA passed',
    evidence_url: 'https://example.com/qa',
  }, { id: 'tok-ld', role: 'landun' }, { env: { JOT_DATA: dir } });

  // Wrong expected_version -> 409
  const badVer = await fetch(`${baseUrl}/api/inf/keywords`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: baseUrl },
    body: JSON.stringify({
      action: 'decide',
      input: { id: created.id, expected_version: 999, decision: 'approve_new_site', reason: 'stale' },
    }),
  });
  assert.equal(badVer.status, 409);

  // Invalid attach_existing site -> 400
  const badSite = await fetch(`${baseUrl}/api/inf/keywords`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: baseUrl },
    body: JSON.stringify({
      action: 'decide',
      input: {
        id: created.id,
        expected_version: ready.item.version,
        decision: 'attach_existing',
        linked_site: 'not-in-allowlist.example',
        reason: 'bad site',
      },
    }),
  });
  assert.equal(badSite.status, 400);

  // Valid approve_new_site -> 200
  const okDecide = await fetch(`${baseUrl}/api/inf/keywords`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: baseUrl },
    body: JSON.stringify({
      action: 'decide',
      input: {
        id: created.id,
        expected_version: ready.item.version,
        decision: 'approve_new_site',
        reason: 'Clear gap and demand',
      },
    }),
  });
  assert.equal(okDecide.status, 200);
  const finalItem = (await okDecide.json()).item;
  assert.equal(finalItem.status, 'approved_new');

  // GET includes ownerView sites list
  const getRes = await fetch(`${baseUrl}/api/inf/keywords?q=terminal`);
  assert.equal(getRes.status, 200);
  const listed = await getRes.json();
  assert.equal(listed.total, 1);
  assert.ok(Array.isArray(listed.sites));
});
