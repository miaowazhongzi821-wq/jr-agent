// 站点日历聚合服务：按月聚合 INF 内各站的真实动作，区分执行 Agent，并转为易读中文摘要。
// 默认只展示「已执行」的有效动作（过滤待执行、受阻、未完成实验、无产出的例行空跑），
// 可通过 includePending=true 查看含未完成/受阻的全量记录。
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from './config.mjs';
import { currentGfsRegistry, refreshGfsRegistry } from './gfs-site-registry.mjs';
import { listGrowth } from './inf-growth.mjs';
import { redact } from './redact.mjs';
import { registrySites } from './registry.mjs';
import { capturedDate, parse, walk } from './store.mjs';
import { ASSIGNEE_CN, DISPATCH_TIME_ZONE } from './task-dispatch.mjs';
import { readAllOpsEntries, opsSites } from '../integrations/dot-mcp/ops-ledger.mjs';
import { BUILTIN_AGENTS } from '../integrations/dot-mcp/mcp-policy.mjs';
import { listMcpAgents, listRecentMcpToolAudit } from '../integrations/dot-mcp/mcp-tokens.mjs';
import { effectiveWorkspaceEnv } from '../integrations/dot-mcp/workspace-settings.mjs';

export const SITE_CALENDAR_TYPES = Object.freeze([
  { key: 'launch', label: '上线', desc: '新站首次发布上线' },
  { key: 'release', label: '发版', desc: '网站改版或更新发布新版本' },
  { key: 'backlink', label: '外链', desc: '发布免费/付费外链或复查外链存活' },
  { key: 'video', label: '视频', desc: '制作或发布海外社媒推广视频' },
  { key: 'card', label: '任务结单', desc: '完成并关闭了一张待办任务卡' },
  { key: 'research', label: '研究', desc: '竞品对比、关键词或流量分析' },
  { key: 'qa', label: 'QA', desc: '实测网站电脑端和手机端功能体验' },
  { key: 'other', label: '其他', desc: '流量异常监测等其他运营动作' },
]);

const TYPE_KEYS = new Set(SITE_CALENDAR_TYPES.map((t) => t.key));
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DOMAIN_RE = /\b([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.(?:com|net|org|app|io|ai|co|cc|xyz|site|fun|lol|wiki|click|online|dev|tools|pro|me|us|uk))\b/gi;
const VERSION_RE = /\bv(\d{1,5})\b/i;
const TASK_ID_RE = /\b(T-\d{4,})\b/i;

const VIDEO_RE = /(?:视频发布|剧情视频|视频制作|youtube\s*short|youtube|pinterest|tiktok|reels|shorts|视频)/i;
const QA_RE = /(?:发版验收|产品\s*qa|只读\s*qa|双端(?:通过|qa)|qa\s*验收|\bqa\b|无回归)/i;
const BACKLINK_RE = /(?:外链|反链|indieshelf|globaltoolsbox|dlegames|dlehunt|projectradar|aitoolindex|wordlelike|free\s+submission|免费提交|目录提交|listing|pitch)/i;
const RESEARCH_RE = /(?:竞品|全站分析|曝光下降|流量分析|分析报告|关键词|ctr\s*诊断|机会词|复盘|调研|研究|证据包|内容缺口|demand\s+research)/i;

// 识别「未真正做成 / 受阻 / 无产出空跑」的记录，在默认「只看已执行」视图中隐藏
const UNEXECUTED_TITLE_RE = /(?:受阻|被验证阻挡|登录墙|验证码|无\s*Google\s*会话|未发布|未提交|无新提案|缺口非新页可补|勿重投|已在待审队列|待回复|等回复|待审批)/i;

const EXTRA_AGENT_LABELS = Object.freeze({
  owner: '站长',
  codex: 'Codex',
  claude: 'Claude',
  master: '主令牌',
  system: 'GFS 引擎',
  unknown: '未标记',
});

function dataDirOf(env = effectiveWorkspaceEnv()) {
  const raw = env && typeof env.JOT_DATA === 'string' && env.JOT_DATA.trim()
    ? env.JOT_DATA.trim()
    : '';
  return raw || path.join(ROOT, 'data');
}

export function toBjParts(input) {
  if (!input) return null;
  if (typeof input === 'string' && DATE_RE.test(input.trim())) {
    return { date: input.trim(), time: '', iso: `${input.trim()}T00:00:00+08:00` };
  }
  const ms = input instanceof Date ? input.getTime() : Date.parse(String(input));
  if (!Number.isFinite(ms)) return null;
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
  return {
    date: `${map.year}-${map.month}-${map.day}`,
    time: `${hh}:${map.minute}`,
    iso: new Date(ms).toISOString(),
  };
}

function cleanText(raw, max = 500) {
  const s = redact(String(raw || '')).text.replace(/\r\n/g, '\n').trim();
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

function safeHttpsUrls(urls) {
  if (!Array.isArray(urls)) return [];
  const out = [];
  for (const raw of urls) {
    if (typeof raw !== 'string') continue;
    const s = raw.trim();
    if (!/^https?:\/\//i.test(s) || /[\s\\]/.test(s)) continue;
    try {
      const u = new URL(s);
      if (!u.hostname || u.username || u.password) continue;
      out.push(u.href);
    } catch {}
  }
  return [...new Set(out)];
}

/** 清理 Agent 班次日志里的内部对账套话，只留下人能一眼看懂的实质内容 */
function stripAgentJargon(raw) {
  let s = String(raw || '').replace(/\r\n/g, '\n').trim();
  if (!s) return '';
  // 去掉开头的日期/班次时间戳和内部标签
  s = s
    .replace(/^(?:20\d\d-\d\d-\d\d|\d\d-\d\d)\s*(?:\d\d:\d\d(?:\s*(?:CST|UTC|Asia\/Shanghai))?)?\s*/i, '')
    .replace(/^(?:Track\d+\s*)?(?:免费外链|内容缺口|竞品轮换(?:\([^)]*\))?|发版验收|视频发布(?:\s*queue\d+)?)\s*[:：|｜]?\s*/i, '')
    .replace(/playbook\s*(?:空|已读|已确认\s*\d+\s*条(?:\([^)]*\))?)\s*[,，;；|｜]?\s*/gi, '')
    .replace(/\d\d:\d\d\s*(?:流量无异动|值守[^,，;；|｜。]*)\s*[,，;；|｜]?\s*/gi, '')
    .replace(/无新流量异动(?:\([^)]*\))?\s*[,，;；|｜]?\s*/gi, '')
    .replace(/alerts?\s*\d*\s*条?[^,，;；|｜。]*[,，;；|｜]?\s*/gi, '')
    .replace(/队列\s*\d*\s*卡(?:\([^)]*\))?[^,，;；|｜。]*[,，;；|｜]?\s*/gi, '')
    .replace(/队列无[^,，;；|｜。]*[,，;；|｜]?\s*/gi, '')
    .replace(/proposed[^,，;；|｜。]*[,，;；|｜]?\s*/gi, '')
    .replace(/无\s*maybe_done\s*[,，;；|｜。]?\s*/gi, '')
    .replace(/(?:已\s*)?submit_growth[^,，;；|｜。]*[,，;；|｜。]?\s*/gi, '')
    .replace(/供\s*\d\d:\d\d\s*复盘\.?\s*/gi, '')
    .replace(/growth\s+gr_[a-z0-9]+\.?\s*/gi, '')
    .replace(/^\s*[,，;；|｜。：:]+\s*/, '')
    .replace(/\s+/g, ' ')
    .trim();
  return s;
}

