// 统一任务派单规则：页面、CLI、MCP 共用同一份判定，不靠各自正则猜或让模型自行口头判断“可执行”。
// 全部展示与无时区日期默认按 Asia/Shanghai（UTC+8）解释；读操作只做纯计算，绝不写卡或滚动未来日期。
import crypto from 'node:crypto';
import { localDate } from './config.mjs';
import { isValidAgentKey } from '../integrations/dot-mcp/mcp-policy.mjs';
import {
  WORK_TYPES,
  WORK_TYPE_CN,
  DEV_AGENTS,
  NON_DEV_AGENTS,
  RELEASE_EXECUTOR,
  RELEASE_REVIEWER,
  inferEffectiveWorkType,
  validateRoleForWorkType,
  validateReviewerForWorkType,
  resolveTechnicalReviewer,
  suggestedAssigneeForWorkType,
  isTechnicalWorkType,
  isReleaseWorkType,
  otherDevAgent,
} from './team-policy.mjs';

export {
  WORK_TYPES,
  WORK_TYPE_CN,
  DEV_AGENTS,
  NON_DEV_AGENTS,
  RELEASE_EXECUTOR,
  RELEASE_REVIEWER,
  inferEffectiveWorkType,
  validateRoleForWorkType,
  validateReviewerForWorkType,
  resolveTechnicalReviewer,
  suggestedAssigneeForWorkType,
  isTechnicalWorkType,
  isReleaseWorkType,
  otherDevAgent,
};

export const ASSIGNEES = ['huangdou', 'landun', 'antigravity', 'dun', 'owner'];
export const ASSIGNEE_CN = {
  huangdou: '黄豆儿',
  landun: '蓝墩儿',
  antigravity: 'Antigravity',
  dun: 'Dun',
  owner: '站长',
};
export const AGENT_ASSIGNEES = new Set(['huangdou', 'landun', 'antigravity', 'dun']);
export const REVIEW_POLICIES = ['direct', 'release'];
export const DEFAULT_REVIEWER = {
  huangdou: 'landun',
  landun: 'huangdou',
  dun: 'antigravity',
  antigravity: 'dun',
};
export const PEER_APPROVER_ORDER = ['huangdou', 'landun', 'dun'];
export const ESCALATION_ACTOR = 'antigravity';
export const STATE_LABELS = {
  ready: '可执行',
  claimed: '执行中',
  waiting_data: '等数据',
  waiting_reply: '等回复',
  observing: '观察',
  proposed: '待审批',
  publish_review: '待Dot评审',
  maybe_done: '待验收',
  blocked: '阻塞',
  manual: '阻塞',
  done: '已完成',
  dropped: '已取消',
};
export const MUSE_PUBLISHERS = new Set(['huangdou', 'landun']);
export const DOT_PUBLISH_REVIEWER = RELEASE_REVIEWER;
export const DELEGATED_OWNER_AGENT = 'dun';
export const PUBLISH_REVIEW_STAGES = ['pending', 'approved', 'returned', 'published'];
export const isValidAssignee = (v) => ASSIGNEES.includes(v) || isValidAgentKey(v);
export const isAgentAssignee = (v) => AGENT_ASSIGNEES.has(v) || isValidAgentKey(v);
export const assigneeDisplayName = (v, customLabels = null) => {
  if (ASSIGNEE_CN[v]) return ASSIGNEE_CN[v];
  if (customLabels && typeof customLabels === 'object' && typeof customLabels[v] === 'string' && customLabels[v].trim()) {
    return customLabels[v].trim();
  }
  return isValidAgentKey(v) ? v : ASSIGNEE_CN.owner;
};
export const defaultReviewerFor = (executor) => DEFAULT_REVIEWER[executor] || 'landun';
export const computeReviewId = (maybeDone) => {
  if (!maybeDone || typeof maybeDone !== 'object') return null;
  const seed = `${maybeDone.at || ''}|${maybeDone.by || ''}|${maybeDone.evidence || ''}`;
  return `rev_${crypto.createHash('sha256').update(seed).digest('hex').slice(0, 12)}`;
};
export const WAIT_KINDS = ['none', 'data', 'reply', 'observe', 'manual'];
export const WAIT_KIND_CN = {
  none: '无等待',
  data: '等数据',
  reply: '等回复',
  observe: '观察',
  manual: '阻塞',
};
export const DISPATCH_TAG_EXECUTE = 'agent_execute';
export const DISPATCH_TAG_EXECUTE_CN = '见单即办';
export const DISPATCH_TIME_ZONE = 'Asia/Shanghai';

// 北京时间默认班次时刻：仅当旧卡只有日期（wait_until / YYYY-MM-DD）无精确时刻时用于展示与到期判定
const DEFAULT_SHIFT_TIME = {
  huangdou: '02:35:00+08:00',
  landun: '09:50:00+08:00',
  antigravity: '10:00:00+08:00',
  dun: '09:30:00+08:00',
  owner: '09:00:00+08:00',
};

