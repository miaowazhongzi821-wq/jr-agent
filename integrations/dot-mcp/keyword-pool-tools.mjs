import { z } from 'zod';
import { KeywordPoolError } from '../../src/keyword-pool.mjs';

const VALID_ROLES = new Set(['dun', 'huangdou', 'landun', 'antigravity']);
const WRITE_ROLES = new Set(['dun', 'huangdou', 'landun']);
const SAFE_KW_ERROR_CODES = new Set([
  'invalid_input',
  'invalid_key',
  'invalid_url',
  'invalid_date',
  'invalid_region',
  'invalid_lang',
  'invalid_category',
  'invalid_metrics',
  'invalid_status',
  'invalid_owner',
  'invalid_verdict',
  'invalid_seo_class',
  'invalid_decision',
  'invalid_version',
  'unsafe_text',
  'not_found',
  'forbidden_role',
  'forbidden_stage_role',
  'self_review_forbidden',
  'cross_stage_self_review_forbidden',
  'already_claimed',
  'claim_expired_or_missing',
  'claim_not_owned',
  'stale_claim_id',
  'terminal_status',
  'duplicate_key_conflict',
  'rejected_no_autorevive',
  'evidence_key_conflict',
  'review_key_conflict',
  'stale_reopen_epoch',
  'missing_afresh_evidence',
  'missing_baged_evidence',
  'keyword_conflict',
  'storage_busy',
]);

/**
 * 解析环境变量 DOT_MCP_ACTOR_MAP（JSON：{ tokenId: role }），
 * 仅允许 dun / huangdou / landun / antigravity，拒绝原型键与 owner。
 */