function stripLeadingCode(title) {
  return String(title || '')
    .replace(/^(?:20\d\d-\d\d-\d\d|\d\d-\d\d)\s*/i, '')
    .replace(/^\d\d:\d\d\s*/, '')
    .replace(/^T-\d{4,}\s*(?:结单\s*[:：]\s*)?/i, '')
    .replace(/^(?:\[待[^]]+\]|\[执行\]|\[只读[^]]+\])+\s*/g, '')
    .trim();
}

/** 将各类 Agent/系统原始标题与详情整理成老板一眼看懂的大白话（原始全文保留给展开区） */
export function humanizeEvent(ev) {
  const rawTitle = String(ev.title || '').trim();
  const rawDetail = String(ev.detail || '').trim();
  const siteName = ev.siteLabel && ev.siteLabel !== ev.site ? ev.siteLabel : (ev.site === 'all' ? '全站' : ev.site);
  const cleanTitleStr = stripLeadingCode(rawTitle);
  const cleanedDetail = stripAgentJargon(rawDetail);

  let displayTitle = cleanTitleStr || rawTitle;
  let displaySummary = cleanedDetail;

  if (ev.type === 'launch') {
    displayTitle = `新站首次上线：${siteName}`;
    displaySummary = ev.releaseVersion
      ? `网站已正式对外发布上线，当前线上版本 v${ev.releaseVersion}`
      : '网站已正式对外发布上线';
  } else if (ev.type === 'release') {
    const vStr = ev.releaseVersion ? `v${ev.releaseVersion}` : (rawTitle.match(VERSION_RE)?.[0] || '新版本');
    displayTitle = `网站发版上线（${vStr}）`;
    const firstChange = cleanedDetail
      .replace(/^上线日期[^。\n]*[。\n]?/, '')
      .replace(/^改动[:：]\s*/, '')
      .trim();
    displaySummary = firstChange || `${siteName} 已发布 ${vStr} 并完成线上核验`;
  } else if (ev.type === 'qa') {
    if (/双端通过|全200无溢出|无回归|产品\s*qa/i.test(`${rawTitle}\n${rawDetail}`)) {
      if (ev.site === 'all') {
        const m = rawTitle.match(/(\d+\s*站)/);
        displayTitle = m ? `全站发版体验巡检通过（${m[1]}）` : '全站发版体验巡检通过';
      } else {
        displayTitle = `网站体验巡检通过（电脑 + 手机正常）`;
      }
      displaySummary = cleanedDetail
        .replace(/桌面\+移动(?:首页)?(?:及\/pricing)?(?:均)?200无横向溢出[;；,，\s]*/gi, '电脑和手机端打开正常、排版无错位；')
        .replace(/桌面\d+x\d+\+移动\d+x\d+(?:均)?200无横向溢出[;；,，\s]*/gi, '电脑和手机端打开正常、排版无错位；')
        .replace(/^；+/, '')
        .trim() || '已实测页面打开与核心交互，电脑和手机端均正常。';
    } else {
      displayTitle = `体验巡检：${cleanTitleStr.replace(/^产品\s*QA\s*[:：]?\s*/i, '') || '网站功能测试'}`;
    }
  } else if (ev.type === 'backlink') {
    if (/复检|复查|存活/i.test(rawTitle)) {
      const target = cleanTitleStr
        .replace(/^外链复检\s*/i, '')
        .replace(/\b(?:存活|有效|正常)\b/g, '')
        .trim();
      displayTitle = target ? `复查外链：${target}（仍存活）` : '复查外链存活状态';
      displaySummary = /200|存活|直链/.test(rawDetail)
        ? '已确认对方页面可正常访问，本站外链仍有效。'
        : (cleanedDetail || '已完成外链存活复查。');
    } else if (/已上线|收录|上线/i.test(rawTitle)) {
      const platform = cleanTitleStr
        .replace(new RegExp(ev.site.split('.')[0], 'ig'), '')
        .replace(/免费提交|已上线|外链|提交/g, '')
        .replace(/\s+/g, ' ')
        .trim();
      displayTitle = platform ? `免费外链已上线：${platform}` : '免费外链已上线';
      displaySummary = /noindex/i.test(rawDetail)
        ? '目录收录页已上线并带直链（含引荐流量，页面标 noindex）。'
        : (cleanedDetail || '免费外链页面已成功上线。');
    } else if (/free\s+submission|提交|队列/i.test(`${rawTitle}\n${rawDetail}`)) {
      const platform = cleanTitleStr
        .replace(/free\s+submission/i, '')
        .replace(new RegExp(ev.site, 'ig'), '')
        .replace(/^外链\s*/i, '')
        .trim();
      displayTitle = platform ? `提交免费外链：${platform}` : '提交免费外链';
      displaySummary = /queued|待审|review/i.test(rawDetail)
        ? '已按免费通道提交收录，等待对方平台审核。'
        : (cleanedDetail || '已完成免费外链提交。');
    } else {
      displayTitle = `外链动作：${cleanTitleStr.replace(/^外链[:：]?\s*/i, '')}`;
    }
  } else if (ev.type === 'video') {
    const plat = [];
    if (/youtube/i.test(`${rawTitle}\n${rawDetail}`)) plat.push('YouTube');
    if (/pinterest/i.test(`${rawTitle}\n${rawDetail}`)) plat.push('Pinterest');
    if (/tiktok/i.test(`${rawTitle}\n${rawDetail}`)) plat.push('TikTok');
    const topic = cleanTitleStr
      .replace(/^视频发布\s*(?:Pinterest\+YouTube|YouTube|Pinterest|TikTok)?\s*[:：]?\s*/i, '')
      .trim();
    displayTitle = plat.length
      ? `发布推广视频（${plat.join(' + ')}）${topic ? `：${topic}` : ''}`
      : `推广视频：${topic || cleanTitleStr}`;
    displaySummary = /可播放|已公开/.test(rawDetail)
      ? '视频已公开发布并可正常播放' + (/utm|外链/i.test(rawDetail) ? '，已附带追踪链接。' : '。')
      : (cleanedDetail || '已完成推广视频发布。');
  } else if (ev.type === 'card') {
    const body = cleanTitleStr || rawTitle;
    displayTitle = `完成任务：${body}`;
    displaySummary = cleanedDetail
      .replace(/状态\s*done\s*·?\s*/gi, '')
      .trim() || '该任务卡已执行完成并结单。';
  } else if (ev.type === 'research') {
    if (/^demand\s+research/i.test(cleanTitleStr)) {
      displayTitle = '新需求与竞品缺口调研';
    } else if (/^竞品[:：]?/i.test(cleanTitleStr)) {
      displayTitle = `竞品对比调研：${cleanTitleStr.replace(/^竞品[:：]?\s*/i, '')}`;
    } else if (/^内容缺口[:：]?/i.test(cleanTitleStr)) {
      displayTitle = `内容缺口排查：${cleanTitleStr.replace(/^内容缺口[:：]?\s*/i, '')}`;
    } else if (!/调研|研究|分析|对比|排查|复盘/.test(cleanTitleStr)) {
      displayTitle = `竞品与搜索研究：${cleanTitleStr}`;
    }
    displaySummary = cleanedDetail
      .replace(/^公开检索\(非官方排名\)[:：]\s*/i, '搜索实查：')
      .trim() || '已完成竞品与搜索机会分析，点击展开看详情。';
  } else if (/流量异动/.test(rawTitle)) {
    displayTitle = /接力复核/.test(rawTitle)
      ? '流量异动复核：页面与访问均正常'
      : '监测到流量明显波动（已排查来源）';
    displaySummary = cleanedDetail || '已完成该站异常流量的来源核查。';
  }

  return {
    ...ev,
    title: displayTitle.slice(0, 120),
    summary: displaySummary.slice(0, 220),
    rawTitle,
    detail: rawDetail,
  };
}

