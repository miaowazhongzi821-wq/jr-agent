import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { listGrowth, submitGrowth, updateGrowth, validateSafeUrl } from '../src/inf-growth.mjs';

function makeEnv(t, sites) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inf-growth-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { JOT_DATA: dir };
  if (sites !== undefined) {
    env.DOT_OPS_SITES_JSON = JSON.stringify(sites);
  }
  return { dir, env };
}

const DEFAULT_SITES = [
  { engineId: 'eng_main', siteId: 's_alpha', domain: 'alpha.example.com', label: 'Alpha' },
  { engineId: 'eng_main', siteId: 's_beta', domain: 'beta.tools', label: 'Beta' },
];

test('returns not_configured when DOT_OPS_SITES_JSON is unset and rejects writes', (t) => {
  const { env } = makeEnv(t, undefined);
  const res = listGrowth({ env });
  assert.equal(res.status, 'not_configured');
  assert.deepEqual(res.sites, []);
  assert.deepEqual(res.items, []);
  assert.deepEqual(res.counts, { competitor: 0, qa: 0, experiment: 0, open: 0, done: 0 });

  assert.throws(
    () => submitGrowth({
      kind: 'competitor',
      site: 'beta.tools',
      key: 'c1',
      title: 'Title',
      detail: 'Detail',
      evidence: '2026-12-19',
    }, '站长', { env }),
    (err) => err.status === 400,
  );
});

test('rejects sites not in allowlist', (t) => {
  const { env } = makeEnv(t, DEFAULT_SITES);
  assert.throws(
    () => submitGrowth({
      kind: 'qa',
      site: 'evil.org',
      key: 'qa-1',
      title: 'Broken button',
      detail: 'Button does nothing',
      evidence: '2026-12-19 repro',
    }, '站长', { env }),
    (err) => err.status === 400,
  );
});

test('rejects unsafe URLs and accepts clean http/https URLs', () => {
  const bad = [
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'file:///etc/passwd',
    'http://localhost:3000/test',
    'http://sub.localhost/test',
    'http://127.0.0.1/admin',
    'http://10.0.0.1/internal',
    'http://172.16.5.4/internal',
    'http://192.168.1.10/router',
    'http://169.254.169.254/latest/meta-data/',
    'http://[::1]/test',
    'http://[fd00::1]/test',
    'http://2130706433/test',
    'https://user:pass@public.example/page',
    'https://public.example/page?token=abc',
    'https://public.example/page?api_key=123',
    'https://public.example/page?secret=xyz',
    'https://public.example/page?auth=1',
    'https://public.example/page?password=1',
    'https://public.example/page?sig=1',
    'https://public.example/page?cookie=1',
    'https://public.example/page?session=1',
  ];
  for (const url of bad) {
    assert.throws(
      () => validateSafeUrl(url),
      (err) => err.status === 400,
      `Expected rejection for ${url}`,
    );
  }

  assert.equal(validateSafeUrl(''), '');
  assert.equal(validateSafeUrl('https://beta.tools/pricing'), 'https://beta.tools/pricing');
  assert.equal(validateSafeUrl('http://beta.tools/blog?ref=home'), 'http://beta.tools/blog?ref=home');
});

test('create, exact duplicate retry, and 409 conflict', (t) => {
  const { env } = makeEnv(t, DEFAULT_SITES);
  const payload = {
    kind: 'competitor',
    site: 'beta.tools',
    key: 'comp-2026-12',
    title: 'Competitor launched batch export',
    detail: 'Added CSV and ZIP batch export behind Pro plan.',
    evidence: '2026-12-19 checked public pricing page.',
    url: 'https://beta.tools/compare',
    due: '2026-12-26',
  };

  const first = submitGrowth(payload, 'mcp-agent', { env });
  assert.equal(first.duplicate, false);
  assert.equal(first.item.status, 'open');
  assert.equal(first.item.outcome, '');
  assert.equal(first.item.created_by, 'mcp-agent');
  assert.ok(first.item.id.startsWith('gr_'));

  const retry = submitGrowth(payload, 'other-actor', { env });
  assert.equal(retry.duplicate, true);
  assert.equal(retry.item.id, first.item.id);
  assert.equal(retry.item.created_by, 'mcp-agent');

  assert.throws(
    () => submitGrowth({ ...payload, title: 'Different title' }, '站长', { env }),
    (err) => err.status === 409,
  );
});