// 先剔除否定式约束与非执行态限定（如“不付款”“不买付费档”“无需登录”“发布另行批准”“仅研究”），再检测是否确需站长介入
const NEGATED_CONSTRAINT_RE = /(?:不|无需|不用|不必|禁止|严禁|勿|免|非)(?:要|得|需|再|准|可|允许|购买|买)?\s*(?:买|购买)?\s*(?:付费档?|付款|买链|充值|收费|互链|登录|扫码|授权|改站|发布|上线|删站|迁移生产)/gi;
const ZERO_NO_ACTION_SLASH_RE = /(?:零|无)(?:线上改动|改站|改动|代码改动|发布|上线|部署|真实付款|付款|付费|登录|发信)(?:\s*\/\s*(?:线上改动|改站|改动|代码改动|发布|上线|部署|真实付款|付款|付费|登录|发信))+(?=$|[\s。；;，,、）)])/gi;
const ZERO_NO_ACTION_SINGLE_RE = /(?:零|无)(?:线上改动|改站|代码改动|真实付款|发布|上线|部署|付款)(?=$|[\s。；;，,、）)])/gi;
const ANALYTICAL_PAID_OBJECT_RE = /付费(?:墙|需求|转化|漏斗|事件|卡点|占比|路径|率|意愿|意愿度|到注册|曝光)/gi;
const PAID_ACTION_CONTEXT_RE = /(?:购买|买|开通|充值|续费|支付|付款|完成|办理|付费\$|\$\s*\d|¥\s*\d)[^。；\n]{0,10}付费(?:墙|需求|转化|漏斗|事件|卡点)/i;
const DEFERRED_RELEASE_RE = /(?:发布|上线|改站|改代码|改配置|部署|推送|发邮件|邮件|提交|付费)\s*(?:需|要|请|应|则|一律|均)?\s*(?:另行|单独|再|重新)\s*(?:批准|审批|申请|确认|提案)/gi;
const READONLY_CRAWLER_TOKEN_RE = /(?:robots(?:\.txt)?|爬虫|crawler|user[- ]?agent|ua|四类|各类)[^。；，,;、\n]{0,16}\btoken\b|\btoken\b[^。；，,;、\n]{0,12}(?:allow|disallow|未命名|爬虫|crawler|robots)/gi;
const HARD_OWNER_OP_RE = /本人(验证|登录|操作|确认|拍板)|扫码登录|人机验证|CAPTCHA|2FA|二次验证|Google\s*登录|账号密码|(?<!不|非|免)付款|(?<!不|非|免)付费(?!\s*(?:档则|档就|档就跳|要求就跳))|买链|充[值费]|授权(?!范围)|OAuth|密钥|API\s*Key|Access\s*Token|Auth\s*Token|Session\s*Token|Bearer\s*Token|Cookie|删站|迁移生产|不可逆/i;
const CONDITIONAL_PAID_SKIP_RE = /(?:如|如果|若)(?:果)?(?:要求|需要|强制|仅限)[^。；\n]{0,10}(?:付费|付款|发邮件)[^。；\n]{0,10}(?:就|则)?\s*(?:跳过|放弃|不提交|不做|不发)/gi;
const MAJOR_DECISION_NEGATED_RE = /(?:不|无需|不用|不必|禁止|严禁|勿|仅|只)(?:做|执行|实施|推进|是)?\s*(?:研究|评估|调研|规划|方案|草稿)?\s*(?:上线新站|发布新站|新站上线|大重构|整体重构|重建架构|架构重构)/gi;
const OWNER_MAJOR_DECISION_RE = /(?:(?:上线|发布|启动|开建|买域名并上线|部署上线)\s*(?:一个|1\s*个|全新|新)?\s*(?:新站|独立站|站)|新站(?:上线|发布)|launch(?:ing)?\s+(?:a\s+)?new\s+site|new\s+site\s+launch|(?:实质性?|较大?|重大?|整体|全站|全面|大)\s*(?:重构|重写|改版架构|架构改造)|重建架构|架构重构|major\s+refactor|full\s+rewrite|re-?architect)/i;
const RELEASE_POLICY_RE = /(?:正式)?(?:发布|上线|改站|改代码|改配置|部署|推送|提示位置\s*QA|线上验收|v\d+.*(?:验收|QA|发布))/i;
const ONLY_RESEARCH_CLAUSE_RE = /(?:仅限|只做|仅做|只评估|不直接改站|不改站|仅整理|只读|不发布|不上线|未发布|未改站)/i;
const SIMPLE_SIGNAL_RE = /内链|标题|文案|日期|ads\.txt|补段|补一节|FAQ|检查|复测|观察|pitch|跟进|核查线上|验证线上|sitemap.*提交|IndexNow|目录|外链|QA|验收|经验|门槛|转录|爬虫|robots|收录|收编|候补/i;
const COMPLEX_TECH_RE = /代码|开发|重构|Bug|修复脚本|架构|数据库|迁移|部署|服务器|Docker|容器|MCP|API|索引(异常|消失|归零)|归零|降权|处罚|暴跌/i;
const DUN_RE = /新词演练|新需求|病毒趋势|独立候选研究|竞品发现/i;
const LANDUN_RE = /外链|pitch|目录|反链|Product\s*Hunt|QA|验收|货币切换|体验测试|评论|Reddit|回复|邀约|回信|投稿|IndieShelf|AIToolIndex|GlobalToolsBox/i;
const HUANGDOU_RE = /GSC|Bing|PVUV|SEO|曝光|点击|CTR|排名|收录|索引|词|长尾|观察|复测|视频|YouTube|Pinterest|竞品|内容缺口|机会|爬虫|robots|WAF/i;
const DATA_RE = /数据|GSC|Bing|曝光|点击|索引|收录|流量|样本|归档|采集|排名|CTR/i;
const REPLY_RE = /对方|回复|回信|pitch|审核中|等审核|第三方|外联|投稿|申请.*(批|过)|AdSense.*(审核|过审)/i;
const OBSERVE_RE = /保护期|观察期|只观察|等数据复测|复测|刚改过|改完.*看数据|14\s*天.*不动|不动.*14\s*天/i;

const cleanText = (v, max = 300) => {
  const s = String(v ?? '').replace(/\s+/g, ' ').trim();
  return s ? s.slice(0, max) : null;
};

/** 校验并标准化 ISO 带时区时刻或 YYYY-MM-DD（按北京时间默认班次）。非法日期返回 null。 */
export function normalizeCheckAt(raw, { assignee = 'huangdou' } = {}) {
  if (raw == null || String(raw).trim() === '') return null;
  const s = String(raw).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    const d = new Date(`${s}T00:00:00.000Z`);
    if (Number.isNaN(+d) || d.toISOString().slice(0, 10) !== s) return null;
    const t = DEFAULT_SHIFT_TIME[assignee] || DEFAULT_SHIFT_TIME.huangdou;
    return `${s}T${t}`;
  }
  // 接受无秒的 YYYY-MM-DDTHH:mm（按北京时间）或完整 ISO 含 Z / +HH:mm
  let iso = s;
  if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}$/.test(s)) iso = `${s.replace(' ', 'T')}:00+08:00`;
  else if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}$/.test(s)) iso = `${s.replace(' ', 'T')}+08:00`;
  else if (!/(Z|[+-]\d{2}:\d{2})$/i.test(s)) return null;
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return null;
  // 校对日历日期是否真实存在（如拒绝 2026-02-30）
  const datePart = iso.slice(0, 10);
  const check = new Date(`${datePart}T00:00:00.000Z`);
  if (Number.isNaN(+check) || check.toISOString().slice(0, 10) !== datePart) return null;
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** 将时刻格式化为北京时间 YYYY-MM-DD HH:mm */
export function formatBjTime(raw) {
  if (!raw) return null;
  const ms = Date.parse(raw);
  if (Number.isNaN(ms)) return null;
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: DISPATCH_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(new Date(ms));
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  const hh = map.hour === '24' ? '00' : map.hour;
  return `${map.year}-${map.month}-${map.day} ${hh}:${map.minute}`;
}

const NEGATED_LIST_RE = /(?:禁止|严禁|不得|勿|不准|不可)\s*(?:进行|执行|做|买|购买)?\s*(?:重投|重复提交|提交|登录|扫码|发信|发邮件|付款|付费|买链|充值|收费|互链|授权|改站|发布|上线|删站)(?:\s*[、，,/]\s*(?:重投|重复提交|提交|登录|扫码|发信|发邮件|付款|付费|买链|充值|收费|互链|授权|改站|发布|上线|删站))+/gi;

function stripNonActionClauses(raw, { stripAnalyticalPaid = false } = {}) {
  let s = String(raw || '')
    .replace(DEFERRED_RELEASE_RE, ' ')
    .replace(CONDITIONAL_PAID_SKIP_RE, ' ')
    .replace(READONLY_CRAWLER_TOKEN_RE, ' ')
    .replace(ZERO_NO_ACTION_SLASH_RE, ' ')
    .replace(ZERO_NO_ACTION_SINGLE_RE, ' ')
    .replace(NEGATED_LIST_RE, ' ')
    .replace(NEGATED_CONSTRAINT_RE, ' ');
  if (stripAnalyticalPaid && !PAID_ACTION_CONTEXT_RE.test(s)) {
    s = s.replace(ANALYTICAL_PAID_OBJECT_RE, ' ');
  }
  return s;
}

/** 只提取原始提案正文（截断真实 [dot-op:...] marker、旧 HTML marker 及后续补充备注，防止后加 note 改变授权级别） */
export function extractOriginalContext(rawContext) {
  let s = String(rawContext || '');
  const dotOpIdx = s.search(/\[dot-op:[0-9a-f]{16,}:[0-9a-f]{16,}\]/i);
  if (dotOpIdx >= 0) s = s.slice(0, dotOpIdx);
  const markerIdx = s.search(/<!--\s*jr-agent-mcp:|<!--\s*dot-mcp:/i);
  if (markerIdx >= 0) s = s.slice(0, markerIdx);
  const noteIdx = s.search(/\n\s*[^\n]{1,40}\s*补充：/);
  if (noteIdx >= 0) s = s.slice(0, noteIdx);
  return s.trim();
}