function buildAgentDirectory(env) {
  const byKey = new Map();
  const byLowerLabel = new Map();
  let configured = [];
  try {
    configured = listMcpAgents(env);
  } catch {
    configured = [...BUILTIN_AGENTS];
  }
  for (const a of configured) {
    if (!a?.key) continue;
    const key = String(a.key).toLowerCase();
    const label = String(a.label || a.key).trim();
    byKey.set(key, { key, label, builtin: Boolean(a.builtin), roleSummary: a.roleSummary || '' });
    byLowerLabel.set(label.toLowerCase(), key);
  }
  for (const [k, label] of Object.entries(ASSIGNEE_CN)) {
    if (!byKey.has(k)) byKey.set(k, { key: k, label, builtin: true, roleSummary: '' });
    byLowerLabel.set(label.toLowerCase(), k);
  }
  for (const [k, label] of Object.entries(EXTRA_AGENT_LABELS)) {
    if (!byKey.has(k)) byKey.set(k, { key: k, label, builtin: false, roleSummary: '' });
    byLowerLabel.set(label.toLowerCase(), k);
  }
  return { byKey, byLowerLabel };
}

export function normalizeAgent(raw, directory, explicitLabel = null) {
  const dir = directory || buildAgentDirectory();
  const s = String(raw || '').trim();
  const low = s.toLowerCase();
  if (!s) return { key: 'unknown', label: EXTRA_AGENT_LABELS.unknown };

  if (dir.byKey.has(low)) {
    const info = dir.byKey.get(low);
    return { key: info.key, label: info.label };
  }
  if (dir.byLowerLabel.has(low)) {
    const k = dir.byLowerLabel.get(low);
    const info = dir.byKey.get(k);
    return { key: info.key, label: info.label };
  }

  if (['我', '站长', 'owner', 'web', 'human', 'devin'].includes(low)) {
    return { key: 'owner', label: '站长' };
  }
  if (['agy', 'antigravity', '主开发'].includes(low) || low.includes('antigravity')) {
    return { key: 'antigravity', label: 'Antigravity' };
  }
  if (['huangdou', '黄豆儿', '黄豆', 'muse1', 'muse 1', 'muse a', 'muse-a'].includes(low) || low.includes('黄豆')) {
    return { key: 'huangdou', label: '黄豆儿' };
  }
  if (['landun', '蓝墩儿', '蓝墩', 'muse2', 'muse 2', 'muse b', 'muse-b'].includes(low) || low.includes('蓝墩')) {
    return { key: 'landun', label: '蓝墩儿' };
  }
  if (['dun', 'dot'].includes(low) || /\bdun\b/.test(low)) {
    return { key: 'dun', label: 'Dun' };
  }
  if (low === 'codex') return { key: 'codex', label: 'Codex' };
  if (low === 'claude') return { key: 'claude', label: 'Claude' };
  if (['master', '主令牌'].includes(low)) return { key: 'master', label: '主令牌' };
  if (['system', 'gfs', 'gfs 引擎', '自动'].includes(low)) return { key: 'system', label: 'GFS 引擎' };
  if (['unbound', '未绑定', 'unknown', '未标记', 'agent', 'cli', 'mcp'].includes(low)) {
    if (explicitLabel && !['未绑定', 'unbound', 'unknown'].includes(String(explicitLabel).trim().toLowerCase())) {
      return normalizeAgent(explicitLabel, dir, null);
    }
    return { key: 'unknown', label: EXTRA_AGENT_LABELS.unknown };
  }

  const label = (explicitLabel || s).trim().slice(0, 32);
  const safeKey = low.replace(/[^a-z0-9_-]/g, '_').replace(/^_+|_+$/g, '') || 'unknown';
  return { key: safeKey === 'unknown' ? 'unknown' : `ext_${safeKey.slice(0, 24)}`, label };
}

