import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  KeywordPoolError,
  listKeywordPool,
  discoverKeyword,
  claimKeyword,
  appendKeywordEvidence,
  reviewKeyword,
  decideKeyword,
} from '../src/keyword-pool.mjs';

function makeEnv(t, sites) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inf-kw-pool-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { JOT_DATA: dir };
  if (sites !== undefined) env.DOT_OPS_SITES_JSON = JSON.stringify(sites);
  return { dir, env };
}

const DUN = { id: 'tok_dun_1', role: 'dun' };
const HUANG = { id: 'tok_huang_1', role: 'huangdou' };
const HUANG2 = { id: 'tok_huang_2', role: 'huangdou' };
const LAN = { id: 'tok_lan_1', role: 'landun' };
const OWNER = { id: 'tok_owner_1', role: 'owner' };

test('actor validation: rejects missing, default, or invalid roles and unknown fields', (t) => {
  const { env } = makeEnv(t, undefined);

  assert.throws(
    () => discoverKeyword({
      keyword: 'valid kw',
      key: 'k-no-actor',
      intent: 'test',
      source_url: 'https://example.com/a',
      evidence_summary: 'sig',
    }, undefined, { env }),
    (err) => err instanceof KeywordPoolError && err.status === 403 && err.code === 'forbidden_role',
  );

  assert.throws(
    () => discoverKeyword({
      keyword: 'valid kw',
      key: 'k-bad-role',
      intent: 'test',
      source_url: 'https://example.com/a',
      evidence_summary: 'sig',
    }, { id: 'x', role: 'admin' }, { env }),
    (err) => err.status === 403 && err.code === 'forbidden_role',
  );

  assert.throws(
    () => discoverKeyword({
      keyword: 'valid kw',
      key: 'k-no-id',
      intent: 'test',
      source_url: 'https://example.com/a',
      evidence_summary: 'sig',
    }, { id: '   ', role: 'dun' }, { env }),
    (err) => err.status === 400,
  );

  assert.throws(
    () => discoverKeyword({
      keyword: 'valid kw',
      key: 'k-extra',
      intent: 'test',
      source_url: 'https://example.com/a',
      evidence_summary: 'sig',
      unknown_top_field: 123,
    }, DUN, { env }),
    (err) => err.status === 400 && err.code === 'unknown_field',
  );
});