const ACTUAL_PUBLISH_ACTION_RE = /(?:正式)?(?:发布|上线|部署|推送到线上|线上发布|publish(?:ing)?\s+(?:live|changes?|the\s+site|to\s+prod)|deploy(?:ing)?\s+(?:to\s+prod|live|changes?)|go\s+live)/i;
const NOT_PUBLISH_CONTEXT_RE = /(?:发布后|上线后|已上线|已发布|未发布|未改站|不改站|不直接改站|不发布|不上线|发布另行批准|(?:编辑|平台|人工|目录)?\s*审核后\s*上线|仅限|只做|仅做|只读|草案|草稿|候选|release\s*词|观察期|复测|诊断|调研)/i;

/** 判定是否为需要走「AGY 提交 → Dun 评审 → 站长确认 → AGY 发布」的真实发布任务 */
export function isActualPublishTask(t, { ownerAssignee = null } = {}) {
  if (t?.publish_review && PUBLISH_REVIEW_STAGES.includes(t.publish_review.stage)) {
    return true;
  }
  if (t?.publish_required === true) {
    return true;
  }
  if (inferEffectiveWorkType(t) === 'release') {
    return true;
  }
  const actor = ownerAssignee || (isValidAssignee(t?.assignee) ? t.assignee : null);
  if (actor && NON_DEV_AGENTS.has(actor)) return false;
  const raw = `${t?.title || ''} ${t?.done_when || ''} ${extractOriginalContext(t?.context)}`;
  const clauses = raw.split(/[。；;\n]+/).map((c) => c.trim()).filter(Boolean);
  const hasAffirmativePublish = clauses.some((clause) => {
    const subParts = clause.split(/(?:然后|并且|随后|后再|之后再|，并|,并)/);
    return subParts.some((part) => {
      const p = part.trim();
      if (!p) return false;
      if (NOT_PUBLISH_CONTEXT_RE.test(p) && !/(?:修改|更新|调整|改动|变更)[^。；\n]{0,12}(?:发布|上线|部署)/.test(p)) {
        return false;
      }
      const stripped = stripNonActionClauses(p);
      return ACTUAL_PUBLISH_ACTION_RE.test(stripped);
    });
  });
  return hasAffirmativePublish;
}

const STOP_ON_PAID_RE = /(?:若|如|遇到|或|且)?\s*涉及\s*付费(?:\s*\/\s*私有路径)?\s*时\s*停止/gi;
const NO_PAID_FAST_TRACK_RE = /付费加速档\s*(?:严禁|禁止|不得|不)\s*购买/gi;
const THIRD_PARTY_PAID_OPTION_FORBIDDEN_RE = /(?:站内|页面|平台|目录|网站|表单|该站|本站)?\s*(?:有|提供|包含|设|存在|带有)?\s*付费\s*(?:Featured|Spotlight|Sponsor(?:ed)?|Premium|Pro|置顶|推广|加速|跳队|加急|插队)(?:\s*\/\s*(?:Featured|Spotlight|Sponsor(?:ed)?|Premium|Pro|置顶|推广|加速|跳队|加急|插队))*\s*(?:位|档|选项|通道|服务)?\s*[，,、；;\s]*(?:(?:严禁|禁止|不得|切勿|不要|不|勿)\s*(?:购买|买|选|使用|走|付费|跳队|加急|插队)(?:\s*[，,、；;\s]*只走免费(?:队列|通道|收录|表单|提交)?)?|只走免费(?:队列|通道|收录|表单|提交))/gi;
const FREE_NO_ACCOUNT_RE = /(?:浏览|查看|访问|阅读|免注册|提交|填表|使用)?\s*(?:无需|不用|不必|不需|免)\s*(?:任何)?\s*(?:Google\s*登录|账号密码|账号|账户|登录|扫码)/gi;
const CONDITIONAL_STOP_SKIP_RE = /(?:如|如果|若|遇|遇到)(?:果)?(?:要求|需要|强制|仅限|涉及)?[^。；;\n]{0,14}(?:付费|付款|登录|Google\s*登录|发邮件|验证)[^。；;\n]{0,12}(?:就|则|时)?\s*(?:跳过|放弃|不提交|不做|不发|停止)/gi;
const COMPETITOR_PRICING_CTX_RE = /(?:替代|对比|alternative|竞品)/i;
const COMPETITOR_PLAN_CTX_RE = /(?:订阅|免费|demo|tickets|plan|pricing|积分)/i;
const COMPETITOR_NO_LIFETIME_RE = /无终身授权(?=[，,。；;、\s]|$)/gi;
const COMPETITOR_ONETIME_LICENSE_RE = /[A-Za-z][A-Za-z0-9._-]{0,28}\s*一次性授权(?=[，,。；;、]|$)/gi;
const ACTION_AUTH_RE = /(?:请|需|需要|要|必须|先|去|前往|完成|办理|购买|开通|获取|点击|进行|授权支付|支付授权)[^。；\n]{0,8}(?:一次性授权|终身授权)/i;

/** 仅对 check/research 普通调研的原始正文做窄范围无害语境归一，不动标题/完成标准/阻塞原因等字段 */
function stripBenignResearchOwnerPhrases(origContext, t) {
  let s = String(origContext || '');
  if (!s) return s;
  const isResearchKind = t?.kind === 'check' || t?.kind === 'research';
  if (!isResearchKind) return s;
  s = s.replace(STOP_ON_PAID_RE, ' ');
  s = s.replace(NO_PAID_FAST_TRACK_RE, ' ');
  s = s.replace(THIRD_PARTY_PAID_OPTION_FORBIDDEN_RE, ' ');
  s = s.replace(FREE_NO_ACCOUNT_RE, ' ');
  s = s.replace(CONDITIONAL_STOP_SKIP_RE, ' ');
  const fullMeta = `${t?.title || ''} ${t?.done_when || ''} ${s}`;
  if (COMPETITOR_PRICING_CTX_RE.test(fullMeta) && COMPETITOR_PLAN_CTX_RE.test(fullMeta)) {
    s = s.replace(COMPETITOR_NO_LIFETIME_RE, ' ');
    s = s.replace(COMPETITOR_ONETIME_LICENSE_RE, (match, offset, str) => {
      const prefix = str.slice(Math.max(0, offset - 12), offset);
      if (ACTION_AUTH_RE.test(`${prefix}${match}`)) return match;
      return ' ';
    });
  }
  return s;
}

function taskFullText(t, { normalizeResearchContext = true } = {}) {
  const origRaw = extractOriginalContext(t?.context);
  const orig = normalizeResearchContext ? stripBenignResearchOwnerPhrases(origRaw, t) : origRaw;
  return `${t?.title || ''} ${t?.blocked_reason || ''} ${t?.wait_for || ''} ${t?.wait_event || ''} ${t?.done_when || ''} ${orig}`;
}

