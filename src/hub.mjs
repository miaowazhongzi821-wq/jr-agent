// 站点总表：#/site/<域名>。一个站的全景、订单、数据、访客、GA4、Google、Bing、作品，原样收进一页，每块先露第一屏，点开看全。
// 这里只回答“这个站接了哪几样”，要快（总表靠它排版），所以只看名单和本机归档，不读数：
// Plausible 名单、GA4 媒体资源名单（冷的时候要两三秒，等不及就算“不知道”，页面照样放这一块，让那一页自己说）、
// GSC 和 Bing 的本机归档、站点档案的业务库（stats）。各块的数由页面里嵌的那一页自己读。
import { hubSearchEvidence } from './connect.mjs';
import { createSiteTask } from './tasks.mjs';
import { registrySite } from './registry.mjs';
import { currentGfsRegistry, refreshGfsRegistry, selectGfsRegistryPair } from './gfs-site-registry.mjs';
import { listTrafficSites } from './traffic.mjs';
import { ga4Properties } from './ga4.mjs';
import { gscOverview } from './gsc.mjs';
import { bingOverview } from './bing.mjs';
import { domainProjects } from './projects.mjs';
import { siteTags, tagsLine } from './sitetags.mjs';
import { ga4Configured, plausibleConfigured } from './connect-files.mjs';

const GA4_WAIT = 1500;

/** 超时算“不知道”（undefined），出错算读不到（null） */
const within = (p, ms) => Promise.race([p.catch(() => null), new Promise((ok) => setTimeout(() => ok(undefined), ms))]);

/**
 * 各块接没接：true 接了，false 没接（why 写原因），null 不知道（页面照样放，让那一页自己说）。
 * 纯函数，方便测：traffic 是 Plausible 名单，ga4 是 ga4Properties() 的结果，gsc、bing 是各自 overview 的结果；
 * 读不到的传 null，还没读完的传 undefined
 */
export function hubParts({ domain, stats, traffic, ga4, gsc, bing, trafficConfigured = true, ga4Configured: ga4OnConfigured = true }) {
  const biz = stats ? { on: true } : { on: false, why: '站点档案里没写它的业务库（stats）' };
  const part = (on, why) => (on === null ? { on: null } : on ? { on: true } : { on: false, why });
  const has = (list, key = 'site') => (Array.isArray(list) ? list.some((x) => x?.[key] === domain) : null);
  const ga4On = ga4 === undefined || ga4 === null ? null
    : (ga4.properties || []).some((p) => p.site === domain || (p.domains || []).includes(domain));
  const bingOn = !bing?.available ? null : has(bing.sites);
  const bingWait = bing?.available && (bing.missing || []).some((x) => x.site === domain && x.waiting);
  return {
    orders: biz,
    data: biz,
    // 没配置的可选来源整块隐藏（hidden），不进“没接的”名单，也不拉数
    traffic: trafficConfigured ? part(traffic ? has(traffic, 'domain') : null, 'Plausible 里没有这个站') : { on: false, hidden: true },
    ga4: ga4OnConfigured ? part(ga4On, 'GA4 里没有这个站的媒体资源') : { on: false, hidden: true },
    gsc: part(gsc?.available ? has(gsc.sites) : null, 'GSC 归档里没有这个站（多半是只读账号没加进它的 GSC）'),
    bing: part(bingOn, bingWait ? 'Bing 已经接上，还在等第一批数' : 'Bing 归档里没有这个站'),
    works: biz,
  };
}

async function hubOps(gfs) {
  if (!gfs) return null;
  const report = await import('../integrations/dot-mcp/ops-ledger.mjs')
    .then(({readOpsDashboard}) => readOpsDashboard({ engineId:gfs.engineId, siteId:gfs.siteId, limit:50 }))
    .catch(() => null);
  if (report?.status !== 'ready') return null;
  const record = report.entries.find(e => e.kind === 'data' && ['done','blocked'].includes(e.result));
  return { registered: true, latestCollection: record ? { result: record.result, at: record.createdAt } : null };
}

