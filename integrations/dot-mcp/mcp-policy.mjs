// 纯策略与身份目录模块（零外部依赖、零 src/config 顶层副作用），
// 供后台 UI、src/server.mjs、src/task-dispatch.mjs 与 integrations/dot-mcp 共用。

export const BUILTIN_AGENTS = Object.freeze([
  { key: 'huangdou', label: '黄豆儿', roleSummary: 'SEO 运营', builtin: true },
  { key: 'landun', label: '蓝墩儿', roleSummary: '产品运营', builtin: true },
  { key: 'antigravity', label: 'Antigravity', roleSummary: '技术开发与执行', builtin: true },
  { key: 'dun', label: 'Dun', roleSummary: '综合研究与执行', builtin: true },
]);

export const BUILTIN_AGENT_KEYS = Object.freeze(BUILTIN_AGENTS.map(a => a.key));
export const BUILTIN_AGENT_SET = new Set(BUILTIN_AGENT_KEYS);
export const CUSTOM_AGENT_KEY_RE = /^agent_[0-9a-f]{12,16}$/;
export const TRANSPORTS = Object.freeze(['bearer', 'url']);
export const TRANSPORT_SET = new Set(TRANSPORTS);
export const LEGACY_PERMISSIONS = Object.freeze(['read', 'contribute', 'write', 'dun_url']);
export const LEGACY_PERMISSION_SET = new Set(LEGACY_PERMISSIONS);

const FORBIDDEN_KEYS = new Set([
  '__proto__', 'constructor', 'prototype',
  'owner', 'admin', 'root', 'system', 'all', 'master', 'superuser',
]);
const RESERVED_LABELS_LOWER = new Set([
  ...BUILTIN_AGENTS.map(a => a.label.toLowerCase()),
  ...BUILTIN_AGENTS.map(a => a.key.toLowerCase()),
  '站长', '我', 'owner', 'admin', '管理员', '全部', '全部负责人', '主令牌', '未绑定',
]);

export const CAPABILITY_GROUPS = Object.freeze([
  {
    id: 'daily', label: '跨站日报（仅限单独授权的 Bearer 身份）',
    items: [
      { key: 'daily.write', label: '提交日报事实', risk: 'high', description: '上传已核验的跨站事实批次，不可读取日报或改站' },
      { key: 'daily.read', label: '读取昨日成稿', risk: 'high', description: '只读跨站日报日期与成稿，不含明细或草稿' },
    ],
  },
  {
    id: 'data',
    label: '站群与流量数据',
    items: [
      { key: 'sites.read', label: '查看站群数据', risk: 'normal', description: '站点档案、GFS 引擎状态与发布台账摘要（不含 PVUV 明细）' },
      { key: 'traffic.read', label: '查看流量及趋势', risk: 'normal', description: 'PVUV / GSC / Bing 概览、机会词与日趋势' },
      { key: 'alerts.read', label: '查看站点告警', risk: 'normal', description: '流量异常与档案告警列表' },
    ],
  },
  {
    id: 'keywords',
    label: '新词情报池',
    items: [
      { key: 'keywords.read', label: '查询新词池', risk: 'normal', description: '只读查看脱敏新词列表与状态' },
      { key: 'keywords.discover', label: '提交新词', risk: 'normal', description: '向新词池提交新发现的候选词' },
      { key: 'keywords.review.seo', label: 'SEO 阶段复核', risk: 'normal', description: '领取 SEO 阶段他人新词、补充证据并提交 SEO 复核（禁自审/禁包办 QA）' },
      { key: 'keywords.review.qa', label: '产品 QA 阶段复核', risk: 'normal', description: '领取 QA 阶段他人新词、补充证据并提交产品复核（禁自审/禁包办 SEO）' },
    ],
  },
  {
    id: 'tasks',
    label: '任务中心与执行',
    items: [
      { key: 'tasks.read', label: '查看任务中心', risk: 'normal', description: '查看站群待办队列与站点任务详情' },
      { key: 'tasks.propose', label: '创建任务及建议', risk: 'normal', description: '提交待审批任务（propose_followup）与进度备注' },
      { key: 'tasks.claim', label: '领取分配给自己的任务', risk: 'normal', description: '领取或释放指派给当前 Agent 的任务' },
      { key: 'tasks.report', label: '提交执行结果', risk: 'normal', description: '提交验收证据、标记阻塞、延期复查或收到回复' },
      { key: 'tasks.approve', label: '审批任务', risk: 'high', description: '高风险：审批或打回待审任务（服务端强制禁止自批与来源不明自批）' },
    ],
  },
  {
    id: 'knowledge',
    label: '经验库与运营台账',
    items: [
      { key: 'lessons.read', label: '查看经验库', risk: 'normal', description: '读取已确认 Playbook 与待同伴互审的候选经验' },
      { key: 'lessons.propose', label: '提交经验总结', risk: 'normal', description: '提交外部来源候选经验（交由其他独立 Agent 互审确认，无需站长逐条过目）' },
      { key: 'lessons.review', label: '互审同伴经验', risk: 'normal', description: '独立核验并确认/划掉其他 Agent 提交的候选经验（禁自审，1 位独立同伴通过即生效）' },
      { key: 'growth.submit', label: '提交增长研究', risk: 'normal', description: '提交竞品分析、QA 发现或实验记录' },
      { key: 'ops.release', label: '记录站点上线摘要', risk: 'high', description: '高风险：写入站点上线验证摘要（record_site_release，仅记 inf 台账，不改生产站）' },
      { key: 'ops.record', label: '写入运营台账（需总开关）', risk: 'high', description: '高风险：写入运营结果与发布校验（record_ops_result/release，受后台总开关控制）' },
    ],
  },
]);