test('owner update modifies status, outcome, outcome_note, linked_task_id and validates fields', (t) => {
  const { env } = makeEnv(t, DEFAULT_SITES);
  const created = submitGrowth({
    kind: 'experiment',
    site: 'beta.tools',
    key: 'exp-cta-copy',
    title: 'Test pricing CTA copy',
    detail: 'Hypothesis: action-oriented CTA boosts clicks.',
    evidence: '2026-12-19 baseline screenshot saved.',
    metric: 'Pricing CTR',
    baseline: '2.1%',
    target: '3.0%',
    due: '2026-12-30',
  }, '站长', { env });

  const updated = updateGrowth({
    id: created.item.id,
    status: 'verified',
    outcome: 'effective',
    outcome_note: 'CTR rose to 3.2% over 10 days.',
    linked_task_id: 'T-0042',
  }, 'owner', { env });

  assert.equal(updated.item.status, 'verified');
  assert.equal(updated.item.outcome, 'effective');
  assert.equal(updated.item.outcome_note, 'CTR rose to 3.2% over 10 days.');
  assert.equal(updated.item.linked_task_id, 'T-0042');
  assert.equal(updated.item.updated_by, 'owner');
  assert.ok(updated.item.updated_at);

  assert.throws(
    () => updateGrowth({ id: created.item.id, status: 'bogus' }, 'owner', { env }),
    (err) => err.status === 400,
  );
  assert.throws(
    () => updateGrowth({ id: created.item.id, linked_task_id: 'bad-id' }, 'owner', { env }),
    (err) => err.status === 400,
  );
  assert.throws(
    () => updateGrowth({ id: 'gr_missing', status: 'closed' }, 'owner', { env }),
    (err) => err.status === 400,
  );
});

test('filters by kind and site and computes accurate counts', (t) => {
  const { env } = makeEnv(t, DEFAULT_SITES);
  // Note: opsSites filters out .example domains, so test with non-.example allowlist
  const sites = [
    { engineId: 'eng_main', siteId: 's_one', domain: 'one-site.org', label: 'One' },
    { engineId: 'eng_main', siteId: 's_two', domain: 'two-site.net', label: 'Two' },
  ];
  env.DOT_OPS_SITES_JSON = JSON.stringify(sites);

  const a = submitGrowth({
    kind: 'competitor', site: 'one-site.org', key: 'k1',
    title: 'Comp 1', detail: 'D1', evidence: 'E1',
  }, '站长', { env });
  submitGrowth({
    kind: 'qa', site: 'one-site.org', key: 'k2',
    title: 'QA 1', detail: 'D2', evidence: 'E2',
  }, '站长', { env });
  submitGrowth({
    kind: 'experiment', site: 'two-site.net', key: 'k3',
    title: 'Exp 1', detail: 'D3', evidence: 'E3',
  }, '站长', { env });

  updateGrowth({ id: a.item.id, status: 'closed', outcome: 'fixed' }, '站长', { env });

  const all = listGrowth({ env });
  assert.equal(all.status, 'ready');
  assert.equal(all.items.length, 3);
  assert.deepEqual(all.counts, { competitor: 1, qa: 1, experiment: 1, open: 2, done: 1 });

  const onlyQa = listGrowth({ kind: 'qa', env });
  assert.equal(onlyQa.items.length, 1);
  assert.equal(onlyQa.items[0].key, 'k2');
  assert.deepEqual(onlyQa.counts, { competitor: 1, qa: 1, experiment: 1, open: 2, done: 1 });

  const onlyOne = listGrowth({ site: 'one-site.org', env });
  assert.equal(onlyOne.items.length, 2);
  assert.deepEqual(onlyOne.counts, { competitor: 1, qa: 1, experiment: 0, open: 1, done: 1 });
});