function textMatchesOwnerOp(t, opts = {}) {
  const origRaw = extractOriginalContext(t?.context);
  const orig = opts.normalizeResearchContext !== false
    ? stripBenignResearchOwnerPhrases(origRaw, t)
    : origRaw;
  const analyticalPart = stripNonActionClauses(
    `${t?.title || ''} ${t?.done_when || ''} ${orig}`,
    { stripAnalyticalPaid: true },
  );
  const statusPart = stripNonActionClauses(
    `${t?.blocked_reason || ''} ${t?.wait_for || ''} ${t?.wait_event || ''}`,
    { stripAnalyticalPaid: false },
  );
  return HARD_OWNER_OP_RE.test(`${analyticalPart} ${statusPart}`);
}

/** 是否仅因历史调研正文中的无害短语而被旧版误判为 owner_operation */
function isLegacyResearchFalsePositiveOwnerOp(t) {
  if (t?.owner_required === true || t?.blocked_by === 'owner') return false;
  if (t?.status !== 'open' && t?.status !== 'proposed') return false;
  if (t?.kind !== 'check' && t?.kind !== 'research') return false;
  if (t?.publish_required === true) return false;
  return textMatchesOwnerOp(t, { normalizeResearchContext: false })
    && !textMatchesOwnerOp(t, { normalizeResearchContext: true });
}

/** 仅用于站长管理页判断是否允许显式纠错「历史误判的待审批提案转同伴复核」；绝不在运行时自动绕过 owner_required */
export function canConvertLegacyOwnerProposalToPeer(t) {
  if (!t || t.status !== 'proposed') return false;
  if (t.owner_required !== true || t.owner_required_source === 'explicit') return false;
  if (t.blocked_by === 'owner' || t.owner_major_decision === true || t.publish_required === true) return false;
  if (t.kind !== 'check' && t.kind !== 'research') return false;
  if (t.assignee === 'owner') return false;
  if (t.escalation?.active || t.maybe_done || t.publish_review) return false;
  const proposerKey = t.proposed_by && isValidAssignee(t.proposed_by) && t.proposed_by !== 'owner' ? t.proposed_by : null;
  if (!proposerKey) return false;
  const sim = { ...t, owner_required: false, owner_required_source: null };
  if (isOwnerMajorDecisionTask(sim)) return false;
  if (isActualPublishTask(sim, { ownerAssignee: isValidAssignee(t.assignee) ? t.assignee : null })) return false;
  return textMatchesOwnerOp(sim, { normalizeResearchContext: false })
    && !textMatchesOwnerOp(sim, { normalizeResearchContext: true });
}

export function isOwnerOperationTask(t) {
  if (t?.owner_required === true) return true;
  if (t?.blocked_by === 'owner') return true;
  return textMatchesOwnerOp(t, { normalizeResearchContext: true });
}

export function isOwnerMajorDecisionTask(t) {
  if (t?.owner_major_decision === true) return true;
  const orig = extractOriginalContext(t?.context);
  const raw = `${t?.title || ''} ${t?.done_when || ''} ${orig}`.replace(MAJOR_DECISION_NEGATED_RE, ' ');
  const cleaned = stripNonActionClauses(raw);
  if (OWNER_MAJOR_DECISION_RE.test(cleaned)) return true;
  return false;
}

export function isHardOwnerTask(t) {
  // 已由站长明确批准的重大业务决定允许进入执行队列（但仍保留真实操作锁）
  if (isOwnerOperationTask(t)) return true;
  const majorApproved = t?.review_decision === 'approve' && t?.reviewed_by === '我' && t?.status !== 'proposed';
  if (majorApproved) return false;
  if (t?.kind === 'decide' && (t?.owner_required === true || isOwnerMajorDecisionTask(t))) return true;
  return isOwnerMajorDecisionTask(t);
}

/** 业务审批层级：owner（仅重大重构/新站上线或显式人工锁） / escalated（交 Antigravity） / peer（三人互批） */
export function selectPeerApprovers({ proposer = null, executor = null, exclude = [] } = {}) {
  const banned = new Set([proposer, executor, ...exclude].filter(Boolean));
  return PEER_APPROVER_ORDER.filter((k) => !banned.has(k));
}

export function resolveApprovalPlan(t, { proposer = null, ownerAssignee = null } = {}) {
  const majorOwner = isOwnerMajorDecisionTask(t);
  const hardOp = isOwnerOperationTask(t);
  const escalated = Boolean(t?.escalation && t.escalation.active && t.escalation.stage === 'proposed' && t.escalation.target === ESCALATION_ACTOR);
  if (majorOwner || hardOp) {
    return {
      tier: 'owner',
      approver: 'owner',
      alternates: [],
      escalated: false,
      reason: majorOwner ? '涉及重大重构或新站上线，需站长审批' : '涉及本人登录/付款/凭据/授权等操作，需站长处理',
    };
  }
  const peers = selectPeerApprovers({ proposer, executor: ownerAssignee });
  if (escalated) {
    const agyConflict = proposer === ESCALATION_ACTOR || ownerAssignee === ESCALATION_ACTOR;
    if (!agyConflict) {
      return {
        tier: 'escalated',
        approver: ESCALATION_ACTOR,
        alternates: peers,
        escalated: true,
        reason: cleanText(t.escalation.reason, 200) || '同伴拿不准或存在分歧，已升级交 Antigravity 裁决',
      };
    }
  }
  if (peers.length > 0) {
    return {
      tier: 'peer',
      approver: peers[0],
      alternates: peers.slice(1),
      escalated: false,
      reason: '日常提案由独立同伴互相审批（不可自批）',
    };
  }
  const agyConflict = proposer === ESCALATION_ACTOR || ownerAssignee === ESCALATION_ACTOR;
  if (!agyConflict) {
    return {
      tier: 'escalated',
      approver: ESCALATION_ACTOR,
      alternates: [],
      escalated: false,
      reason: '无可用三人组独立同伴，升级交 Antigravity 审批',
    };
  }
  return {
    tier: 'owner',
    approver: 'owner',
    alternates: [],
    escalated: false,
    reason: '缺少独立于提出人与执行人的可用审批人',
  };
}

export function resolveReviewPolicy(t) {
  if (t?.review_policy === 'release') return 'release';
  const orig = extractOriginalContext(t?.context);
  const raw = `${t?.title || ''} ${t?.done_when || ''} ${orig}`;
  const clauses = raw.split(/[。；;\n]+/).map((c) => c.trim()).filter(Boolean);
  const hasRealReleaseClause = clauses.some((clause) => {
    const subParts = clause.split(/(?:然后|并且|随后|后再|之后再|，并|,并)/);
    return subParts.some((part) => {
      const p = part.trim();
      if (!p) return false;
      if (ONLY_RESEARCH_CLAUSE_RE.test(p) && !/(?:修改|更新|调整|改动|变更)(?:配置|代码|站点|页面)/.test(p)) {
        return false;
      }
      const stripped = stripNonActionClauses(p);
      return RELEASE_POLICY_RE.test(stripped);
    });
  });
  if (hasRealReleaseClause) return 'release';
  if (t?.review_policy === 'direct') return 'direct';
  return 'direct';
}

export function resolveProposer(t, customLabels = null) {
  const raw = t?.proposed_by || (Array.isArray(t?.log) && t.log[0]?.by) || null;
  if (!raw) return { key: null, label: '未知' };
  const s = String(raw).trim();
  if (s === '我' || s === 'owner') return { key: 'owner', label: '站长' };
  if (isValidAssignee(s)) return { key: s, label: assigneeDisplayName(s, customLabels) };
  if (/^huangdou|黄豆/i.test(s)) return { key: 'huangdou', label: '黄豆儿' };
  if (/^landun|蓝墩/i.test(s)) return { key: 'landun', label: '蓝墩儿' };
  if (/^dun$/i.test(s)) return { key: 'dun', label: 'Dun' };
  if (/^antigravity|agy/i.test(s)) return { key: 'antigravity', label: 'Antigravity' };
  return { key: null, label: s.slice(0, 20) };
}