test('discoverKeyword: NFKC dedup, full-payload idempotency, optional/calendar date, and sanitization', (t) => {
  const { dir, env } = makeEnv(t, [
    { engineId: 'eng_main', siteId: 's_1', domain: 'robloxcodex.com', label: 'Roblox Codex' },
  ]);

  // Invalid calendar dates rejected
  for (const badDate of ['2026-02-30', '2026-13-01', '2026-00-10', 'not-a-date']) {
    assert.throws(
      () => discoverKeyword({
        keyword: 'date test',
        key: `k-date-${badDate}`,
        intent: 'test date',
        source_url: 'https://example.com/d',
        first_seen_at: badDate,
        evidence_summary: 'sig',
      }, DUN, { env }),
      (err) => err.status === 400 && err.code === 'invalid_date',
    );
  }

  // Omitted first_seen_at uses server today YYYY-MM-DD
  const r1 = discoverKeyword({
    keyword: '  Ｄｉａｇｒａｍｓ   in TUI ',
    key: 'dun-tui-1',
    category: 'tool',
    intent: 'Check how Mermaid/ASCII diagrams fit in terminal width',
    source_url: 'https://news.ycombinator.com/item?id=999999',
    evidence_summary: 'HN thread asking for TUI diagram readability tools',
  }, DUN, { env });
  assert.equal(r1.duplicate, false);
  assert.equal(r1.item.status, 'discovered');
  assert.equal(r1.item.next_owner, 'huangdou');
  assert.equal(r1.item.discovered_by, 'Dun');
  assert.match(r1.item.first_seen_at, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(r1.item.discovered_by_id, undefined);
  assert.equal(r1.item.discovery_key, undefined);
  assert.equal(r1.item.evidence[0].key, undefined);
  assert.equal(r1.item.evidence[0].by_id, undefined);
  assert.equal(r1.item.evidence[0].by, 'Dun');

  // Verify dataFormat: 1 on disk
  const disk = JSON.parse(fs.readFileSync(path.join(dir, 'keyword-pool.json'), 'utf8'));
  assert.equal(disk.dataFormat, 1);

  // Idempotent retry with omitted first_seen_at
  const r2 = discoverKeyword({
    keyword: 'diagrams in tui',
    key: 'dun-tui-1',
    category: 'tool',
    intent: 'Check how Mermaid/ASCII diagrams fit in terminal width',
    source_url: 'https://news.ycombinator.com/item?id=999999',
    evidence_summary: 'HN thread asking for TUI diagram readability tools',
  }, DUN, { env });
  assert.equal(r2.duplicate, true);
  assert.equal(r2.item.id, r1.item.id);

  // Same key + different evidence_summary => 409 conflict
  assert.throws(
    () => discoverKeyword({
      keyword: 'diagrams in tui',
      key: 'dun-tui-1',
      category: 'tool',
      intent: 'Check how Mermaid/ASCII diagrams fit in terminal width',
      source_url: 'https://news.ycombinator.com/item?id=999999',
      evidence_summary: 'Changed summary',
    }, DUN, { env }),
    (err) => err.status === 409 && err.code === 'duplicate_key_conflict',
  );

  // Different key + same normalized keyword => deduped
  const r3 = discoverKeyword({
    keyword: 'DIAGRAMS IN TUI',
    key: 'dun-tui-2',
    category: 'tool',
    intent: 'Another phrasing',
    source_url: 'https://reddit.com/r/commandline',
    evidence_summary: 'Reddit post',
  }, DUN, { env });
  assert.equal(r3.duplicate, true);
  assert.equal(r3.dedup_reason, 'keyword_exists');

  // listKeywordPool without ownerView omits sites; with ownerView returns only { domain, label }
  const publicList = listKeywordPool({}, { env });
  assert.equal(publicList.total, 1);
  assert.equal('sites' in publicList, false);
  assert.equal(publicList.items[0].discovered_by, 'Dun');
  assert.equal(publicList.items[0].discovered_by_id, undefined);

  const ownerList = listKeywordPool({}, { env, ownerView: true });
  assert.deepEqual(ownerList.sites, [{ domain: 'robloxcodex.com', label: 'Roblox Codex' }]);
  assert.equal(ownerList.sites[0].engineId, undefined);
  assert.equal(ownerList.sites[0].siteId, undefined);
});

test('URL & text security: blocks http, javascript, private IP/localhost, userinfo, encoded/plain credentials without echoing', (t) => {
  const { env } = makeEnv(t, undefined);
  const badUrls = [
    'http://example.com/page',
    'javascript:alert(1)',
    'https://127.0.0.1:8766/secret',
    'https://localhost/admin',
    'https://10.0.0.5/internal',
    'https://192.168.1.1/router',
    'https://[::1]/loopback',
    'https://user:supersecret@example.com/path',
    'https://example.com/page?token=abc123456',
    'https://example.com/page?%74%6f%6b%65%6e=xyz',
    'https://example.com/page?api_key=mykey123',
    'https://example.com/page?auth=1',
    'https://example.com/page#access_token=secretxyz',
    'https://example.com/page#%73%65%63%72%65%74=123',
    'https://example.com/%74%6f%6b%65%6e=secretval/foo',
  ];

  for (let i = 0; i < badUrls.length; i += 1) {
    assert.throws(
      () => discoverKeyword({
        keyword: `safe url test ${i}`,
        key: `k-bad-url-${i}`,
        intent: 'Test',
        source_url: badUrls[i],
        evidence_summary: 'URL check',
      }, DUN, { env }),
      (err) => {
        assert.equal(err.status, 400);
        assert.equal(err.message.includes('supersecret'), false);
        assert.equal(err.message.includes('secretxyz'), false);
        assert.equal(err.message.includes('mykey123'), false);
        return true;
      },
    );
  }

  assert.throws(
    () => discoverKeyword({
      keyword: 'secret text test',
      key: 'k-bad-txt',
      intent: 'Bearer abcdefghijklmnop123456',
      source_url: 'https://example.com/',
      evidence_summary: 'Secret leak',
    }, DUN, { env }),
    (err) => err.status === 400 && !err.message.includes('abcdefghijklmnop123456'),
  );
});

test('metrics validation: intersection logic, integer bounds, and no zero-fill for omitted fields', (t) => {
  const { env } = makeEnv(t, undefined);

  // fresh_low_rd_count without new_pages_90d / rd_0_5_count => 400
  assert.throws(
    () => discoverKeyword({
      keyword: 'metrics missing pair',
      key: 'm-1',
      intent: 'Test metrics',
      source_url: 'https://example.com/m1',
      evidence_summary: 'Metrics',
      metrics: { fresh_low_rd_count: 6 },
    }, DUN, { env }),
    (err) => err.status === 400 && err.code === 'invalid_metrics',
  );

  // fresh_low_rd_count > rd_0_5_count => 400
  assert.throws(
    () => discoverKeyword({
      keyword: 'metrics contradiction',
      key: 'm-2',
      intent: 'Test metrics',
      source_url: 'https://example.com/m2',
      evidence_summary: 'Metrics',
      metrics: { new_pages_90d: 8, rd_0_5_count: 5, fresh_low_rd_count: 6 },
    }, DUN, { env }),
    (err) => err.status === 400 && err.code === 'invalid_metrics',
  );

  // fresh_low_rd_count violates lower bound: 8 + 8 - 10 = 6, so 4 is impossible => 400
  assert.throws(
    () => discoverKeyword({
      keyword: 'metrics lower bound contradiction',
      key: 'm-2b',
      intent: 'Test metrics',
      source_url: 'https://example.com/m2b',
      evidence_summary: 'Metrics',
      metrics: { new_pages_90d: 8, rd_0_5_count: 8, fresh_low_rd_count: 4 },
    }, DUN, { env }),
    (err) => err.status === 400 && err.code === 'invalid_metrics',
  );

  // kd > 100 or non-integer top10_weakest_age_days => 400
  assert.throws(
    () => discoverKeyword({
      keyword: 'metrics kd out of range',
      key: 'm-kd-101',
      intent: 'Test metrics',
      source_url: 'https://example.com/mkd',
      evidence_summary: 'Metrics',
      metrics: { kd: 101 },
    }, DUN, { env }),
    (err) => err.status === 400 && err.code === 'invalid_metrics',
  );

  assert.throws(
    () => discoverKeyword({
      keyword: 'metrics weakest age float',
      key: 'm-age-float',
      intent: 'Test metrics',
      source_url: 'https://example.com/mage',
      evidence_summary: 'Metrics',
      metrics: { top10_weakest_age_days: 12.5 },
    }, DUN, { env }),
    (err) => err.status === 400 && err.code === 'invalid_metrics',
  );

  // Out-of-range integer or unknown field => 400
  assert.throws(
    () => discoverKeyword({
      keyword: 'metrics out of range',
      key: 'm-3',
      intent: 'Test metrics',
      source_url: 'https://example.com/m3',
      evidence_summary: 'Metrics',
      metrics: { new_pages_90d: 11 },
    }, DUN, { env }),
    (err) => err.status === 400 && err.code === 'invalid_metrics',
  );

  assert.throws(
    () => discoverKeyword({
      keyword: 'metrics unknown key',
      key: 'm-4',
      intent: 'Test metrics',
      source_url: 'https://example.com/m4',
      evidence_summary: 'Metrics',
      metrics: { dr: 25 },
    }, DUN, { env }),
    (err) => err.status === 400 && err.code === 'unknown_field',
  );

  // Omitted metrics fields remain undefined (never 0)
  const ok = discoverKeyword({
    keyword: 'metrics sparse',
    key: 'm-5',
    intent: 'Test metrics',
    source_url: 'https://example.com/m5',
    evidence_summary: 'Metrics',
    metrics: { kd: 12 },
  }, DUN, { env });
  assert.equal(ok.item.evidence[0].metrics.kd, 12);
  assert.equal(ok.item.evidence[0].metrics.new_pages_90d, undefined);
  assert.equal('new_pages_90d' in ok.item.evidence[0].metrics, false);
});

test('claim lifecycle: stage/role gating, same-actor idempotent claim, expiry, stale claim_id, and release', (t) => {
  const { dir, env } = makeEnv(t, undefined);

  const { item } = discoverKeyword({
    keyword: 'terminal diagram fit checker',
    key: 'k1',
    intent: 'Preview diagram column wrapping',
    source_url: 'https://news.ycombinator.com/',
    evidence_summary: 'HN signal',
  }, DUN, { env });

  // Self-claim by discoverer forbidden (403)
  assert.throws(
    () => claimKeyword({ id: item.id }, { id: DUN.id, role: 'huangdou' }, { env }),
    (err) => err.status === 403 && err.code === 'self_review_forbidden',
  );

  // Wrong stage role (landun cannot claim discovered; owner cannot claim discovered)
  assert.throws(
    () => claimKeyword({ id: item.id }, LAN, { env }),
    (err) => err.status === 403 && err.code === 'forbidden_stage_role',
  );
  assert.throws(
    () => claimKeyword({ id: item.id }, OWNER, { env }),
    (err) => err.status === 403 && err.code === 'forbidden_stage_role',
  );

  // Valid claim by huangdou
  const c1 = claimKeyword({ id: item.id, ttl_minutes: 30 }, HUANG, { env });
  assert.equal(c1.claim.by, '黄豆儿');
  assert.ok(c1.claim.claim_id);
  assert.equal(c1.item.status, 'seo_review');
  assert.equal(c1.item.next_owner, 'huangdou');
  // Sanitized item.claim must NOT expose claim_id or by_id
  assert.equal(c1.item.claim.claim_id, undefined);
  assert.equal(c1.item.claim.by_id, undefined);

  // listKeywordPool must NOT expose claim_id
  const listed = listKeywordPool({}, { env });
  assert.equal(listed.items[0].claim.claim_id, undefined);
  assert.equal(listed.items[0].claim.by, '黄豆儿');

  // Same actor retry returns exact same claim_id and expires_at without renewing
  const c1Retry = claimKeyword({ id: item.id, ttl_minutes: 120 }, HUANG, { env });
  assert.equal(c1Retry.idempotent, true);
  assert.equal(c1Retry.claim.claim_id, c1.claim.claim_id);
  assert.equal(c1Retry.claim.expires_at, c1.claim.expires_at);

  // Another huangdou actor blocked while active
  assert.throws(
    () => claimKeyword({ id: item.id }, HUANG2, { env }),
    (err) => err.status === 409 && err.code === 'already_claimed',
  );

  // Same actor.id with remapped role cannot use huangdou's claim to append/release
  assert.throws(
    () => appendKeywordEvidence({
      id: item.id,
      claim_id: c1.claim.claim_id,
      key: 'ev-remap',
      summary: 'Role remap attempt',
    }, { id: HUANG.id, role: 'landun' }, { env }),
    (err) => err.status === 403 && err.code === 'forbidden_stage_role',
  );
  assert.throws(
    () => claimKeyword({
      id: item.id,
      action: 'release',
      claim_id: c1.claim.claim_id,
    }, { id: HUANG.id, role: 'landun' }, { env }),
    (err) => err.status === 403 && err.code === 'forbidden_stage_role',
  );

  // Another actor cannot release
  assert.throws(
    () => claimKeyword({ id: item.id, action: 'release', claim_id: c1.claim.claim_id }, HUANG2, { env }),
    (err) => err.status === 403 && err.code === 'claim_not_owned',
  );

  // Stale/wrong claim_id rejected on append & review & release
  assert.throws(
    () => appendKeywordEvidence({
      id: item.id,
      claim_id: 'clm_wrong',
      key: 'ev-wrong',
      summary: 'Test',
    }, HUANG, { env }),
    (err) => err.status === 409 && err.code === 'stale_claim_id',
  );

  // Valid release with matching claim_id, then re-claimable by huangdou
  const rel = claimKeyword({ id: item.id, action: 'release', claim_id: c1.claim.claim_id }, HUANG, { env });
  assert.equal(rel.released, true);
  assert.equal(rel.item.claim, null);
  assert.equal(rel.item.next_owner, 'huangdou');

  // Old claim_id rejected after release
  assert.throws(
    () => reviewKeyword({
      id: item.id,
      claim_id: c1.claim.claim_id,
      key: 'rev-after-release',
      verdict: 'need_more_evidence',
      reason: 'Should fail',
    }, HUANG, { env }),
    (err) => err.status === 409 && err.code === 'claim_expired_or_missing',
  );

  // Re-claim by HUANG2, then expire on disk, then HUANG can reclaim
  const c2 = claimKeyword({ id: item.id, ttl_minutes: 30 }, HUANG2, { env });
  const p = path.join(dir, 'keyword-pool.json');
  const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
  raw.items[0].claim.expires_at = new Date(Date.now() - 60_000).toISOString();
  fs.writeFileSync(p, JSON.stringify(raw, null, 2));

  // Expired claim_id rejected
  assert.throws(
    () => appendKeywordEvidence({
      id: item.id,
      claim_id: c2.claim.claim_id,
      key: 'ev-expired',
      summary: 'Expired',
    }, HUANG2, { env }),
    (err) => err.status === 409 && err.code === 'claim_expired_or_missing',
  );

  const c3 = claimKeyword({ id: item.id, ttl_minutes: 30 }, HUANG, { env });
  assert.notEqual(c3.claim.claim_id, c2.claim.claim_id);
});

test('A/B/unknown SEO gates, role stage transitions, landun seo_class lock, owner version conflict & reopen', (t) => {
  const { env } = makeEnv(t, [
    { engineId: 'eng_main', siteId: 's_1', domain: 'robloxcodex.com', label: 'Roblox Codex' },
  ]);

  const { item } = discoverKeyword({
    keyword: 'ai chord finder',
    key: 'k-flow',
    intent: 'Detect chords from audio',
    source_url: 'https://example.com/post',
    evidence_summary: 'Initial signal',
    // Discoverer metrics alone must NOT satisfy reviewer's round evidence requirement
    metrics: { new_pages_90d: 8, rd_0_5_count: 8, fresh_low_rd_count: 8 },
  }, DUN, { env });

  const c1 = claimKeyword({ id: item.id }, HUANG, { env });

  // Self-review forbidden (403)
  assert.throws(
    () => reviewKeyword({
      id: item.id,
      claim_id: c1.claim.claim_id,
      key: 'rev-self',
      verdict: 'pass_to_qa',
      seo_class: 'unknown',
      reason: 'Self review',
    }, { id: DUN.id, role: 'huangdou' }, { env }),
    (err) => err.status === 403 && err.code === 'self_review_forbidden',
  );

  // huangdou cannot skip landun with to_owner
  assert.throws(
    () => reviewKeyword({
      id: item.id,
      claim_id: c1.claim.claim_id,
      key: 'rev-skip',
      verdict: 'to_owner',
      seo_class: 'unknown',
      reason: 'Skip QA',
    }, HUANG, { env }),
    (err) => err.status === 403 && err.code === 'forbidden_verdict',
  );

  // a_fresh fails without all 3 >= 6 + reviewer's own HTTPS evidence
  assert.throws(
    () => reviewKeyword({
      id: item.id,
      claim_id: c1.claim.claim_id,
      key: 'rev-afresh-fail',
      verdict: 'pass_to_qa',
      seo_class: 'a_fresh',
      reason: 'Missing fresh_low_rd_count and evidence_url',
      metrics: { new_pages_90d: 7, rd_0_5_count: 7, fresh_low_rd_count: 5 },
    }, HUANG, { env }),
    (err) => err.status === 400 && err.code === 'missing_afresh_evidence',
  );

  // b_aged fails without niche_site_age_days >= 180 + HTTPS evidence
  assert.throws(
    () => reviewKeyword({
      id: item.id,
      claim_id: c1.claim.claim_id,
      key: 'rev-baged-fail',
      verdict: 'pass_to_qa',
      seo_class: 'b_aged',
      reason: 'Only KD no age',
      evidence_url: 'https://example.com/serp-b',
      metrics: { kd: 5, niche_site_age_days: 90 },
    }, HUANG, { env }),
    (err) => err.status === 400 && err.code === 'missing_baged_evidence',
  );

  // Append round evidence with HTTPS URL & valid a_fresh metrics
  const ev = appendKeywordEvidence({
    id: item.id,
    claim_id: c1.claim.claim_id,
    key: 'serp-1',
    kind: 'serp_us',
    summary: 'US Top 10 has 7 pages <90d, 6 with RD 0-5, 6 intersection',
    url: 'https://example.com/serp-us',
    metrics: { new_pages_90d: 7, rd_0_5_count: 6, fresh_low_rd_count: 6 },
  }, HUANG, { env });
  assert.equal(ev.duplicate, false);

  // Idempotent appendKeywordEvidence
  const evDup = appendKeywordEvidence({
    id: item.id,
    claim_id: c1.claim.claim_id,
    key: 'serp-1',
    kind: 'serp_us',
    summary: 'US Top 10 has 7 pages <90d, 6 with RD 0-5, 6 intersection',
    url: 'https://example.com/serp-us',
    metrics: { new_pages_90d: 7, rd_0_5_count: 6, fresh_low_rd_count: 6 },
  }, HUANG, { env });
  assert.equal(evDup.duplicate, true);

  // huangdou passes to QA with a_fresh
  const rv1 = reviewKeyword({
    id: item.id,
    claim_id: c1.claim.claim_id,
    key: 'rev-1',
    verdict: 'pass_to_qa',
    seo_class: 'a_fresh',
    reason: 'Verified 6/10 intersection in US Top 10',
  }, HUANG, { env });
  assert.equal(rv1.item.status, 'product_qa');
  assert.equal(rv1.item.next_owner, 'landun');
  assert.equal(rv1.item.seo_class, 'a_fresh');
  assert.equal(rv1.item.claim, null);

  // Idempotent retry of reviewKeyword after claim was auto-released
  const rv1Dup = reviewKeyword({
    id: item.id,
    claim_id: c1.claim.claim_id,
    key: 'rev-1',
    verdict: 'pass_to_qa',
    seo_class: 'a_fresh',
    reason: 'Verified 6/10 intersection in US Top 10',
  }, HUANG, { env });
  assert.equal(rv1Dup.duplicate, true);

  // landun claims product_qa
  const c2 = claimKeyword({ id: item.id }, LAN, { env });
  assert.equal(c2.claim.by, '蓝墩儿');

  // landun cannot change seo_class
  assert.throws(
    () => reviewKeyword({
      id: item.id,
      claim_id: c2.claim.claim_id,
      key: 'rev-lan-bad-class',
      verdict: 'to_owner',
      seo_class: 'crowded',
      reason: 'Trying to alter seo_class',
    }, LAN, { env }),
    (err) => err.status === 403 && err.code === 'forbidden_seo_class_change',
  );

  // landun submits to_owner without passing seo_class (keeps a_fresh)
  const rv2 = reviewKeyword({
    id: item.id,
    claim_id: c2.claim.claim_id,
    key: 'rev-lan-1',
    verdict: 'to_owner',
    reason: 'MVP feasible in 1 day',
  }, LAN, { env });
  assert.equal(rv2.item.status, 'owner_review');
  assert.equal(rv2.item.next_owner, 'owner');
  assert.equal(rv2.item.seo_class, 'a_fresh');

  // Non-owner cannot decide
  assert.throws(
    () => decideKeyword({
      id: item.id,
      expected_version: rv2.item.version,
      decision: 'reject',
      reason: 'Nope',
    }, HUANG, { env }),
    (err) => err.status === 403 && err.code === 'forbidden_role',
  );

  // Wrong expected_version => 409 version_conflict
  assert.throws(
    () => decideKeyword({
      id: item.id,
      expected_version: rv2.item.version - 1,
      decision: 'reject',
      reason: 'Stale version',
    }, OWNER, { env }),
    (err) => err.status === 409 && err.code === 'version_conflict',
  );

  // attach_existing checks allowlist
  assert.throws(
    () => decideKeyword({
      id: item.id,
      expected_version: rv2.item.version,
      decision: 'attach_existing',
      linked_site: 'evil.com',
      reason: 'Bad site',
    }, OWNER, { env }),
    (err) => err.status === 400 && err.code === 'site_not_allowed',
  );

  // Owner rejects with current version
  const dec = decideKeyword({
    id: item.id,
    expected_version: rv2.item.version,
    decision: 'reject',
    reason: 'Too narrow',
  }, OWNER, { env });
  assert.equal(dec.item.status, 'rejected');
  assert.equal(dec.item.owner_decision.decided_by, '站长');
  assert.equal(dec.item.owner_decision.decided_by_id, undefined);
  assert.equal(dec.item.decision_history.length, 1);

  // Cannot auto-revive rejected keyword
  assert.throws(
    () => discoverKeyword({
      keyword: 'ai chord finder',
      key: 'k-revive',
      intent: 'Try revive',
      source_url: 'https://example.com/2',
      evidence_summary: 'Retry',
    }, DUN, { env }),
    (err) => err.status === 409 && err.code === 'rejected_no_autorevive',
  );

  // Owner reopens terminal keyword
  const reopened = decideKeyword({
    id: item.id,
    expected_version: dec.item.version,
    decision: 'reopen',
    reason: 'New surge',
  }, OWNER, { env });
  assert.equal(reopened.item.status, 'discovered');
  assert.equal(reopened.item.next_owner, 'huangdou');
  assert.equal(reopened.item.seo_class, 'unknown');
  assert.equal(reopened.item.owner_decision, null);
  assert.equal(reopened.item.claim, null);
  assert.equal(reopened.item.decision_history.length, 2);

  // Old review key from previous epoch cannot replay
  const c3 = claimKeyword({ id: item.id }, HUANG, { env });
  assert.throws(
    () => reviewKeyword({
      id: item.id,
      claim_id: c3.claim.claim_id,
      key: 'rev-1',
      verdict: 'pass_to_qa',
      seo_class: 'a_fresh',
      reason: 'Verified 6/10 intersection in US Top 10',
    }, HUANG, { env }),
    (err) => err.status === 409 && err.code === 'stale_reopen_epoch',
  );

  // Old-epoch evidence/reviews have is_current_round: false; new-epoch have is_current_round: true
  const evNew = appendKeywordEvidence({
    id: item.id,
    claim_id: c3.claim.claim_id,
    key: 'serp-epoch-2',
    summary: 'Rechecked in epoch 2',
    url: 'https://example.com/serp-2',
  }, HUANG, { env });
  assert.equal(evNew.item.evidence[0].is_current_round, false);
  assert.equal(evNew.item.evidence[evNew.item.evidence.length - 1].is_current_round, true);
  assert.equal(evNew.item.reviews[0].is_current_round, false);
  assert.equal(evNew.item.reopen_epoch, undefined);

  // huangdou passing seo_class: 'unknown' does not inherit old a_fresh/b_aged
  const rvUnknown = reviewKeyword({
    id: item.id,
    claim_id: c3.claim.claim_id,
    key: 'rev-epoch-2-unknown',
    verdict: 'need_more_evidence',
    seo_class: 'unknown',
    reason: 'Resetting classification to unknown pending fresh SERP',
  }, HUANG, { env });
  assert.equal(rvUnknown.item.seo_class, 'unknown');
  assert.equal(rvUnknown.item.reviews[rvUnknown.item.reviews.length - 1].is_current_round, true);
});

test('storage resilience: rejects corrupt JSON without overwriting and respects file lock', (t) => {
  const { dir, env } = makeEnv(t, undefined);
  const storePath = path.join(dir, 'keyword-pool.json');

  // Corrupt JSON on disk => 409 storage_corrupt and file untouched
  fs.writeFileSync(storePath, '{corrupt json', 'utf8');
  assert.throws(
    () => listKeywordPool({}, { env }),
    (err) => err.status === 409 && err.code === 'storage_corrupt',
  );
  assert.throws(
    () => discoverKeyword({
      keyword: 'corrupt test',
      key: 'k-corrupt',
      intent: 'Test',
      source_url: 'https://example.com/',
      evidence_summary: 'Test',
    }, DUN, { env }),
    (err) => err.status === 409 && err.code === 'storage_corrupt',
  );
  assert.equal(fs.readFileSync(storePath, 'utf8'), '{corrupt json');

  // Blank / whitespace-only file => 409 storage_corrupt and file untouched
  fs.writeFileSync(storePath, '   \n  ', 'utf8');
  assert.throws(
    () => listKeywordPool({}, { env }),
    (err) => err.status === 409 && err.code === 'storage_corrupt',
  );
  assert.throws(
    () => discoverKeyword({
      keyword: 'blank test',
      key: 'k-blank',
      intent: 'Test',
      source_url: 'https://example.com/',
      evidence_summary: 'Test',
    }, DUN, { env }),
    (err) => err.status === 409 && err.code === 'storage_corrupt',
  );
  assert.equal(fs.readFileSync(storePath, 'utf8'), '   \n  ');

  // Invalid item structure => 409 storage_corrupt
  fs.writeFileSync(storePath, JSON.stringify({ dataFormat: 1, items: [{ bad: true }] }), 'utf8');
  assert.throws(
    () => listKeywordPool({}, { env }),
    (err) => err.status === 409 && err.code === 'storage_corrupt',
  );

  // Remove corrupt file and test active .lock contention (withFileLock from tasks.mjs)
  fs.unlinkSync(storePath);
  const lockPath = `${storePath}.lock`;
  fs.writeFileSync(lockPath, '999999', 'utf8');
  assert.throws(
    () => discoverKeyword({
      keyword: 'lock test',
      key: 'k-lock',
      intent: 'Test',
      source_url: 'https://example.com/',
      evidence_summary: 'Test',
    }, DUN, { env }),
    (err) => err.status === 409,
  );
  fs.unlinkSync(lockPath);
});

test('concurrent two-process writes preserve both records under withFileLock', async (t) => {
  const { dir, env } = makeEnv(t, undefined);
  const kpUrl = new URL('../src/keyword-pool.mjs', import.meta.url).href;

  const runChild = (idx) => new Promise((resolve, reject) => {
    const script = `
      import { discoverKeyword } from ${JSON.stringify(kpUrl)};
      discoverKeyword({
        keyword: 'concurrent keyword ' + ${idx},
        key: 'conc-' + ${idx},
        intent: 'Concurrent write test ' + ${idx},
        source_url: 'https://example.com/conc/' + ${idx},
        evidence_summary: 'Signal ' + ${idx},
      }, { id: 'tok_dun_' + ${idx}, role: 'dun' }, { env: { JOT_DATA: ${JSON.stringify(dir)} } });
    `;
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      cwd: path.dirname(fileURLToPath(new URL('../src/keyword-pool.mjs', import.meta.url))),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`child ${idx} exited ${code}: ${stderr}`));
    });
  });

  await Promise.all([runChild(1), runChild(2)]);

  const list = listKeywordPool({}, { env });
  assert.equal(list.total, 2);
  const keywords = list.items.map((x) => x.keyword).sort();
  assert.deepEqual(keywords, ['concurrent keyword 1', 'concurrent keyword 2']);
});