function inferAgentFromText(text, directory) {
  const raw = String(text || '');
  if (!raw) return null;
  const cleaned = raw
    .replace(/(?:待|交|交给|供|请|由待|转给|委派给)\s*(?:黄豆儿|蓝墩儿|antigravity|agy|dun|dot|站长)/gi, ' ')
    .replace(/队列无(?:黄豆儿|蓝墩儿|antigravity|agy|dun|dot)可领/gi, ' ');
  if (/蓝墩儿/.test(cleaned)) return normalizeAgent('landun', directory);
  if (/黄豆儿/.test(cleaned)) return normalizeAgent('huangdou', directory);
  if (/\b(?:antigravity|agy)\b/i.test(cleaned)) return normalizeAgent('antigravity', directory);
  if (/\b(?:dun|dot)\b/i.test(cleaned) && !/\bdotqa\b/i.test(cleaned)) return normalizeAgent('dun', directory);
  return null;
}

function classifyOpsEntry(entry) {
  const kind = String(entry.kind || '').toLowerCase();
  const hay = `${entry.title || ''}\n${entry.summary || ''}\n${entry.key || ''}`;
  if (kind === 'release') return 'release';
  if (VIDEO_RE.test(hay)) return 'video';
  if (kind === 'backlink') return 'backlink';
  if (kind === 'competitor' || kind === 'keyword' || kind === 'rank') return 'research';
  if (QA_RE.test(hay)) return 'qa';
  if (BACKLINK_RE.test(hay)) return 'backlink';
  if (RESEARCH_RE.test(hay)) return 'research';
  return 'other';
}

function classifyJournalEntry(e) {
  const tags = Array.isArray(e.tags) ? e.tags.map((t) => String(t).toLowerCase()) : [];
  const hay = `${e.title || ''}\n${e.summary || ''}\n${(e.text || '').slice(0, 400)}`;
  if (tags.includes('发布') || /已上线|发版\s*v?\d+/i.test(e.title || '')) return 'release';
  if (VIDEO_RE.test(hay)) return 'video';
  if (QA_RE.test(hay)) return 'qa';
  if (BACKLINK_RE.test(hay)) return 'backlink';
  if (RESEARCH_RE.test(hay)) return 'research';
  return 'other';
}

function readMdDir(dir, bodyKey) {
  const out = [];
  if (!dir || !fs.existsSync(dir)) return out;
  for (const file of walk(dir)) {
    const id = path.basename(file, '.md');
    try {
      const { meta, body } = parse(fs.readFileSync(file, 'utf8'));
      if (!meta || typeof meta !== 'object') continue;
      out.push({ ...meta, id, [bodyKey]: body });
    } catch {}
  }
  return out;
}