export function isSimpleTask(t, complexity) {
  if (t?.complexity === 'simple' || complexity?.key === 'simple') return true;
  const text = `${t?.title || ''} ${t?.blocked_reason || ''} ${t?.wait_for || ''} ${t?.done_when || ''}`;
  return SIMPLE_SIGNAL_RE.test(text) && !isHardOwnerTask(t);
}

/**
 * 推导责任人：
 * 1. 卡上显式写了有效 assignee 时优先遵守。
 * 2. 硬人工/拍板/本人登录授权 -> owner。
 * 3. 旧卡 executor=human 但明确标了简单且非硬人工 -> 路由给对应 agent。
 * 4. 根据内容与项目自动路由 dun / landun / huangdou / antigravity；无明确信号且为旧 human 卡 -> owner。
 */
export function resolveAssignee(t, complexity) {
  if (isValidAssignee(t?.assignee)) {
    return { key: t.assignee, explicit: true };
  }
  const text = `${t?.title || ''} ${t?.blocked_reason || ''} ${t?.wait_for || ''} ${t?.wait_event || ''} ${t?.done_when || ''}`;
  if (isHardOwnerTask(t)) return { key: 'owner', explicit: false };
  const simple = isSimpleTask(t, complexity);
  if (t?.executor === 'human' && !simple) return { key: 'owner', explicit: false };
  if (DUN_RE.test(text) && !LANDUN_RE.test(text)) return { key: 'dun', explicit: false };
  if (LANDUN_RE.test(text)) return { key: 'landun', explicit: false };
  if (COMPLEX_TECH_RE.test(text) && !HUANGDOU_RE.test(text)) return { key: 'antigravity', explicit: false };
  if (HUANGDOU_RE.test(text)) return { key: 'huangdou', explicit: false };
  if (simple) return { key: 'huangdou', explicit: false };
  if (t?.executor === 'human') return { key: 'owner', explicit: false };
  return { key: 'antigravity', explicit: false };
}

/** 推导等待类型与事件 */
export function resolveWait(t, assigneeKey) {
  const explicitKind = WAIT_KINDS.includes(t?.wait_kind) ? t.wait_kind : null;
  const text = `${t?.title || ''} ${t?.blocked_reason || ''} ${t?.wait_for || ''} ${t?.wait_event || ''}`;
  const hasExplicitNext = t?.next_check_at != null && String(t.next_check_at).trim() !== '';
  const hasLegacyWaitUntil = t?.wait_until != null && String(t.wait_until).trim() !== '';
  const parsedExplicitNext = hasExplicitNext ? normalizeCheckAt(t.next_check_at, { assignee: assigneeKey }) : null;
  const parsedLegacyWaitUntil = !hasExplicitNext && hasLegacyWaitUntil ? normalizeCheckAt(t.wait_until, { assignee: assigneeKey }) : null;
  const nextCheckAt = hasExplicitNext ? parsedExplicitNext : parsedLegacyWaitUntil;
  const invalidCheckAt = hasExplicitNext ? !parsedExplicitNext : (hasLegacyWaitUntil && !parsedLegacyWaitUntil);
  const waitEvent = cleanText(t?.wait_event || t?.wait_for, 300);

  if (explicitKind) {
    return {
      kind: explicitKind,
      event: waitEvent,
      nextCheckAt,
      invalidCheckAt,
      explicit: true,
    };
  }
  if (OBSERVE_RE.test(text)) {
    return { kind: 'observe', event: waitEvent || '观察期结束后复测数据', nextCheckAt, invalidCheckAt, explicit: false };
  }
  if (REPLY_RE.test(text)) {
    return { kind: 'reply', event: waitEvent || '等待外部回复/审核结果', nextCheckAt, invalidCheckAt, explicit: false };
  }
  if (DATA_RE.test(text) && (hasLegacyWaitUntil || hasExplicitNext || t?.wait_for || t?.status === 'blocked' || /等|零曝光|归零|未验证|复查/.test(text))) {
    return { kind: 'data', event: waitEvent || '等待搜索/流量数据到位后核查', nextCheckAt, invalidCheckAt, explicit: false };
  }
  if (hasLegacyWaitUntil || hasExplicitNext || t?.wait_for) {
    return { kind: assigneeKey === 'owner' ? 'manual' : 'observe', event: waitEvent, nextCheckAt, invalidCheckAt, explicit: false };
  }
  if (t?.status === 'blocked') {
    return { kind: 'manual', event: cleanText(t?.blocked_reason, 300), nextCheckAt, invalidCheckAt, explicit: false };
  }
  return { kind: 'none', event: null, nextCheckAt: null, invalidCheckAt: false, explicit: false };
}

function defaultNextAction(t, { state, assigneeKey, assigneeLabel, waitKind, waitEvent, checkDue }) {
  const whoLabel = assigneeLabel || assigneeDisplayName(assigneeKey);
  if (t?.next_action) return cleanText(t.next_action, 300);
  if (state === 'proposed') return '等待批准后再指派执行';
  if (state === 'maybe_done') return '等待人工核验完成证据并确认关闭';
  if (state === 'claimed') return `${t.claimed_by || whoLabel || 'agent'} 执行中`;
  if (state === 'done') return '已完成';
  if (state === 'dropped') return '已取消';
  if (waitKind === 'reply') {
    if (t?.reply_at) return `已收到回复（${formatBjTime(t.reply_at)}），请 ${whoLabel} 按回复跟进`;
    if (checkDue) return `已到复查时间，请 ${whoLabel} 检查是否收到回复并更新下次时间`;
    return `等待回复：${waitEvent || '外部回复'}`;
  }
  if (waitKind === 'data' || waitKind === 'observe') {
    if (checkDue) return `已到检查时间，请 ${whoLabel} 检查数据是否齐全并复核效果`;
    return `未到期，等到约定时间后再由 ${whoLabel} 复核`;
  }
  if (state === 'manual' || state === 'blocked' || waitKind === 'manual' || assigneeKey === 'owner') {
    return cleanText(t?.blocked_reason, 200) || (assigneeKey === 'owner' ? '需站长本人操作/授权后交回跟进' : '需先解除阻塞');
  }
  return `由 ${whoLabel} 按完成标准执行`;
}

/**
 * 统一计算任务调度视图（页面 / CLI / MCP 共用）。
 * 规则铁律：
 * - proposed / claimed / maybe_done / blocked / done / dropped / owner / decide 一律 actionable=false，不打 agent_execute 标签。
 * - 等数据/观察/等回复：未到 next_check_at 且无 reply_at 时 actionable=false；到期或收到回复后（且无其他阻塞）才 actionable=true。
 * - 只有非硬人工、明确路由给 agent 且当前可直接领取的卡才打 tag='agent_execute'（显示“见单即办”）。
 */