export const ALL_CAPABILITIES = Object.freeze(
  CAPABILITY_GROUPS.flatMap(g => g.items.map(it => it.key)),
);
export const CAPABILITY_SET = new Set(ALL_CAPABILITIES);
export const HIGH_RISK_CAPABILITIES = new Set(
  CAPABILITY_GROUPS.flatMap(g => g.items.filter(it => it.risk === 'high').map(it => it.key)),
);

export const CAPABILITY_LABELS = Object.freeze(
  Object.fromEntries(CAPABILITY_GROUPS.flatMap(g => g.items.map(it => [it.key, it.label]))),
);

export const POLICY_PRESETS = Object.freeze([
  {
    id: 'all_business',
    label: '全部业务权限（推荐）',
    capabilities: ALL_CAPABILITIES.filter(c => !c.startsWith('daily.')),
  },
  {
    id: 'readonly',
    label: '基础只读',
    capabilities: ['sites.read', 'traffic.read', 'alerts.read', 'keywords.read', 'tasks.read', 'lessons.read'],
  },
  {
    id: 'dun_research',
    label: 'Dun 综合研究与执行',
    capabilities: [
      'sites.read', 'traffic.read', 'alerts.read',
      'keywords.read', 'keywords.discover', 'keywords.review.seo', 'keywords.review.qa',
      'tasks.read', 'tasks.propose', 'tasks.claim', 'tasks.report',
      'lessons.read', 'lessons.propose', 'lessons.review', 'growth.submit',
    ],
  },
  {
    id: 'seo_review',
    label: 'SEO 复核（黄豆儿）',
    capabilities: [
      'sites.read', 'traffic.read', 'alerts.read',
      'keywords.read', 'keywords.review.seo',
      'tasks.read', 'tasks.propose', 'tasks.claim', 'tasks.report',
      'lessons.read', 'lessons.propose', 'lessons.review', 'growth.submit',
    ],
  },
  {
    id: 'product_qa',
    label: '产品复核（蓝墩儿）',
    capabilities: [
      'sites.read', 'traffic.read', 'alerts.read',
      'keywords.read', 'keywords.review.qa',
      'tasks.read', 'tasks.propose', 'tasks.claim', 'tasks.report',
      'lessons.read', 'lessons.propose', 'lessons.review', 'growth.submit',
    ],
  },
  {
    id: 'tech_exec',
    label: '技术执行（Antigravity）',
    capabilities: [
      'sites.read', 'traffic.read', 'alerts.read',
      'keywords.read',
      'tasks.read', 'tasks.propose', 'tasks.claim', 'tasks.report',
      'lessons.read', 'lessons.propose', 'lessons.review', 'growth.submit',
    ],
  },
  {
    id: 'disabled',
    label: '停用全部工具（0 权限）',
    capabilities: [],
  },
]);

