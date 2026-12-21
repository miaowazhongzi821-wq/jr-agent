// 团队协作角色与任务类型共享策略（纯模块，无 I/O，避免循环依赖）。
// 黄豆儿：SEO 运营负责人；蓝墩儿：产品与质量负责人；AGY：主力开发工程师；Dun(Dot)：独立开发工程师与技术审查。
// 生产发布执行仅限 AGY，发布前由 Dun 独立审核精确版本，并经站长明确确认后方可执行。

export const WORK_TYPES = Object.freeze([
  'seo',
  'product',
  'qa',
  'development',
  'code_review',
  'release',
]);

export const WORK_TYPE_CN = Object.freeze({
  seo: 'SEO 运营',
  product: '产品需求',
  qa: '功能 QA',
  development: '开发',
  code_review: '代码审查',
  release: '生产发布',
});

export const NON_DEV_AGENTS = new Set(['huangdou', 'landun']);
export const DEV_AGENTS = new Set(['antigravity', 'dun']);
export const RELEASE_EXECUTOR = 'antigravity';
export const RELEASE_REVIEWER = 'dun';

export const WORK_TYPE_MATRIX = Object.freeze({
  seo: Object.freeze({
    label: 'SEO 运营',
    allowedAssignees: Object.freeze(['huangdou', 'landun', 'dun', 'antigravity']),
    defaultAssignee: 'huangdou',
    defaultReviewer: 'landun',
    requiresIndependentReview: false,
    isTechnical: false,
    isRelease: false,
  }),
  product: Object.freeze({
    label: '产品需求',
    allowedAssignees: Object.freeze(['landun', 'huangdou', 'dun', 'antigravity']),
    defaultAssignee: 'landun',
    defaultReviewer: 'huangdou',
    requiresIndependentReview: false,
    isTechnical: false,
    isRelease: false,
  }),
  qa: Object.freeze({
    label: '功能 QA',
    allowedAssignees: Object.freeze(['landun', 'huangdou', 'dun', 'antigravity']),
    defaultAssignee: 'landun',
    defaultReviewer: 'huangdou',
    requiresIndependentReview: false,
    isTechnical: false,
    isRelease: false,
  }),
  development: Object.freeze({
    label: '开发',
    allowedAssignees: Object.freeze(['antigravity', 'dun']),
    defaultAssignee: 'antigravity',
    defaultReviewer: null, // 动态：另一位开发者
    requiresIndependentReview: true,
    isTechnical: true,
    isRelease: false,
  }),
  code_review: Object.freeze({
    label: '代码审查',
    allowedAssignees: Object.freeze(['antigravity', 'dun']),
    defaultAssignee: 'dun',
    defaultReviewer: null, // 动态：另一位开发者
    requiresIndependentReview: true,
    isTechnical: true,
    isRelease: false,
  }),
  release: Object.freeze({
    label: '生产发布',
    allowedAssignees: Object.freeze(['antigravity']),
    defaultAssignee: 'antigravity',
    defaultReviewer: 'dun',
    requiresIndependentReview: true,
    isTechnical: true,
    isRelease: true,
  }),
});

export function isValidWorkType(v) {
  return typeof v === 'string' && WORK_TYPES.includes(v);
}

export function isTechnicalWorkType(wt) {
  return wt === 'development' || wt === 'code_review' || wt === 'release';
}

export function isReleaseWorkType(wt) {
  return wt === 'release';
}

export function isDevAgent(key) {
  return DEV_AGENTS.has(key);
}

export function isMuseAgent(key) {
  return NON_DEV_AGENTS.has(key);
}

export function otherDevAgent(key) {
  if (key === 'antigravity') return 'dun';
  if (key === 'dun') return 'antigravity';
  return 'antigravity';
}

export function suggestedAssigneeForWorkType(wt) {
  if (!isValidWorkType(wt)) return 'antigravity';
  return WORK_TYPE_MATRIX[wt].defaultAssignee;
}

// 剥离追加的日志与幂等标记，避免历史备注误触发或掩盖真实任务意图
export function extractOriginalTaskContext(context) {
  return String(context || '')
    .split(/\n{2,}(?:补充说明|执行回执|进度备注|\[(?:dot-op|op):)/)[0]
    .replace(/\[(?:dot-op|op):[^\]]*\]/g, '')
    .trim();
}