export function buildDispatch(t, { now = new Date(), complexity = null, readiness = null, customLabels = null } = {}) {
  const nowMs = now instanceof Date ? now.getTime() : Date.parse(now);
  const { key: resolvedAssignee, explicit: assigneeExplicit } = resolveAssignee(t, complexity);
  const hardOwner = isHardOwnerTask(t);
  const majorOwner = isOwnerMajorDecisionTask(t);
  const ownerOp = isOwnerOperationTask(t);
  const legacyFalsePositiveOwner = !assigneeExplicit
    && !hardOwner
    && isLegacyResearchFalsePositiveOwnerOp(t)
    && !isActualPublishTask(t, { ownerAssignee: resolvedAssignee });
  // 历史无显式负责人且仅因旧正则误判为 owner_operation 的卡，保留原 owner→Dun 委派归属
  const rawAssignee = legacyFalsePositiveOwner ? 'owner' : resolvedAssignee;
  const claimedActive = t?.status === 'claimed' && t?.claim_until && Date.parse(t.claim_until) > nowMs;
  const isClosed = t?.status === 'done' || t?.status === 'dropped';
  const isMaybeDone = Boolean(t?.maybe_done);
  const publishReview = t?.publish_review && typeof t.publish_review === 'object' ? t.publish_review : null;
  const publishStage = publishReview && PUBLISH_REVIEW_STAGES.includes(publishReview.stage) ? publishReview.stage : null;
  const ownerConfirmedPublish = Boolean(
    publishReview
    && publishStage === 'approved'
    && publishReview.owner_confirmed_at
    && publishReview.owner_confirmed_revision === publishReview.revision
    && publishReview.owner_confirmed_review_id === publishReview.id
  );
  const effectiveWorkType = inferEffectiveWorkType(t);
  const preservePublishOwner = Boolean(
    publishReview?.by
    && publishReview.by === RELEASE_EXECUTOR
    && publishStage !== 'published'
  );
  const roleCheck = (!isClosed && rawAssignee && rawAssignee !== 'owner')
    ? validateRoleForWorkType({ workType: effectiveWorkType, assignee: rawAssignee, allowOwner: true })
    : { ok: true, workType: effectiveWorkType, suggestedAssignee: null, blockCode: null, reason: null };
  const canDelegateOwnerToDun = rawAssignee === 'owner'
    && !isClosed
    && !isMaybeDone
    && !claimedActive
    && !preservePublishOwner
    && effectiveWorkType !== 'release';
  const assignee = canDelegateOwnerToDun ? DELEGATED_OWNER_AGENT : rawAssignee;
  const delegatedFromOwner = canDelegateOwnerToDun;
  const assigneeLabel = assigneeDisplayName(assignee, customLabels);
  const wait = resolveWait(t, assignee);
  const simple = isSimpleTask(t, complexity);

  // 统一基于 normalizeCheckAt 校验后的时刻判定到期，禁止对非法日期字符串做字典序比较
  const checkMs = wait.nextCheckAt ? Date.parse(wait.nextCheckAt) : null;
  const checkDue = checkMs != null && nowMs >= checkMs;
  const replyReceived = Boolean(t?.reply_at);

  let state = 'open';
  let reason = '';
  let actionable = false;
  let blockCode = null;

  if (t?.status === 'done') {
    state = 'done';
    reason = '已完成';
  } else if (t?.status === 'dropped') {
    state = 'dropped';
    reason = '已取消';
  } else if (t?.status === 'proposed') {
    state = 'proposed';
    reason = '待审批：批准后才会进入执行队列';
  } else if (t?.maybe_done) {
    state = 'maybe_done';
    reason = '待验收：已交完成证据，等确认关闭';
  } else if (claimedActive) {
    state = 'claimed';
    reason = `${t.claimed_by || assigneeLabel} 执行中${t.claim_until ? `（租期至 ${formatBjTime(t.claim_until)}）` : ''}`;
  } else if (t?.status === 'blocked') {
    state = 'blocked';
    blockCode = 'blocked_status';
    reason = cleanText(t?.blocked_reason, 260) || (delegatedFromOwner ? '已阻塞，由 Dun 跟进核查' : '已阻塞，需先解除原因');
  } else if (rawAssignee === 'owner' && hardOwner) {
    state = 'manual';
    blockCode = t?.blocked_by === 'owner'
      ? 'explicit_owner_lock'
      : (ownerOp ? 'owner_operation' : 'owner_major_decision');
    reason = cleanText(t?.blocked_reason || wait.event, 260)
      || (t?.kind === 'decide'
        ? '需站长拍板，由 Dun 负责跟进与准备材料'
        : '需站长本人操作/登录/授权，由 Dun 负责跟进核查');
  } else if (hardOwner) {
    state = 'manual';
    blockCode = t?.blocked_by === 'owner'
      ? 'explicit_owner_lock'
      : (ownerOp ? 'owner_operation' : 'owner_major_decision');
    reason = cleanText(t?.blocked_reason || wait.event, 260) || (t?.kind === 'decide' ? '需站长拍板' : '需站长本人操作/登录/授权');
  } else if (wait.kind === 'reply' && !replyReceived) {
    if (wait.invalidCheckAt) {
      state = 'waiting_reply';
      reason = '等回复：复查时间格式非法，请修正 next_check_at';
    } else if (checkDue && wait.nextCheckAt) {
      state = 'ready';
      actionable = true;
      reason = `已过复查时间 ${formatBjTime(wait.nextCheckAt)}，可查是否收到回复`;
    } else {
      state = 'waiting_reply';
      reason = `等回复：${wait.event || '外部回复'}${wait.nextCheckAt ? `（${formatBjTime(wait.nextCheckAt)} 复查）` : ''}`;
    }
  } else if ((wait.kind === 'data' || wait.kind === 'observe') && (wait.invalidCheckAt || !wait.nextCheckAt)) {
    state = wait.kind === 'data' ? 'waiting_data' : 'observing';
    reason = `${WAIT_KIND_CN[wait.kind]}：缺少合法的下次检查时间，请补充 next_check_at`;
  } else if ((wait.kind === 'data' || wait.kind === 'observe') && !checkDue && wait.nextCheckAt) {
    state = wait.kind === 'data' ? 'waiting_data' : 'observing';
    reason = `${WAIT_KIND_CN[wait.kind]}：${formatBjTime(wait.nextCheckAt)} 后由 ${assigneeLabel} 检查`;
  } else if (wait.kind === 'manual') {
    state = 'manual';
    blockCode = 'manual_wait';
    reason = wait.event || cleanText(t?.blocked_reason, 260) || '需手动解除阻塞';
  } else if (wait.kind === 'none' && (wait.invalidCheckAt || (wait.nextCheckAt && !checkDue))) {
    state = 'observing';
    reason = wait.invalidCheckAt
      ? '复查时间格式非法，请修正 next_check_at 后再领取'
      : `未到复查时间（${formatBjTime(wait.nextCheckAt)} 后由 ${assigneeLabel} 处理）`;
  } else {
    // 缺信息检查：仅对非站点通用任务保留缺字段提醒；若标了 simple 且已指定 agent 则允许领取补资料/诊断
    const missing = readiness?.missing || [];
    const hasSite = Boolean(t?.site_ref?.domain);
    const softReady = simple || hasSite || missing.length === 0;
    if (!softReady && t?.executor !== 'agent' && t?.executor !== 'either' && !delegatedFromOwner) {
      state = 'manual';
      blockCode = 'missing_info';
      reason = `缺信息：${missing.join('、')}`;
    } else if (delegatedFromOwner && t?.executor === 'human' && !simple) {
      state = 'manual';
      blockCode = 'missing_info';
      reason = missing.length > 0
        ? `缺信息（由 Dun 跟进补齐）：${missing.join('、')}`
        : '原标手动且意图未明，由 Dun 跟进核实后再放行';
    } else {
      state = 'ready';
      actionable = true;
      if (replyReceived && wait.kind === 'reply') {
        reason = `已收到回复（${formatBjTime(t.reply_at)}），可立即跟进`;
      } else if ((wait.kind === 'data' || wait.kind === 'observe') && wait.nextCheckAt) {
        reason = `已到 ${formatBjTime(wait.nextCheckAt)} 检查时间，可立即核对`;
      } else if (delegatedFromOwner) {
        reason = `原站长待办已默认委派给 ${assigneeLabel} 跟进领取`;
      } else if (t?.executor === 'human' && simple) {
        reason = `原标手动但属简单任务，已自动指派给 ${assigneeLabel} 执行`;
      } else {
        reason = `字段齐全，${assigneeLabel} 可立即领取执行`;
      }
    }
  }

  // 安全闸门：如果明确属于需要额外人工授权（blocked_by=owner），即使 assignee 写了跟进 agent 也不能直接下发
  if (t?.blocked_by === 'owner' && !['done', 'dropped', 'proposed', 'maybe_done'].includes(state)) {
    state = 'manual';
    actionable = false;
    blockCode = 'explicit_owner_lock';
    reason = cleanText(t?.blocked_reason || wait.event, 260) || `等站长完成本人操作/授权后由 ${assigneeLabel} 接手`;
  }

  const tag = actionable && isAgentAssignee(assignee) && roleCheck.ok ? DISPATCH_TAG_EXECUTE : null;
  const proposer = resolveProposer(t, customLabels);
  const reviewPolicy = isTechnicalWorkType(effectiveWorkType) ? 'release' : resolveReviewPolicy(t);
  const approvalPlan = resolveApprovalPlan(t, { proposer: proposer.key, ownerAssignee: assignee });
  const publishRequired = isActualPublishTask(t, { ownerAssignee: assignee });
  const publishOwner = (publishReview?.by && publishReview.by === RELEASE_EXECUTOR)
    ? publishReview.by
    : RELEASE_EXECUTOR;
  const roleBlocked = !isClosed && !roleCheck.ok;
  const legacyMusePublishActive = Boolean(
    publishReview?.by
    && MUSE_PUBLISHERS.has(publishReview.by)
    && publishStage !== 'published'
  );
  const publishPending = !roleBlocked && !legacyMusePublishActive && publishStage === 'pending'
    && !['done', 'dropped', 'proposed', 'maybe_done'].includes(state) && state !== 'manual' && state !== 'blocked';
  const publishAwaitingOwner = !roleBlocked && !legacyMusePublishActive && publishRequired
    && publishStage === 'approved' && !ownerConfirmedPublish
    && !['done', 'dropped', 'proposed', 'maybe_done'].includes(state) && state !== 'manual' && state !== 'blocked';

  if (roleBlocked) {
    state = 'manual';
    actionable = false;
    blockCode = roleCheck.blockCode;
    reason = roleCheck.reason;
  } else if (legacyMusePublishActive && !isClosed) {
    state = 'manual';
    actionable = false;
    blockCode = 'legacy_muse_release_blocked';
    reason = `历史 Muse（${publishReview.by}）发布评审单已停用；需重新指派给 AGY（antigravity）新建发布单，原审批不沿用`;
  } else if (publishPending) {
    state = 'publish_review';
    actionable = false;
    reason = `待 Dun 独立评审（版本 ${publishReview.revision || '未标'}）：通过并经站长确认后由 AGY 发布`;
  } else if (publishAwaitingOwner) {
    state = 'manual';
    actionable = false;
    blockCode = 'awaiting_owner_publish_confirm';
    reason = `Dun 已评审通过（版本 ${publishReview.revision || '未标'}），等待站长对当前精确版本确认后方可由 AGY 发布`;
  }

  const maybeBy = t?.maybe_done?.by && isValidAssignee(t.maybe_done.by) ? t.maybe_done.by : null;
  const escalatedReview = !isTechnicalWorkType(effectiveWorkType)
    && state === 'maybe_done'
    && Boolean(t?.escalation && t.escalation.active && t.escalation.stage === 'maybe_done' && t.escalation.target === ESCALATION_ACTOR)
    && maybeBy !== ESCALATION_ACTOR
    && assignee !== ESCALATION_ACTOR;
  const agyProposalConflict = proposer.key === ESCALATION_ACTOR || assignee === ESCALATION_ACTOR;
  const agyReviewConflict = maybeBy === ESCALATION_ACTOR || assignee === ESCALATION_ACTOR;
  const techReviewer = isTechnicalWorkType(effectiveWorkType)
    ? resolveTechnicalReviewer(effectiveWorkType, maybeBy || assignee)
    : null;
  const rawReviewer = techReviewer
    ? techReviewer
    : (escalatedReview
        ? ESCALATION_ACTOR
        : (isValidAssignee(t?.reviewer) && t.reviewer !== (maybeBy || assignee)
            ? t.reviewer
            : defaultReviewerFor(maybeBy || assignee)));
  const reviewer = state === 'maybe_done' ? rawReviewer : (techReviewer || (isValidAssignee(t?.reviewer) ? t.reviewer : defaultReviewerFor(assignee)));
  const reviewerLabel = assigneeDisplayName(reviewer, customLabels);
  const effectiveAssignee = state === 'proposed'
    ? approvalPlan.approver
    : (state === 'publish_review'
        ? DOT_PUBLISH_REVIEWER
        : (state === 'maybe_done' ? reviewer : assignee));
  const effectiveAssigneeLabel = assigneeDisplayName(effectiveAssignee, customLabels);
  const reviewId = state === 'maybe_done' ? (t?.review_id || computeReviewId(t.maybe_done)) : null;
  const publishReviewId = publishReview?.id || null;

  const stateLabel = (() => {
    if (state === 'ready' && publishRequired && publishStage === 'approved') return '待发布';
    if (state === 'ready' && publishRequired && publishStage === 'returned') return '待修改';
    return STATE_LABELS[state] || '待处理';
  })();

  const needsSchedule = (state === 'waiting_data' || state === 'observing' || state === 'waiting_reply')
    && (wait.invalidCheckAt || (wait.kind !== 'reply' && !wait.nextCheckAt));
  const allowedActions = (() => {
    if (state === 'proposed') {
      if (approvalPlan.tier === 'owner') return [];
      if (approvalPlan.tier === 'escalated') return ['approve_followup', 'reject_followup'];
      return agyProposalConflict
        ? ['approve_followup', 'reject_followup']
        : ['approve_followup', 'reject_followup', 'escalate'];
    }
    if (state === 'publish_review') return ['approve_publish', 'return_publish'];
    if (state === 'ready') return roleBlocked ? [] : ['claim'];
    if (state === 'claimed') {
      if (publishRequired && publishStage !== 'published') {
        if (publishStage === 'approved' && ownerConfirmedPublish) return ['record_publish', 'submit_for_review', 'block', 'defer', 'release'];
        return ['submit_for_review', 'block', 'defer', 'release'];
      }
      return ['complete', 'review', 'block', 'defer', 'release', 'handoff'];
    }
    if (state === 'maybe_done') {
      return (escalatedReview || agyReviewConflict || isTechnicalWorkType(effectiveWorkType)) ? ['accept', 'return'] : ['accept', 'return', 'escalate'];
    }
    if (needsSchedule && isAgentAssignee(assignee)) return ['schedule'];
    if (state === 'waiting_reply' && isAgentAssignee(assignee) && !replyReceived) return ['signal_reply', 'schedule'];
    return [];
  })();
  const nextAction = state === 'proposed'
    ? (approvalPlan.tier === 'owner'
        ? `等待站长审批：${approvalPlan.reason}`
        : `等待 ${effectiveAssigneeLabel} 审批${approvalPlan.alternates.length ? `（替补：${approvalPlan.alternates.map((k) => assigneeDisplayName(k, customLabels)).join('/')}）` : ''}`)
    : (state === 'publish_review'
        ? `等待 Dun 独立评审版本 ${publishReview?.revision || ''}（通过并经站长确认后由 AGY 发布）`
        : (publishAwaitingOwner
            ? `Dun 已评审通过（${publishReview?.revision || ''}），等待站长在 Web 看板确认此精确版本`
            : (state === 'ready' && publishRequired && publishStage === 'approved' && ownerConfirmedPublish
                ? `Dun 已评审且站长已确认（${publishReview?.revision || ''}），请 AGY 核对版本并发布后 record_publish`
                : (state === 'ready' && publishRequired && publishStage === 'returned'
                    ? `Dun 退回修改（${cleanText(publishReview?.reason, 120) || '请查看评审意见'}），修改后重新 submit_for_review`
                    : (state === 'maybe_done'
                        ? `等待 ${reviewerLabel} 独立验收`
                        : defaultNextAction(t, { state, assigneeKey: assignee, assigneeLabel, waitKind: wait.kind, waitEvent: wait.event, checkDue }))))));

  // 统一归组 key（给任务中心 UI 和计数用，确保无矛盾）
  const groupKey = (() => {
    if (state === 'ready') return 'ready';
    if (state === 'claimed') return 'claimed';
    if (state === 'proposed') return 'proposed';
    if (state === 'publish_review') return 'publish_review';
    if (state === 'maybe_done') return 'maybe_done';
    if (state === 'waiting_data') return 'data';
    if (state === 'waiting_reply') return 'external';
    if (state === 'observing') return 'observe';
    return 'devin';
  })();

  return {
    proposer: proposer.key,
    proposer_label: proposer.label,
    work_type: effectiveWorkType,
    work_type_label: effectiveWorkType ? (WORK_TYPE_CN[effectiveWorkType] || effectiveWorkType) : null,
    suggested_assignee: roleCheck.suggestedAssignee || null,
    owner_confirmed_at: publishReview?.owner_confirmed_at || null,
    owner_confirmed_revision: publishReview?.owner_confirmed_revision || null,
    assignee: effectiveAssignee,
    assignee_label: effectiveAssigneeLabel,
    owner_assignee: assignee,
    owner_assignee_label: assigneeLabel,
    assignee_explicit: assigneeExplicit,
    delegated_from_owner: delegatedFromOwner,
    block_code: blockCode,
    review_policy: reviewPolicy,
    approval_tier: approvalPlan.tier,
    approver: approvalPlan.approver,
    approver_label: assigneeDisplayName(approvalPlan.approver, customLabels),
    approver_alternates: approvalPlan.alternates,
    escalated: Boolean(t?.escalation?.active),
    escalation_reason: t?.escalation?.active ? cleanText(t.escalation.reason, 300) : null,
    escalation_by: t?.escalation?.active ? (t.escalation.by || null) : null,
    publish_required: publishRequired,
    publish_stage: publishStage,
    publish_review_id: publishReviewId,
    publish_revision: publishReview?.revision || null,
    publish_evidence: publishReview?.evidence ? cleanText(publishReview.evidence, 900) : null,
    publish_owner: publishRequired ? publishOwner : null,
    publish_reviewer: publishRequired ? DOT_PUBLISH_REVIEWER : null,
    publish_reviewer_label: publishRequired ? assigneeDisplayName(DOT_PUBLISH_REVIEWER, customLabels) : null,
    publish_reviewed_by: publishReview?.reviewed_by || null,
    publish_review_reason: publishReview?.reason ? cleanText(publishReview.reason, 500) : null,
    reviewer: isAgentAssignee(reviewer) ? reviewer : null,
    reviewer_label: isAgentAssignee(reviewer) ? reviewerLabel : null,
    review_id: reviewId,
    review_evidence: state === 'maybe_done' ? cleanText(t?.maybe_done?.evidence, 900) : null,
    blocked_by: t?.blocked_by || ((hardOwner || rawAssignee === 'owner') && !['done', 'dropped', 'maybe_done'].includes(state) && (state === 'manual' || (state === 'proposed' && approvalPlan.tier === 'owner')) ? 'owner' : null),
    owner_lock_source: (t?.blocked_by === 'owner' || (t?.owner_required === true && t?.owner_required_source === 'explicit'))
      ? 'explicit'
      : (t?.owner_required === true
          ? 'persisted_legacy'
          : (approvalPlan.tier === 'owner'
              ? (majorOwner ? 'inferred_major' : (ownerOp ? 'inferred_operation' : 'no_peer'))
              : null)),
    tag,
    tag_label: tag ? DISPATCH_TAG_EXECUTE_CN : null,
    actionable,
    state,
    state_label: stateLabel,
    group_key: groupKey,
    allowed_actions: allowedActions,
    next_actor: effectiveAssignee,
    wait_kind: wait.kind,
    wait_kind_label: WAIT_KIND_CN[wait.kind],
    wait_event: wait.event,
    next_check_at: wait.nextCheckAt,
    next_check_bj: formatBjTime(wait.nextCheckAt),
    next_action: nextAction,
    reply_at: t?.reply_at || null,
    reply_at_bj: formatBjTime(t?.reply_at),
    reply_evidence: t?.reply_evidence || null,
    claimed_by: claimedActive ? (t.claimed_by || null) : null,
    claim_until: claimedActive ? (t.claim_until || null) : null,
    claim_until_bj: claimedActive ? formatBjTime(t.claim_until) : null,
    claim_id: claimedActive ? (t.claim_id || null) : null,
    reason: state === 'maybe_done'
      ? `待 ${reviewerLabel} 验收`
      : (state === 'proposed' ? approvalPlan.reason : reason),
    time_zone: DISPATCH_TIME_ZONE,
  };
}

export const DISPATCH_GROUPS = [
  ['ready', '可执行', 'good', '已指派给对应 Agent，且无等待/阻塞', 'var(--cc3)'],
  ['claimed', '执行中', '', 'Agent 已领取且租期未到，勿重复领取', 'var(--cc1)'],
  ['publish_review', '待Dun评审', 'now', 'AGY 提交精确版本，等 Dun 独立评审并经站长确认后由 AGY 发布', 'var(--now)'],
  ['data', '等数据', '', '未到数据检查时间，到点由指定 Agent 复核', 'var(--cc7)'],
  ['external', '等回复', '', '等待外部回复/审核，收到回复或到复查时刻后跟进', 'var(--cc4)'],
  ['observe', '观察', '', '刚改过处于观察期，到点再复测', 'var(--ink-4)'],
  ['proposed', '待审批', 'now', '新提议任务，批准后才会进入可执行队列', 'var(--now)'],
  ['maybe_done', '待验收', 'now', '发布/修改已提交证据，等另一位独立验收', 'var(--now)'],
  ['devin', '阻塞', 'now', '确需站长本人操作/授权或待补信息', 'var(--now)'],
];