export const DISPATCH_ACTION_CAPABILITY = Object.freeze({
  claim: 'tasks.claim',
  release: 'tasks.claim',
  handoff: 'tasks.claim',
  complete: 'tasks.report',
  review: 'tasks.report',
  submit_for_review: 'tasks.report',
  record_publish: 'tasks.report',
  block: 'tasks.report',
  defer: 'tasks.report',
  schedule: 'tasks.report',
  signal_reply: 'tasks.report',
  accept: 'tasks.approve',
  return: 'tasks.approve',
  approve_publish: 'tasks.approve',
  return_publish: 'tasks.approve',
  escalate: 'tasks.approve',
});

/** 静态工具名到能力集合（anyOf）；dispatch_followup 还会按 action 二次检查。 */
export const TOOL_CAPABILITY_RULES = Object.freeze({
  record_daily_facts: ['daily.write'],
  read_daily_digest: ['daily.read'],
  list_gfs_portfolio: ['sites.read'],
  read_gfs_portfolio_site: ['sites.read', 'traffic.read'],
  read_site_snapshot: ['traffic.read'],
  list_opportunities: ['traffic.read'],
  read_site_series: ['traffic.read'],
  list_alerts: ['alerts.read'],
  list_ops_work: ['tasks.read', 'sites.read', 'alerts.read'],
  list_playbook: ['lessons.read'],
  list_lesson_candidates: ['lessons.read'],
  list_keyword_pool: ['keywords.read'],
  discover_keyword: ['keywords.discover'],
  claim_keyword: ['keywords.review.seo', 'keywords.review.qa'],
  append_keyword_evidence: ['keywords.review.seo', 'keywords.review.qa'],
  review_keyword: ['keywords.review.seo', 'keywords.review.qa'],
  propose_lesson: ['lessons.propose'],
  review_lesson: ['lessons.review', 'lessons.propose'],
  submit_growth: ['growth.submit'],
  list_backlink_registry: ['sites.read'],
  change_backlink_registry: ['ops.record'],
  record_ops_result: ['ops.record'],
  record_ops_release: ['ops.record'],
  list_site_work: ['tasks.read'],
  propose_followup: ['tasks.propose'],
  note_followup: ['tasks.propose'],
  dispatch_followup: ['tasks.claim', 'tasks.report', 'tasks.approve'],
  record_site_release: ['ops.release'],
  approve_followup: ['tasks.approve'],
  reject_followup: ['tasks.approve'],
});

export const AUDITABLE_DISPATCH_ACTIONS = Object.freeze(Object.keys(DISPATCH_ACTION_CAPABILITY));
export const AUDIT_ACTION_SET = new Set([...AUDITABLE_DISPATCH_ACTIONS, 'call']);
export const KNOWN_TOOL_NAMES = new Set(Object.keys(TOOL_CAPABILITY_RULES));

export function isValidAgentKey(key) {
  if (typeof key !== 'string' || FORBIDDEN_KEYS.has(key.toLowerCase())) return false;
  return BUILTIN_AGENT_SET.has(key) || CUSTOM_AGENT_KEY_RE.test(key);
}

// Cross-site access is opt-in even for the legacy master and the all-business preset.
export function canUseDailyTools(principal) {
  const policy = principal?.policy;
  return Boolean(principal?.id && principal.permission === 'custom' && policy?.transport === 'bearer' &&
    isValidAgentKey(policy.agentKey) && policy.capabilities?.some(c => c === 'daily.read' || c === 'daily.write'));
}

export function normalizeAgentLabel(raw) {
  if (typeof raw !== 'string') return '';
  return raw.trim().replace(/\s+/g, ' ');
}

