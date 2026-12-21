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

test('cross-review flows, same-role token anti-self-review, and review_stage/suggested_reviewer projections', (t) => {
  const { dir, env } = makeEnv(t, [
    { engineId: 'eng_main', siteId: 's_1', domain: 'example-site.com', label: 'Example Site' },
  ]);

  const mHuang = {
    managed: true,
    agentKey: 'huangdou',
    tokenId: 'tok_m_hd_1',
    name: '黄豆儿',
    allowDiscover: true,
    allowSeoReview: true,
    allowQaReview: false,
  };
  const mHuang2 = { ...mHuang, tokenId: 'tok_m_hd_2' };
  const mLandun = {
    managed: true,
    agentKey: 'landun',
    tokenId: 'tok_m_ld_1',
    name: '蓝墩儿',
    allowDiscover: true,
    allowSeoReview: false,
    allowQaReview: true,
  };
  const mAgy = {
    managed: true,
    agentKey: 'antigravity',
    tokenId: 'tok_m_agy_1',
    name: 'Antigravity',
    allowDiscover: false,
    allowSeoReview: true,
    allowQaReview: true,
  };
  const mDun = {
    managed: true,
    agentKey: 'dun',
    tokenId: 'tok_m_dun_1',
    name: 'Dun',
    allowDiscover: true,
    allowSeoReview: true,
    allowQaReview: true,
  };

  // Flow 1: Huangdou discovers -> AGY does SEO -> Landun does QA -> owner_review
  const f1 = discoverKeyword({
    keyword: 'huangdou found tool',
    key: 'hd-found-1',
    category: 'tool',
    intent: 'Help users inspect CSV quickly',
    source_url: 'https://example.com/hd-found-1',
    evidence_summary: 'Trending on Reddit',
  }, mHuang, { env });
  assert.equal(f1.item.review_stage, 'seo_review');
  assert.equal(f1.item.suggested_reviewer, 'Antigravity 或 Dun（需补位授权）');
  assert.equal(f1.item.next_owner, 'huangdou');

  // Dedup across different discoverers
  const f1Dup = discoverKeyword({
    keyword: '  HUANGDOU FOUND TOOL  ',
    key: 'ld-dup-1',
    category: 'tool',
    intent: 'Duplicate check',
    source_url: 'https://example.com/ld-dup-1',
    evidence_summary: 'Same keyword submitted by Landun',
  }, mLandun, { env });
  assert.equal(f1Dup.duplicate, true);
  assert.equal(f1Dup.dedup_reason, 'keyword_exists');

  // Self-review blocked: same managed agent with another token AND legacy same role
  assert.throws(
    () => claimKeyword({ id: f1.item.id }, mHuang2, { env }),
    (err) => err.status === 403 && err.code === 'self_review_forbidden',
  );
  assert.throws(
    () => claimKeyword({ id: f1.item.id }, HUANG2, { env }),
    (err) => err.status === 403 && err.code === 'self_review_forbidden',
  );

  // AGY claims and marks need_more_evidence -> needs_evidence keeps avoiding Huangdou
  const cAgy1 = claimKeyword({ id: f1.item.id }, mAgy, { env });
  const revNeed = reviewKeyword({
    id: f1.item.id,
    claim_id: cAgy1.claim.claim_id,
    key: 'agy-need-1',
    verdict: 'need_more_evidence',
    seo_class: 'unknown',
    reason: 'Need more SERP age samples',
  }, mAgy, { env });
  assert.equal(revNeed.item.status, 'needs_evidence');
  assert.equal(revNeed.item.review_stage, 'needs_evidence');
  assert.equal(revNeed.item.suggested_reviewer, 'Antigravity 或 Dun（需补位授权）');

  // AGY reclaims and passes SEO -> product_qa suggests Landun
  const cAgy2 = claimKeyword({ id: f1.item.id }, mAgy, { env });
  const revSeo1 = reviewKeyword({
    id: f1.item.id,
    claim_id: cAgy2.claim.claim_id,
    key: 'agy-seo-1',
    verdict: 'pass_to_qa',
    seo_class: 'b_aged',
    reason: 'Verified aged niche site',
    evidence_url: 'https://example.com/serp-agy-1',
    metrics: { niche_site_age_days: 300 },
  }, mAgy, { env });
  assert.equal(revSeo1.item.status, 'product_qa');
  assert.equal(revSeo1.item.review_stage, 'product_qa');
  assert.equal(revSeo1.item.suggested_reviewer, '蓝墩儿');

  // Cross-stage blocked: AGY cannot also do QA in same round
  assert.throws(
    () => claimKeyword({ id: f1.item.id }, mAgy, { env }),
    (err) => err.status === 403 && err.code === 'cross_stage_self_review_forbidden',
  );

  // Landun completes QA -> owner_review
  const cLd1 = claimKeyword({ id: f1.item.id }, mLandun, { env });
  const revQa1 = reviewKeyword({
    id: f1.item.id,
    claim_id: cLd1.claim.claim_id,
    key: 'ld-qa-1',
    verdict: 'to_owner',
    reason: 'MVP validated',
    evidence_url: 'https://example.com/qa-ld-1',
  }, mLandun, { env });
  assert.equal(revQa1.item.status, 'owner_review');
  assert.equal(revQa1.item.review_stage, 'owner_review');
  assert.equal(revQa1.item.suggested_reviewer, '站长');

  // Owner rejects -> done; reopen -> seo_review still avoids Huangdou
  const rej1 = decideKeyword({
    id: f1.item.id,
    expected_version: revQa1.item.version,
    decision: 'reject',
    reason: 'Wait for stronger signal',
  }, OWNER, { env });
  assert.equal(rej1.item.review_stage, 'done');
  assert.equal(rej1.item.suggested_reviewer, '');

  const reopen1 = decideKeyword({
    id: f1.item.id,
    expected_version: rej1.item.version,
    decision: 'reopen',
    reason: 'Volume spiked again',
  }, OWNER, { env });
  assert.equal(reopen1.item.review_stage, 'seo_review');
  assert.equal(reopen1.item.suggested_reviewer, 'Antigravity 或 Dun（需补位授权）');

  // Flow 2: Landun discovers -> Huangdou does SEO -> Dun does QA -> owner_review
  const f2 = discoverKeyword({
    keyword: 'landun found widget',
    key: 'ld-found-1',
    category: 'saas',
    intent: 'Quick pricing page audit widget',
    source_url: 'https://example.com/ld-found-1',
    evidence_summary: 'Customer interview request',
  }, mLandun, { env });
  assert.equal(f2.item.review_stage, 'seo_review');
  assert.equal(f2.item.suggested_reviewer, '黄豆儿');

  const cHd2 = claimKeyword({ id: f2.item.id }, mHuang, { env });
  const revSeo2 = reviewKeyword({
    id: f2.item.id,
    claim_id: cHd2.claim.claim_id,
    key: 'hd-seo-2',
    verdict: 'pass_to_qa',
    seo_class: 'b_aged',
    reason: 'Low competition aged sites',
    evidence_url: 'https://example.com/serp-hd-2',
    metrics: { niche_site_age_days: 220 },
  }, mHuang, { env });
  assert.equal(revSeo2.item.review_stage, 'product_qa');
  assert.equal(revSeo2.item.suggested_reviewer, 'Antigravity 或 Dun（需补位授权）');

  // Landun cannot self-review QA on own discovery
  assert.throws(
    () => claimKeyword({ id: f2.item.id }, mLandun, { env }),
    (err) => err.status === 403 && err.code === 'self_review_forbidden',
  );

  const cDun2 = claimKeyword({ id: f2.item.id }, mDun, { env });
  const revQa2 = reviewKeyword({
    id: f2.item.id,
    claim_id: cDun2.claim.claim_id,
    key: 'dun-qa-2',
    verdict: 'to_owner',
    reason: 'Feasible MVP',
    evidence_url: 'https://example.com/qa-dun-2',
  }, mDun, { env });
  assert.equal(revQa2.item.status, 'owner_review');
  assert.equal(revQa2.item.review_stage, 'owner_review');
  assert.equal(revQa2.item.suggested_reviewer, '站长');

  // When Dun did SEO on a Landun discovery, product_qa suggests Antigravity specifically
  const f3 = discoverKeyword({
    keyword: 'landun found parser',
    key: 'ld-found-2',
    category: 'tool',
    intent: 'Parse structured logs locally',
    source_url: 'https://example.com/ld-found-2',
    evidence_summary: 'GitHub issue spike',
  }, mLandun, { env });
  const cDunSeo = claimKeyword({ id: f3.item.id }, mDun, { env });
  const revDunSeo = reviewKeyword({
    id: f3.item.id,
    claim_id: cDunSeo.claim.claim_id,
    key: 'dun-seo-3',
    verdict: 'pass_to_qa',
    seo_class: 'b_aged',
    reason: 'SERP gap verified',
    evidence_url: 'https://example.com/serp-dun-3',
    metrics: { niche_site_age_days: 200 },
  }, mDun, { env });
  assert.equal(revDunSeo.item.review_stage, 'product_qa');
  assert.equal(revDunSeo.item.suggested_reviewer, 'Antigravity（需补位授权）');

  // Legacy same-role different token self-review blocked (simulated legacy huangdou discovery on disk)
  const storePath = path.join(dir, 'keyword-pool.json');
  const disk = JSON.parse(fs.readFileSync(storePath, 'utf8'));
  disk.items.push({
    ...disk.items[0],
    id: 'kw_legacy_hd_disc',
    discovery_key: 'legacy-hd-disc',
    dedup_key: 'legacy hd disc::us::en',
    keyword: 'legacy hd disc',
    normalized_keyword: 'legacy hd disc',
    discovered_by: '黄豆儿',
    discovered_by_role: 'huangdou',
    discovered_by_id: 'tok_huang_old_1',
    discovered_by_agent_key: undefined,
    discovered_by_token_id: undefined,
    status: 'discovered',
    next_owner: 'huangdou',
    claim: null,
    reviews: [],
    reopen_epoch: 0,
    version: 1,
  });
  fs.writeFileSync(storePath, JSON.stringify(disk, null, 2));
  assert.throws(
    () => claimKeyword({ id: 'kw_legacy_hd_disc' }, { id: 'tok_huang_other_2', role: 'huangdou' }, { env }),
    (err) => err.status === 403 && err.code === 'self_review_forbidden',
  );
});