function buildSiteCatalog({ env, gfsPortfolio, gfsRegistry }) {
  const byDomain = new Map();
  const byLabel = new Map();
  const addSite = ({ domain, label, engineId = null, siteId = null, liveVersion = null, firstPublishedAt = null, status = null }) => {
    const d = String(domain || '').toLowerCase().replace(/^www\./, '').trim();
    if (!d) return;
    const prev = byDomain.get(d);
    const merged = {
      domain: d,
      label: label || prev?.label || d,
      engineId: engineId || prev?.engineId || null,
      siteId: siteId || prev?.siteId || null,
      liveVersion: liveVersion ?? prev?.liveVersion ?? null,
      firstPublishedAt: firstPublishedAt || prev?.firstPublishedAt || null,
      status: status || prev?.status || null,
    };
    byDomain.set(d, merged);
    if (merged.label) byLabel.set(merged.label.toLowerCase(), d);
    byLabel.set(d, d);
    const short = d.split('.')[0];
    if (short && short.length >= 4 && !byLabel.has(short)) byLabel.set(short, d);
  };

  for (const s of opsSites(env)) {
    addSite({ domain: s.domain, label: s.label, engineId: s.engineId, siteId: s.siteId });
  }
  if (gfsRegistry instanceof Map) {
    for (const [domain, list] of gfsRegistry.entries()) {
      const s = Array.isArray(list) ? list[0] : list;
      if (!s) continue;
      addSite({
        domain,
        label: s.name || domain,
        engineId: s.engineId,
        siteId: s.siteId,
        liveVersion: s.liveVersion,
        firstPublishedAt: s.firstPublishedAt || null,
        status: s.status || null,
      });
    }
  }
  if (Array.isArray(gfsPortfolio?.sites)) {
    for (const s of gfsPortfolio.sites) {
      if (!s?.domain) continue;
      addSite({
        domain: s.domain,
        label: s.name || s.domain,
        engineId: s.engineId,
        siteId: s.id || s.siteId,
        liveVersion: s.liveVersion,
        firstPublishedAt: s.firstPublishedAt || null,
        status: s.status || null,
      });
    }
  }
  try {
    for (const s of registrySites()) {
      if (s?.domain) addSite({ domain: s.domain, label: s.project || s.domain, status: s.status || null });
    }
  } catch {}

  if (byDomain.has('irmaacalc.xyz')) byLabel.set('irmaa calc', 'irmaacalc.xyz');

  const resolveDomain = (rawSite, project, textHint = '') => {
    if (rawSite) {
      const d = String(rawSite).toLowerCase().replace(/^www\./, '').trim();
      if (d === 'all') return 'all';
      if (byDomain.has(d)) return d;
      if (byLabel.has(d)) return byLabel.get(d);
      if (/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(d)) return d;
    }
    if (project) {
      const p = String(project).toLowerCase().trim();
      if (byLabel.has(p)) return byLabel.get(p);
      for (const [d, info] of byDomain.entries()) {
        if (info.label.toLowerCase() === p) return d;
      }
    }
    if (textHint) {
      const matches = String(textHint).match(DOMAIN_RE);
      if (matches) {
        for (const m of matches) {
          const d = m.toLowerCase().replace(/^www\./, '');
          if (byDomain.has(d)) return d;
        }
      }
    }
    return null;
  };

  return { byDomain, resolveDomain };
}

function matchAuditAgent(createdAt, toolNames, auditRows, directory) {
  const ts = Date.parse(String(createdAt || ''));
  if (!Number.isFinite(ts) || !auditRows.length) return null;
  const toolSet = new Set(toolNames);
  const candidates = [];
  for (const row of auditRows) {
    if (!toolSet.has(row.toolName)) continue;
    const ats = Date.parse(row.at);
    if (!Number.isFinite(ats)) continue;
    const diff = Math.abs(ats - ts);
    if (diff <= 15_000) candidates.push({ row, diff });
  }
  if (!candidates.length) return null;
  const keys = new Set(candidates.map((c) => normalizeAgent(c.row.agentKey, directory, c.row.agentLabel).key));
  if (keys.size !== 1) return null;
  candidates.sort((a, b) => a.diff - b.diff);
  const best = candidates[0].row;
  return normalizeAgent(best.agentKey, directory, best.agentLabel);
}

function taskPrimaryAgent(t, directory) {
  const candidates = [
    [t.done_by, 'recorded'],
    [t.claimed_by, 'recorded'],
    [t.assignee, 'recorded'],
    [t.reviewed_by, 'recorded'],
    [t.proposed_by, 'recorded'],
  ];
  for (const [val, src] of candidates) {
    if (!val) continue;
    const norm = normalizeAgent(val, directory);
    if (norm.key !== 'unknown') return { ...norm, source: src };
  }
  if (Array.isArray(t.log) && t.log.length) {
    for (let i = t.log.length - 1; i >= 0; i--) {
      const by = t.log[i]?.by;
      if (!by) continue;
      const norm = normalizeAgent(by, directory);
      if (norm.key !== 'unknown') return { ...norm, source: 'recorded' };
    }
  }
  return { key: 'unknown', label: EXTRA_AGENT_LABELS.unknown, source: 'unknown' };
}