export function parseActorMap(rawMap) {
  const out = Object.create(null);
  if (typeof rawMap !== 'string' || !rawMap.trim()) return out;
  let parsed;
  try {
    parsed = JSON.parse(rawMap);
  } catch {
    return out;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return out;
  for (const [k, v] of Object.entries(parsed)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    const key = typeof k === 'string' ? k.trim() : '';
    const role = typeof v === 'string' ? v.trim().toLowerCase() : '';
    if (key && VALID_ROLES.has(role)) {
      out[key] = role;
    }
  }
  return out;
}

/**
 * 根据 mcp-tokens 认证返回的 principal.id 精确解析角色。
 * 未配置 id（如旧主令牌）或未在 DOT_MCP_ACTOR_MAP 中显式绑定时返回 null（默认关闭池工具）。
 */
export function resolveKeywordPoolActor(principal, env = process.env) {
  if (!principal || typeof principal !== 'object') return null;
  const principalId = typeof principal.id === 'string' ? principal.id.trim() : '';
  if (!principalId) return null;
  const map = parseActorMap(env?.DOT_MCP_ACTOR_MAP);
  const role = Object.prototype.hasOwnProperty.call(map, principalId) ? map[principalId] : '';
  if (!role || !VALID_ROLES.has(role)) return null;
  return { id: principalId, role };
}

function wrapKeywordPoolTool(fn) {
  return async (args) => {
    try {
      const value = await fn(args);
      return { content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value };
    } catch (e) {
      if (e instanceof KeywordPoolError && SAFE_KW_ERROR_CODES.has(e.code)) {
        const msg = `${e.code}: ${typeof e.message === 'string' ? e.message.slice(0, 180) : 'request rejected'}`;
        return { isError: true, content: [{ type: 'text', text: msg }] };
      }
      return { isError: true, content: [{ type: 'text', text: 'Operation unavailable; check the server configuration.' }] };
    }
  };
}

const metricsSchema = z.object({
  kd: z.number().min(0).max(100).optional(),
  monthly_volume: z.number().min(0).max(1e9).optional(),
  new_pages_90d: z.number().int().min(0).max(10).optional(),
  rd_0_5_count: z.number().int().min(0).max(10).optional(),
  fresh_low_rd_count: z.number().int().min(0).max(10).optional(),
  top10_weakest_age_days: z.number().int().min(0).max(36500).optional(),
  niche_site_age_days: z.number().int().min(0).max(36500).optional(),
  trend: z.string().trim().max(120).optional(),
}).strict().optional();

const claimIdArg = z.string().trim().min(1).max(64);
const extKeyArg = z.string().regex(/^[a-zA-Z0-9._:-]{1,90}$/);

const makeSpec = (title, description, inputSchema, readOnlyHint) => ({
  title,
  description,
  inputSchema,
  annotations: { readOnlyHint, destructiveHint: false, idempotentHint: true, openWorldHint: false },
});

function registerKeywordPoolReadTool(register, { env, listKeywordPool }) {
  register('list_keyword_pool', makeSpec(
    'List independent new keyword pool',
    'Read sanitized candidate new keywords across all stages (not bound to existing sites). Supports status, next_owner (compatibility stage field: huangdou = SEO review stage, landun = product QA stage, owner = owner decision), q, limit, and offset pagination.',
    z.object({
      status: z.enum(['discovered', 'seo_review', 'product_qa', 'owner_review', 'needs_evidence', 'approved_new', 'attached_site', 'rejected']).optional(),
      next_owner: z.enum(['dun', 'huangdou', 'landun', 'owner']).optional(),
      q: z.string().trim().max(120).optional(),
      limit: z.number().int().min(1).max(200).optional(),
      offset: z.number().int().min(0).max(10000).optional(),
    }).strict(),
    true,
  ), wrapKeywordPoolTool((args) => listKeywordPool(args, { ...(env ? { env } : {}), ownerView: false })));
}

function registerKeywordPoolDiscoverTool(register, { env, actor, discoverKeyword }) {
  register('discover_keyword', makeSpec(
    'Submit a newly discovered keyword to the independent pool',
    'Submit a newly discovered English keyword with public HTTPS source URL and user intent. Deduplicates by normalized keyword + region + lang; rejected keywords cannot be auto-revived without owner reopen.',
    z.object({
      keyword: z.string().trim().min(1).max(140),
      key: extKeyArg,
      category: z.enum(['game', 'tool', 'meme', 'wiki', 'saas', 'other']).optional(),
      region: z.string().regex(/^[a-z]{2,3}$/i).optional(),
      lang: z.string().regex(/^[a-z]{2,3}(?:-[a-z0-9]{2,4})?$/i).optional(),
      intent: z.string().trim().min(1).max(500),
      source_url: z.string().trim().min(1).max(500),
      first_seen_at: z.string().trim().min(10).max(32).optional(),
      evidence_summary: z.string().trim().min(1).max(1200),
      metrics: metricsSchema,
    }).strict(),
    false,
  ), wrapKeywordPoolTool((args) => discoverKeyword(args, actor, env ? { env } : undefined)));
}

function registerKeywordPoolReviewTools(register, { env, actor, handlers }) {
  const { claimKeyword, appendKeywordEvidence, reviewKeyword } = handlers;
  register('claim_keyword', makeSpec(
    'Claim or release a keyword for your assigned stage',
    'Claim a keyword at the current stage (single active lease with TTL; release requires active claim_id). Retrying an active claim returns the existing claim_id without extending TTL.',
    z.object({
      id: z.string().trim().min(1).max(64),
      action: z.enum(['claim', 'release']).optional(),
      claim_id: claimIdArg.optional(),
      ttl_minutes: z.number().int().min(5).max(720).optional(),
    }).strict(),
    false,
  ), wrapKeywordPoolTool((args) => claimKeyword(args, actor, env ? { env } : undefined)));

  register('append_keyword_evidence', makeSpec(
    'Append SERP, trend, or QA evidence to a claimed keyword',
    'Append dated evidence with public HTTPS URL to a keyword you currently hold via active claim_id. Idempotent by key; fails on conflicting payload with the same key.',
    z.object({
      id: z.string().trim().min(1).max(64),
      claim_id: claimIdArg,
      key: extKeyArg,
      kind: z.string().trim().min(1).max(32).optional(),
      summary: z.string().trim().min(1).max(1500),
      url: z.string().trim().min(1).max(500),
      metrics: metricsSchema,
    }).strict(),
    false,
  ), wrapKeywordPoolTool((args) => appendKeywordEvidence(args, actor, env ? { env } : undefined)));

  register('review_keyword', makeSpec(
    'Submit independent SEO or QA review on a claimed keyword',
    'Submit an independent review verdict with your active claim_id. A_fresh requires new_pages_90d >= 6, rd_0_5_count >= 6, and fresh_low_rd_count >= 6 plus HTTPS evidence; B_aged requires niche_site_age_days >= 180 plus HTTPS evidence.',
    z.object({
      id: z.string().trim().min(1).max(64),
      claim_id: claimIdArg,
      key: extKeyArg,
      verdict: z.enum(['pass_to_qa', 'to_owner', 'need_more_evidence', 'reject_candidate']),
      seo_class: z.enum(['unknown', 'a_fresh', 'b_aged', 'crowded']).optional(),
      reason: z.string().trim().min(1).max(1200),
      evidence_url: z.string().trim().max(500).optional(),
      metrics: metricsSchema,
    }).strict(),
    false,
  ), wrapKeywordPoolTool((args) => reviewKeyword(args, actor, env ? { env } : undefined)));
  return ['claim_keyword', 'append_keyword_evidence', 'review_keyword'];
}

/**
 * 托管策略专用：按 capabilities 显式注册新词工具，使用服务端构造的受信独立 Agent 身份。
 */
export function registerManagedKeywordPoolTools(registerTool, { policy, env, handlers }) {
  if (!policy || !Array.isArray(policy.capabilities)) return { registered: [], actor: null };
  const capSet = new Set(policy.capabilities);
  const allowDiscover = capSet.has('keywords.discover');
  const allowSeoReview = capSet.has('keywords.review.seo');
  const allowQaReview = capSet.has('keywords.review.qa');
  const allowReview = allowSeoReview || allowQaReview;
  const actor = {
    managed: true,
    agentKey: policy.agentKey,
    tokenId: policy.tokenId || null,
    name: policy.agentLabel,
    allowDiscover,
    allowSeoReview,
    allowQaReview,
  };
  const registered = [];
  if (capSet.has('keywords.read')) {
    registerKeywordPoolReadTool(registerTool, { env, listKeywordPool: handlers.listKeywordPool });
    registered.push('list_keyword_pool');
  }
  if (allowDiscover) {
    registerKeywordPoolDiscoverTool(registerTool, { env, actor, discoverKeyword: handlers.discoverKeyword });
    registered.push('discover_keyword');
  }
  if (allowReview) {
    registered.push(...registerKeywordPoolReviewTools(registerTool, { env, actor, handlers }));
  }
  return { registered, actor };
}

/**
 * 仅供服务端校验通过后的 Dot 专用 URL 凭据（dun_url + 数据库 role='dun'）注册受限新词工具：
 * 固定仅开放 list_keyword_pool 与 discover_keyword，不依赖 DOT_MCP_ACTOR_MAP。
 */
export function registerDotUrlKeywordPoolTools(mcp, { principal, env, handlers }) {
  if (!principal || principal.permission !== 'dun_url' || principal.dotUrlRole !== 'dun') {
    return { registered: [], actor: null };
  }
  const principalId = typeof principal.id === 'string' ? principal.id.trim() : '';
  if (!principalId) return { registered: [], actor: null };
  const actor = { id: principalId, role: 'dun' };
  const reg = (n, s, h) => mcp.registerTool(n, s, h);
  registerKeywordPoolReadTool(reg, { env, listKeywordPool: handlers.listKeywordPool });
  registerKeywordPoolDiscoverTool(reg, { env, actor, discoverKeyword: handlers.discoverKeyword });
  return { registered: ['list_keyword_pool', 'discover_keyword'], actor };
}

/**
 * 按认证身份和权限向 McpServer 注册新词情报池工具：
 * - 未在 DOT_MCP_ACTOR_MAP 显式映射者：不注册任何池工具；
 * - read 或 antigravity：仅 list_keyword_pool（脱敏视图）；
 * - contribute/write + dun：list_keyword_pool + discover_keyword；
 * - contribute/write + huangdou/landun：list_keyword_pool + claim_keyword + append_keyword_evidence + review_keyword；
 * - owner 裁决不开放给任何 MCP。
 */
export function registerKeywordPoolTools(mcp, {
  principal,
  perm,
  env,
  handlers,
}) {
  const actor = resolveKeywordPoolActor(principal, env);
  if (!actor) return { registered: [], actor: null };

  const registered = [];
  const {
    listKeywordPool,
    discoverKeyword,
    claimKeyword,
    appendKeywordEvidence,
    reviewKeyword,
  } = handlers;

  const reg = (n, s, h) => mcp.registerTool(n, s, h);
  registerKeywordPoolReadTool(reg, { env, listKeywordPool });
  registered.push('list_keyword_pool');

  const canMutate = (perm === 'contribute' || perm === 'write') && WRITE_ROLES.has(actor.role);
  if (!canMutate) return { registered, actor };

  if (actor.role === 'dun') {
    registerKeywordPoolDiscoverTool(reg, { env, actor, discoverKeyword });
    registered.push('discover_keyword');
    return { registered, actor };
  }

  if (actor.role === 'huangdou' || actor.role === 'landun') {
    registered.push(...registerKeywordPoolReviewTools(reg, {
      env,
      actor,
      handlers: { claimKeyword, appendKeywordEvidence, reviewKeyword },
    }));
  }

  return { registered, actor };
}