// 仅剥离明确的“不改代码 / 不发布 / 仅复现 / 仅报告”等非执行声明
const NON_DEV_DISCLAIMER_RE =
  /(?:只读重构设计|不改代码|不修改代码|不写代码|不开发|不重构|不部署|不发布|不上线|未发布|未改站|不直接改站|仅复现|只复现|仅报告\s*bug|只报告\s*bug|报告\s*bug|提交\s*bug|写测试用例|设计测试用例|测试用[例例]|发布后观察|上线后观察|发布后复盘|上线后复盘|发布后数据|上线后数据|仅调研|只调研|仅研究|只研究|只读分析|仅分析|不执行修改)/gi;

const RELEASE_SIGNAL_RE =
  /(?:正式)?(?:生产发布|发布到线上|部署到生产|推送到线上|上线发布|执行发布|发布上线|发版|go\s+live|deploy\s+to\s+prod|publish\s+to\s+prod)/i;

const CODE_REVIEW_SIGNAL_RE =
  /(?:代码审查|技术审查|技术复核|review\s+(?:pr|code|diff|patch)|code\s*review|pr\s*review|独立审查代码)/i;

const DEV_SIGNAL_RE =
  /(?:改代码|修改代码|写代码|编写代码|实现功能|功能开发|前端开发|后端开发|模块开发|开发新功能|开发一个|修复\s*bug|修\s*bug|bug\s*修复|重构|改版架构|数据库迁移|写脚本|修复脚本|改站代码|修改源码|部署脚本|mcp\s*改造|接口开发|api\s*开发|fix\s+(?:the\s+)?bug|implement\s+|refactor\s+)/i;

const QA_SIGNAL_RE =
  /(?:功能验收|用户体验检查|交互检查|移动端适配检查|竞品功能|复现问题|测试用例|页面\s*qa|qa\s*检查|回归测试)/i;

const SEO_SIGNAL_RE =
  /(?:关键词挖掘|流量分析|排名监控|收录分析|内链分析|seo\s*(?:分析|调研|复盘|巡检|运营)|ctr\s*优化|曝光分析)/i;

const PRODUCT_SIGNAL_RE =
  /(?:竞品分析|竞品调研|产品需求|需求分析|用户痛点|需求文档|prd|功能规划|差异化机会)/i;

/**
 * 保守推断任务类型：
 * - 若显式提供合法 work_type，高风险信号仍可向上升级（禁止伪标低风险绕过开发/发布隔离）。
 * - 若未提供 work_type，从标题 + 原始上下文 + done_when 做保守分类；不匹配时返回 null（保持历史普通卡兼容）。
 */
export function inferEffectiveWorkType(task, { textOverride = null } = {}) {
  const explicit = isValidWorkType(task?.work_type) ? task.work_type : null;
  const origCtx = extractOriginalTaskContext(task?.context);
  const raw = textOverride != null
    ? String(textOverride)
    : `${task?.title || ''}\n${origCtx}\n${task?.done_when || ''}`;
  const stripped = raw.replace(NON_DEV_DISCLAIMER_RE, ' ');

  const hasPublishMeta = Boolean(task?.publish_required === true)
    || Boolean(task?.publish_review && typeof task.publish_review === 'object' && task.publish_review.stage);
  if (hasPublishMeta || RELEASE_SIGNAL_RE.test(stripped)) {
    return 'release';
  }
  if (explicit === 'release') return 'release';

  if (CODE_REVIEW_SIGNAL_RE.test(stripped)) {
    return 'code_review';
  }
  if (explicit === 'code_review') return 'code_review';

  if (DEV_SIGNAL_RE.test(stripped)) {
    return 'development';
  }
  if (explicit === 'development') return 'development';

  if (explicit) return explicit;

  if (QA_SIGNAL_RE.test(raw)) return 'qa';
  if (SEO_SIGNAL_RE.test(raw)) return 'seo';
  if (PRODUCT_SIGNAL_RE.test(raw)) return 'product';
  return null;
}