export function buildSiteCalendar({
  month,
  site = '',
  agent = '',
  type = '',
  includePending = false,
  env = effectiveWorkspaceEnv(),
  index = null,
  gfsPortfolio = null,
  gfsRegistry = null,
  backlinks = null,
  auditRows = null,
  now = new Date(),
} = {}) {
  const todayParts = toBjParts(now);
  const today = todayParts?.date || new Date().toISOString().slice(0, 10);
  const targetMonth = month && MONTH_RE.test(month) ? month : today.slice(0, 7);

  const directory = buildAgentDirectory(env);
  const reg = gfsRegistry ?? currentGfsRegistry();
  const catalog = buildSiteCatalog({ env, gfsPortfolio, gfsRegistry: reg });

  const dataDir = dataDirOf(env);
  const allTasks = index ? index.allTasks() : readMdDir(path.join(dataDir, 'tasks'), 'context');
  const allEntries = index ? index.all() : readMdDir(path.join(dataDir, 'entries'), 'text');
  const taskById = new Map(allTasks.map((t) => [String(t.id).toUpperCase(), t]));

  const recentAudit = Array.isArray(auditRows)
    ? auditRows
    : listRecentMcpToolAudit({
        toolNames: ['record_ops_result', 'record_ops_release', 'record_site_release'],
        limit: 2000,
      }, env);

  const rawEvents = [];

  // 1) GFS 首次上线日期（launch，始终为已执行）
  for (const info of catalog.byDomain.values()) {
    if (!info.firstPublishedAt) continue;
    const parts = toBjParts(info.firstPublishedAt);
    if (!parts) continue;
    rawEvents.push({
      id: `launch:${info.domain}:${parts.date}`,
      date: parts.date,
      time: parts.time,
      at: parts.iso,
      site: info.domain,
      siteLabel: info.label,
      type: 'launch',
      title: `${info.label} 首次上线`,
      detail: info.liveVersion
        ? `GFS firstPublishedAt，当前线上版本 v${info.liveVersion}`
        : 'GFS firstPublishedAt 首次发布上线',
      source: 'gfs',
      sourceLabel: 'GFS 引擎',
      agentKey: 'system',
      agentLabel: 'GFS 引擎',
      agentSource: 'recorded',
      taskId: null,
      releaseVersion: info.liveVersion || null,
      result: 'done',
      executed: true,
      urls: [`https://${info.domain}/`],
    });
  }

  // 2) 增长中心（先读增长中心，方便识别同分钟的 ops 汇总条目避免刷屏重复）
  const growthMinuteKeys = new Set();
  try {
    const growth = listGrowth({ env });
    if (growth?.status === 'ready' && Array.isArray(growth.items)) {
      for (const item of growth.items) {
        const parts = toBjParts(item.created_at || item.updated_at);
        if (!parts) continue;
        const domain = catalog.resolveDomain(item.site, null, item.title);
        if (!domain) continue;
        const hay = `${item.title || ''}\n${item.detail || ''}`;
        const evType = VIDEO_RE.test(hay)
          ? 'video'
          : (item.kind === 'qa' ? 'qa' : 'research');
        const agentInfo = normalizeAgent(item.created_by || item.updated_by, directory);

        // 增长中心判定：
        // - blocked 一律视为未完成/受阻
        // - experiment 仅 verified/closed 算已出结论（open/testing/watching 仍在跑）
        // - qa / competitor 由 Muse 提交时后端默认写 status='open'，实际检查/调研已完成，标为 executed=true 且不显示“进行中”
        const isBlocked = item.status === 'blocked';
        const isPendingExperiment = item.kind === 'experiment' && !['verified', 'closed'].includes(item.status);
        const isBlockedByText = UNEXECUTED_TITLE_RE.test(item.title || '');
        const executed = !isBlocked && !isPendingExperiment && !isBlockedByText;

        if (executed) {
          growthMinuteKeys.add(`${parts.date}|${parts.time}|${agentInfo.key}|${evType}`);
        }

        const detail = [
          cleanText(item.detail, 700),
          item.evidence ? `证据：${cleanText(item.evidence, 400)}` : '',
          item.outcome_note ? `结论：${cleanText(item.outcome_note, 300)}` : '',
        ].filter(Boolean).join('\n');

        rawEvents.push({
          id: `growth:${item.id}`,
          date: parts.date,
          time: parts.time,
          at: parts.iso,
          site: domain,
          siteLabel: catalog.byDomain.get(domain)?.label || domain,
          type: evType,
          title: cleanText(item.title, 140),
          detail,
          source: 'growth',
          sourceLabel: '增长中心',
          agentKey: agentInfo.key,
          agentLabel: agentInfo.label,
          agentSource: agentInfo.key === 'unknown' ? 'unknown' : 'recorded',
          taskId: item.linked_task_id || null,
          releaseVersion: null,
          result: executed ? 'done' : (item.status || 'open'),
          executed,
          urls: safeHttpsUrls(item.url ? [item.url] : []),
        });
      }
    }
  } catch {}

  // 3) 运营台账（ops-ledger.sqlite）
  const opsData = readAllOpsEntries({ env, limit: 3000 });
  const opsReleaseKeys = new Set();
  if (opsData.status === 'ready') {
    for (const entry of opsData.entries) {
      const parts = toBjParts(entry.occurredAt || entry.createdAt);
      if (!parts) continue;
      const evType = classifyOpsEntry(entry);
      const hay = `${entry.title || ''}\n${entry.summary || ''}`;
      const taskMatch = hay.match(TASK_ID_RE);
      const taskId = taskMatch ? taskMatch[1].toUpperCase() : null;

      let agentInfo = null;
      let agentSource = 'unknown';
      if (entry.agentKey) {
        agentInfo = normalizeAgent(entry.agentKey, directory, entry.agentLabel);
        agentSource = agentInfo.key === 'unknown' ? 'unknown' : 'recorded';
      }
      if (!agentInfo || agentInfo.key === 'unknown') {
        const audited = matchAuditAgent(
          entry.createdAt,
          entry.kind === 'release' ? ['record_ops_release'] : ['record_ops_result'],
          recentAudit,
          directory,
        );
        if (audited && audited.key !== 'unknown') {
          agentInfo = audited;
          agentSource = 'audit';
        }
      }
      if ((!agentInfo || agentInfo.key === 'unknown') && taskId && taskById.has(taskId)) {
        const tAgent = taskPrimaryAgent(taskById.get(taskId), directory);
        if (tAgent.key !== 'unknown') {
          agentInfo = { key: tAgent.key, label: tAgent.label };
          agentSource = 'task';
        }
      }
      if (!agentInfo || agentInfo.key === 'unknown') {
        const inferred = inferAgentFromText(hay, directory);
        if (inferred && inferred.key !== 'unknown') {
          agentInfo = inferred;
          agentSource = 'inferred';
        }
      }
      if (!agentInfo) agentInfo = { key: 'unknown', label: EXTRA_AGENT_LABELS.unknown };

      // 若同一分钟同一 Agent 已在增长中心写入了细粒度单站研究/QA，则跳过重复的班次汇总条目
      if ((evType === 'research' || evType === 'qa') && /submit_growth/i.test(entry.summary || '')) {
        if (growthMinuteKeys.has(`${parts.date}|${parts.time}|${agentInfo.key}|${evType}`)) {
          continue;
        }
      }

      const executed = entry.result === 'done' && !UNEXECUTED_TITLE_RE.test(entry.title || '');

      const versionNum = entry.releaseVersion ?? (evType === 'release' ? Number(hay.match(VERSION_RE)?.[1] || 0) || null : null);
      if (evType === 'release' && versionNum && executed) {
        opsReleaseKeys.add(`${parts.date}|${entry.domain}|v${versionNum}`);
      }

      rawEvents.push({
        id: `ops:${entry.rowId ?? `${entry.engineId}:${entry.siteId}:${entry.kind}:${entry.key}`}`,
        date: parts.date,
        time: parts.time,
        at: parts.iso,
        site: entry.domain,
        siteLabel: entry.siteLabel || catalog.byDomain.get(entry.domain)?.label || entry.domain,
        type: evType,
        title: cleanText(entry.title, 140),
        detail: cleanText(entry.summary, 1200),
        source: 'ops',
        sourceLabel: '运营台账',
        agentKey: agentInfo.key,
        agentLabel: agentInfo.label,
        agentSource,
        taskId,
        releaseVersion: versionNum,
        result: entry.result || null,
        executed,
        urls: safeHttpsUrls(entry.urls),
      });
    }
  }

  // 4) 日记 / record_site_release 记录（data/entries）
  for (const e of allEntries) {
    if (!e || typeof e !== 'object') continue;
    const rawDate = e.event_date && DATE_RE.test(String(e.event_date))
      ? String(e.event_date)
      : capturedDate(e);
    if (!rawDate || !DATE_RE.test(rawDate)) continue;
    const capParts = toBjParts(e.captured_at) || toBjParts(rawDate);
    const domain = catalog.resolveDomain(null, e.project, `${e.title || ''}\n${(e.text || '').slice(0, 300)}`);
    if (!domain) continue;

    const evType = classifyJournalEntry(e);
    const hay = `${e.title || ''}\n${e.summary || ''}\n${e.text || ''}`;
    const versionNum = evType === 'release' ? (Number(hay.match(VERSION_RE)?.[1] || 0) || null) : null;
    if (evType === 'release' && versionNum && opsReleaseKeys.has(`${rawDate}|${domain}|v${versionNum}`)) {
      continue;
    }

    let agentInfo = null;
    let agentSource = 'unknown';
    if (e.agent_key) {
      agentInfo = normalizeAgent(e.agent_key, directory, e.agent_label);
      agentSource = agentInfo.key === 'unknown' ? 'unknown' : 'recorded';
    } else if (e.source === 'dot') {
      const audited = matchAuditAgent(e.captured_at, ['record_site_release'], recentAudit, directory);
      if (audited && audited.key !== 'unknown') {
        agentInfo = audited;
        agentSource = 'audit';
      } else {
        agentInfo = normalizeAgent('dun', directory);
        agentSource = 'recorded';
      }
    } else if (e.source) {
      agentInfo = normalizeAgent(e.source, directory);
      agentSource = agentInfo.key === 'unknown' ? 'unknown' : 'recorded';
    }
    if (!agentInfo) agentInfo = { key: 'unknown', label: EXTRA_AGENT_LABELS.unknown };

    const title = cleanText(e.title || String(e.text || '').split('\n')[0] || '站点记录', 140);
    const detail = cleanText(e.summary || e.text || '', 1200);
    const taskMatch = hay.match(TASK_ID_RE);
    const executed = !UNEXECUTED_TITLE_RE.test(title);

    rawEvents.push({
      id: `entry:${e.id}`,
      date: rawDate,
      time: capParts?.date === rawDate ? (capParts.time || '') : '',
      at: capParts?.iso || `${rawDate}T00:00:00+08:00`,
      site: domain,
      siteLabel: catalog.byDomain.get(domain)?.label || e.project || domain,
      type: evType,
      title,
      detail,
      source: 'entry',
      sourceLabel: evType === 'release' ? '发版记录' : '工作记录',
      agentKey: agentInfo.key,
      agentLabel: agentInfo.label,
      agentSource,
      taskId: taskMatch ? taskMatch[1].toUpperCase() : null,
      releaseVersion: versionNum,
      result: 'done',
      executed,
      urls: [],
    });
  }

  // 5) 任务结单（data/tasks，仅 status === 'done'）
  for (const t of allTasks) {
    if (!t || t.status !== 'done') continue;
    const rawTs = t.done_at || t.reviewed_at || t.updated_at || t.created_at;
    const parts = toBjParts(rawTs);
    if (!parts) continue;
    const domain = catalog.resolveDomain(t.site_ref?.domain, t.project, `${t.title || ''}\n${(t.context || '').slice(0, 300)}`) || 'all';
    const agentInfo = taskPrimaryAgent(t, directory);
    const reviewerInfo = t.reviewed_by ? normalizeAgent(t.reviewed_by, directory) : null;
    const detailParts = [
      t.evidence ? cleanText(t.evidence, 600) : '',
      agentInfo.key !== 'unknown' ? `执行人：${agentInfo.label}` : '',
      reviewerInfo && reviewerInfo.key !== 'unknown' && reviewerInfo.key !== agentInfo.key ? `复核人：${reviewerInfo.label}` : '',
    ].filter(Boolean);

    rawEvents.push({
      id: `task:${t.id}`,
      date: parts.date,
      time: parts.time,
      at: parts.iso,
      site: domain,
      siteLabel: domain === 'all' ? '全站' : (catalog.byDomain.get(domain)?.label || t.project || domain),
      type: 'card',
      title: `${t.id} 结单：${cleanText(t.title, 110)}`,
      detail: detailParts.join(' · '),
      source: 'task',
      sourceLabel: '任务中心',
      agentKey: agentInfo.key,
      agentLabel: agentInfo.label,
      agentSource: agentInfo.source,
      taskId: t.id,
      releaseVersion: null,
      result: 'done',
      executed: true,
      urls: [],
    });
  }

  // 6) 本地外链库（data/backlinks.json）
  try {
    let blData = backlinks;
    if (!blData) {
      const blPath = path.join(dataDir, 'backlinks.json');
      if (fs.existsSync(blPath)) blData = JSON.parse(fs.readFileSync(blPath, 'utf8'));
    }
    const blRows = Array.isArray(blData?.paid) ? blData.paid : (Array.isArray(blData?.items) ? blData.items : []);
    for (const b of blRows) {
      if (b.status === 'cancelled' || b.deleted_at) continue;
      const parts = toBjParts(b.published_at || b.ordered_at || b.date || b.created_at);
      if (!parts) continue;
      const domain = catalog.resolveDomain(b.site || b.target, b.project);
      if (!domain) continue;
      const media = b.media || b.from || b.domain || '';
      const executed = b.status === 'published' || b.indexed === 'yes';
      rawEvents.push({
        id: `backlink:${b.id || `${domain}:${parts.date}:${media}`}`,
        date: parts.date,
        time: parts.time,
        at: parts.iso,
        site: domain,
        siteLabel: catalog.byDomain.get(domain)?.label || domain,
        type: 'backlink',
        title: cleanText(media ? `外链已上线：${media}` : '外链记录', 120),
        detail: cleanText([b.anchor ? `锚文本：${b.anchor}` : '', b.note || '', b.indexed ? `收录：${b.indexed}` : ''].filter(Boolean).join(' · '), 600),
        source: 'backlinks',
        sourceLabel: '外链库',
        agentKey: 'owner',
        agentLabel: '站长',
        agentSource: 'recorded',
        taskId: null,
        releaseVersion: null,
        result: executed ? 'done' : 'proposed',
        executed,
        urls: safeHttpsUrls([b.article_url, b.url].filter(Boolean)),
      });
    }
  } catch {}

  // 统一转为大白话展示字段（同时保留 rawTitle 和 detail 供展开查看）
  const humanized = rawEvents.map(humanizeEvent);

  // 按时间倒序排列
  humanized.sort((a, b) => String(b.date).localeCompare(String(a.date))
    || String(b.at || '').localeCompare(String(a.at || ''))
    || String(a.id).localeCompare(String(b.id)));

  const earliestDate = humanized.length ? humanized[humanized.length - 1].date : null;
  const monthRaw = humanized.filter((e) => e.date.startsWith(`${targetMonth}-`));
  const hiddenPendingCount = monthRaw.filter((e) => !e.executed).length;
  const monthAll = includePending ? monthRaw : monthRaw.filter((e) => e.executed);

  const siteCounts = new Map();
  const agentCounts = new Map();
  const typeCounts = Object.fromEntries(SITE_CALENDAR_TYPES.map((t) => [t.key, 0]));

  for (const e of monthAll) {
    typeCounts[e.type] = (typeCounts[e.type] || 0) + 1;
    if (e.site && e.site !== 'all') {
      siteCounts.set(e.site, (siteCounts.get(e.site) || 0) + 1);
    }
    const prev = agentCounts.get(e.agentKey) || { key: e.agentKey, label: e.agentLabel, count: 0 };
    prev.count += 1;
    agentCounts.set(e.agentKey, prev);
  }

  const siteSet = new Map();
  for (const info of catalog.byDomain.values()) {
    siteSet.set(info.domain, { domain: info.domain, label: info.label, count: siteCounts.get(info.domain) || 0 });
  }
  for (const [d, cnt] of siteCounts.entries()) {
    if (!siteSet.has(d)) siteSet.set(d, { domain: d, label: d, count: cnt });
  }
  const sites = [...siteSet.values()].sort((a, b) => b.count - a.count || a.domain.localeCompare(b.domain));
  const topSite = sites.find((s) => s.count > 0) || null;

  const agentMap = new Map();
  for (const info of directory.byKey.values()) {
    if (['huangdou', 'landun', 'antigravity', 'dun'].includes(info.key) || !info.builtin) {
      if (['codex', 'claude', 'master', 'system', 'unknown', 'owner'].includes(info.key)) continue;
      agentMap.set(info.key, {
        key: info.key,
        label: info.label,
        builtin: Boolean(info.builtin),
        count: agentCounts.get(info.key)?.count || 0,
      });
    }
  }
  for (const [k, row] of agentCounts.entries()) {
    if (!agentMap.has(k)) {
      agentMap.set(k, {
        key: k,
        label: row.label,
        builtin: ['huangdou', 'landun', 'antigravity', 'dun'].includes(k),
        count: row.count,
      });
    }
  }
  const agentOrder = { huangdou: 0, landun: 1, antigravity: 2, dun: 3, owner: 4, codex: 5, claude: 6, system: 80, master: 85, unknown: 99 };
  const agents = [...agentMap.values()].sort((a, b) => {
    const ao = agentOrder[a.key] ?? 20;
    const bo = agentOrder[b.key] ?? 20;
    return b.count - a.count || ao - bo || a.label.localeCompare(b.label, 'zh-CN');
  });
  const topAgent = agents.find((a) => a.count > 0 && a.key !== 'unknown' && a.key !== 'system')
    || agents.find((a) => a.count > 0)
    || null;

  const normSite = String(site || '').trim().toLowerCase();
  const normAgent = String(agent || '').trim().toLowerCase();
  const normType = String(type || '').trim().toLowerCase();
  const events = monthAll.filter((e) => {
    if (normSite && e.site !== normSite) return false;
    if (normAgent && e.agentKey !== normAgent) return false;
    if (normType && TYPE_KEYS.has(normType) && e.type !== normType) return false;
    return true;
  });

  return {
    status: 'ready',
    month: targetMonth,
    today,
    earliestDate,
    includePending: Boolean(includePending),
    hiddenPendingCount,
    dataNote: includePending
      ? '当前包含未执行/受阻与例行空跑记录（INF 台账最早自 2026-12-18 起）。'
      : `默认只显示已真实执行的动作（已自动隐藏本月 ${hiddenPendingCount} 条待执行/受阻/空跑记录；INF 台账最早自 2026-12-18 起）。`,
    totalCount: monthAll.length,
    filteredCount: events.length,
    typeCounts,
    sites,
    agents,
    topSite,
    topAgent,
    events,
  };
}

export async function loadSiteCalendar({ month, site, agent, type, includePending = false, refresh = false, index = null, env = effectiveWorkspaceEnv() } = {}) {
  try {
    await refreshGfsRegistry({ maxWait: refresh ? 3500 : 1200 });
  } catch {}
  return buildSiteCalendar({
    month,
    site,
    agent,
    type,
    includePending,
    env,
    index,
    gfsRegistry: currentGfsRegistry(),
  });
}