export function validateCustomAgentLabel(raw, existingAgents = []) {
  const label = normalizeAgentLabel(raw);
  if (!label || label.length > 24 || /[\x00-\x1f\x7f<>]/.test(label)) {
    throw new Error('Agent 名称需为 1-24 个合法字符');
  }
  const lower = label.toLowerCase();
  if (FORBIDDEN_KEYS.has(lower) || RESERVED_LABELS_LOWER.has(lower)) {
    throw new Error('不能使用内置 Agent 名称或保留名称');
  }
  if (/https?:\/\/|\binf_(?:dot\.)?|\bsk-[a-z0-9]|\bghp_[a-z0-9]|\bBearer\s+/i.test(label)) {
    throw new Error('Agent 名称不能包含链接或凭据格式');
  }
  for (const a of existingAgents) {
    if (String(a?.label || '').trim().toLowerCase() === lower) {
      throw new Error('该 Agent 名称已存在');
    }
  }
  return label;
}

export function validateCapabilities(rawCaps) {
  if (!Array.isArray(rawCaps)) {
    throw new Error('capabilities 必须是数组');
  }
  const seen = new Set();
  const out = [];
  for (const item of rawCaps) {
    if (typeof item !== 'string' || !CAPABILITY_SET.has(item)) {
      throw new Error('包含未知或非法的权限能力');
    }
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

export function validateTransport(raw) {
  if (typeof raw !== 'string' || !TRANSPORT_SET.has(raw)) {
    throw new Error('连接方式必须是 bearer 或 url');
  }
  return raw;
}

/**
 * 将未托管旧令牌权限与环境变量角色映射准确投影为当前有效能力，
 * 供后台「编辑旧令牌权限」时展示真实起手权限，不无意提权。
 */
export function projectLegacyPermission(permission, mappedRole = null, { allowOpsWrite = false } = {}) {
  const role = BUILTIN_AGENT_SET.has(mappedRole) ? mappedRole : null;
  if (permission === 'dun_url') {
    return ['keywords.read', 'keywords.discover'];
  }
  const base = ['sites.read', 'traffic.read', 'alerts.read', 'tasks.read', 'lessons.read'];
  if (role) base.push('keywords.read');
  if (permission === 'read') return base;

  const contrib = [...base, 'lessons.propose', 'lessons.review', 'growth.submit', 'tasks.propose'];
  if (role === 'dun') contrib.push('keywords.discover');
  if (role === 'huangdou') contrib.push('keywords.review.seo', 'tasks.claim', 'tasks.report');
  if (role === 'landun') contrib.push('keywords.review.qa', 'tasks.claim', 'tasks.report');
  if (permission === 'contribute') return [...new Set(contrib)];

  if (permission === 'write') {
    const wr = [...contrib, 'tasks.approve', 'ops.release'];
    if (role === 'antigravity') wr.push('tasks.claim', 'tasks.report');
    if (allowOpsWrite) wr.push('ops.record');
    return [...new Set(wr)];
  }
  return base;
}

/** 构造用于前端和 API 的权限目录（只读快照）。 */
export function getPolicyCatalog() {
  return {
    builtinAgents: BUILTIN_AGENTS,
    transports: [
      { id: 'bearer', label: 'Bearer 请求头', description: '适合 Antigravity、黄豆儿、蓝墩儿等支持 Authorization 头的客户端' },
      { id: 'url', label: 'URL 链接（Dot）', description: '适合 Dot 等不方便配置请求头的客户端（限时最长 30 天，注意 URL 泄露风险）' },
    ],
    groups: CAPABILITY_GROUPS,
    presets: POLICY_PRESETS,
    highRiskCapabilities: [...HIGH_RISK_CAPABILITIES],
  };
}

/** 生成简洁的中文能力摘要，用于令牌列表展示。 */
export function summarizeCapabilities(caps) {
  const list = Array.isArray(caps) ? caps.filter(c => CAPABILITY_SET.has(c)) : [];
  if (list.length === 0) return '已停用（0 项工具权限）';
  if (list.length === ALL_CAPABILITIES.length) return `全部 ${list.length} 项权限`;
  const matchedPreset = POLICY_PRESETS.find(p =>
    p.capabilities.length === list.length && p.capabilities.every(c => list.includes(c)),
  );
  if (matchedPreset) return `${matchedPreset.label}（${list.length} 项）`;
  const preview = list.slice(0, 3).map(c => CAPABILITY_LABELS[c] || c).join('、');
  return list.length > 3 ? `${preview} 等 ${list.length} 项` : preview;
}