/**
 * 校验责任人与有效任务类型是否兼容。
 * 返回 { ok, workType, suggestedAssignee, blockCode, reason }。
 */
export function validateRoleForWorkType({ workType, assignee, allowOwner = true } = {}) {
  if (!workType || !isValidWorkType(workType)) {
    return { ok: true, workType: null, suggestedAssignee: null, blockCode: null, reason: null };
  }
  if (!assignee) {
    return { ok: true, workType, suggestedAssignee: suggestedAssigneeForWorkType(workType), blockCode: null, reason: null };
  }
  if (assignee === 'owner') {
    if (allowOwner) {
      return { ok: true, workType, suggestedAssignee: null, blockCode: null, reason: null };
    }
    return {
      ok: false,
      workType,
      suggestedAssignee: suggestedAssigneeForWorkType(workType),
      blockCode: 'role_mismatch',
      reason: `${WORK_TYPE_CN[workType]}任务不能直接指派给站长作为执行人，建议改派 ${suggestedAssigneeForWorkType(workType)}`,
    };
  }
  const rule = WORK_TYPE_MATRIX[workType];
  if (rule.allowedAssignees.includes(assignee)) {
    return { ok: true, workType, suggestedAssignee: null, blockCode: null, reason: null };
  }
  const suggested = rule.defaultAssignee;
  if (workType === 'release') {
    return {
      ok: false,
      workType,
      suggestedAssignee: suggested,
      blockCode: 'legacy_muse_release_blocked',
      reason: isMuseAgent(assignee)
        ? `生产发布仅限 AGY（antigravity）执行、Dun（dun）独立审核精确版本并经站长确认；原 Muse（${assignee}）发布单需重新指派，原审批不沿用`
        : `生产发布仅限 AGY（antigravity）执行；当前负责人（${assignee}）无权执行发布，建议改派 ${suggested}`,
    };
  }
  return {
    ok: false,
    workType,
    suggestedAssignee: suggested,
    blockCode: 'role_work_type_mismatch',
    reason: isMuseAgent(assignee)
      ? `黄豆儿和蓝墩儿仅负责非开发工作（SEO/产品/QA），不能承担「${rule.label}」任务；建议改派 ${suggested}`
      : `当前负责人（${assignee}）不能承担「${rule.label}」任务；建议改派 ${suggested}`,
  };
}

/**
 * 校验技术验收人：
 * - development / code_review：必须是另一位开发者（AGY <-> Dun），禁止自审与 Muse 代审。
 * - release：必须为 Dun（dun），禁止自审。
 */
export function validateReviewerForWorkType({ workType, executor, reviewer } = {}) {
  if (!workType || !isTechnicalWorkType(workType)) {
    if (reviewer && executor && reviewer === executor) {
      return { ok: false, reason: '验收人不能与执行人相同（禁止自审）' };
    }
    return { ok: true, reason: null };
  }
  if (!reviewer) {
    return { ok: false, reason: `${WORK_TYPE_CN[workType]}任务必须指定独立技术验收人` };
  }
  if (reviewer === executor) {
    return { ok: false, reason: '禁止自审：验收人必须不同于执行人' };
  }
  if (workType === 'release') {
    if (reviewer !== RELEASE_REVIEWER) {
      return { ok: false, reason: `生产发布前评审必须由 Dun（${RELEASE_REVIEWER}）独立审核` };
    }
    return { ok: true, reason: null };
  }
  if (!isDevAgent(reviewer)) {
    return { ok: false, reason: `${WORK_TYPE_CN[workType]}任务的技术验收仅限另一位开发者（antigravity / dun），Muse 不做代码审核` };
  }
  return { ok: true, reason: null };
}

export function resolveTechnicalReviewer(workType, executor) {
  if (workType === 'release') return RELEASE_REVIEWER;
  if (workType === 'development' || workType === 'code_review') {
    return otherDevAgent(executor);
  }
  return null;
}

export const TEAM_ROLE_SUMMARIES = Object.freeze({
  huangdou: 'SEO 运营负责人（仅非开发）',
  landun: '产品与质量负责人（仅非开发）',
  antigravity: '主力开发工程师',
  dun: '独立开发工程师与技术审查',
});