export async function siteHub(raw, pair = null) {
  const cached = registrySite(raw);
  await refreshGfsRegistry({ maxWait: !pair && cached && !cached.gfsOnly ? 1800 : Infinity });
  const reg = registrySite(raw);
  if (pair) {
    const selected = selectGfsRegistryPair(currentGfsRegistry(), raw, pair);
    if (!selected) throw Object.assign(new Error('这个 GFS 站点不在当前已选且可读取的范围内。'), { status: 404 });
    if (reg?.gfs?.engineId !== pair.engineId || reg?.gfs?.siteId !== pair.siteId) {
      // Same-domain and alias conflicts keep a distinct GFS detail page,
      // without accidentally attaching settings and metrics owned by a manual row.
      const why = '此 GFS 站未按域名合并，避免混用同域名的其他站点数据。';
      const empty = { on: false, why };
      const { domain, gfs } = selected;
      const status = gfs.status === 'paused' ? 'paused' : gfs.domainReady && gfs.liveVersion ? 'live' : 'unpublished';
      return { domain, gfs, status, demo: process.env.JOT_DEMO === '1', site: null, project: null, aliases: [], tag_line: [],
        gfsOnly: true, gfsRemoteAmbiguous: true, ops: await hubOps(gfs),
        parts: Object.fromEntries(['pano', 'orders', 'data', 'traffic', 'ga4', 'gsc', 'bing', 'works'].map((k) => [k, empty])) };
    }
  }
  if (!reg) throw Object.assign(new Error(`站点档案里没有 ${raw}`), { status: 404 });
  const d = reg.domain;
  const trafficConfigured = plausibleConfigured();
  const ga4OnConfigured = ga4Configured();
  const [traffic, ga4, gsc, bing] = await Promise.all([
    trafficConfigured ? listTrafficSites().catch(() => null) : null,
    ga4OnConfigured ? within(ga4Properties(), GA4_WAIT) : null,
    gscOverview({ range: '7d', coverage: true }).catch(() => null),
    bingOverview({ range: '7d', coverage: true }).catch(() => null),
  ]);
  const tags = siteTags(reg);
  return {
    domain: d,
    demo: process.env.JOT_DEMO === '1',
    site: reg.stats || null,
    project: domainProjects([d])[d] || null,
    status: reg.status,
    aliases: reg.aliases,
    tag_line: tagsLine(tags),
    ...(reg.gfs ? { gfs: reg.gfs, gfsOnly: reg.gfsOnly === true } : {}),
    search: { gsc: hubSearchEvidence('gsc', d, gsc), bing: hubSearchEvidence('bing', d, bing) },
    ops: await hubOps(reg.gfs),
    parts: hubParts({ domain: d, stats: reg.stats, traffic, ga4, gsc, bing, trafficConfigured, ga4Configured: ga4OnConfigured }),
  };
}

export async function saveHubTask(input) {
  const bad = (message, status = 400) => Object.assign(new Error(message), { status });
  if (process.env.JOT_DEMO === '1') throw bad('示例里不能保存待办。', 409);
  const { domain, engineId, siteId, title, requestId } = input || {};
  if (typeof domain !== 'string' || !/^[a-z0-9.-]{1,253}$/i.test(domain) ||
      typeof title !== 'string' || !title.trim() || title.length > 180 || /[\x00-\x1f\x7f]/.test(title) ||
      typeof requestId !== 'string' || !/^[a-f0-9]{32}$/.test(requestId)) throw bad('请输入 1–180 字的待办。');
  const scoped = engineId != null || siteId != null;
  if (scoped && (typeof engineId !== 'string' || typeof siteId !== 'string' ||
      !/^eng_[A-Za-z0-9_-]{1,100}$/.test(engineId) || !/^s_[A-Za-z0-9_-]{1,100}$/.test(siteId))) {
    throw bad('站点身份不完整，请从项目重新进入。');
  }
  await refreshGfsRegistry({ maxWait: 1800 });
  const row = scoped ? selectGfsRegistryPair(currentGfsRegistry(), domain, { engineId, siteId }) : registrySite(domain);
  if (!row || (!scoped && row.gfs)) throw bad('站点身份未验证，请从项目重新进入。', 404);
  const site = scoped ? { domain: row.domain, engineId, siteId, engineLabel: row.gfs.engineLabel || engineId } :
    { domain: row.domain };
  return createSiteTask({ requestId, site, title: title.trim() });
}
