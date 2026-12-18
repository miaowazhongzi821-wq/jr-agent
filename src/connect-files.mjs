// 接数据用到的几个位置：站点档案、密钥、归档、取数脚本，各从哪里读。
//
// 找的顺序都一样：
// 1. 环境变量明确指定的（JOT_SITES、JOT_GSC_DB、JOT_BING_DB、JOT_TRAFFIC_STATS、JOT_SITE_STATS、JOT_GA4_STATS、JOT_MAIL_DB），示例和测试靠这个换成假的
// 2. 本机原来就有的（~/.config 下自己维护的档案、归档、脚本），有就接着用，inf-agent 只读不改
// 3. inf-agent 自己的：“接数据”页填的密钥在 data/connect/，站点档案 data/sites.json，归档 data/archive/
//
// 测试和示例（JOT_DATA 或 JOT_AICODING 指到临时目录）不看第 2 步，第 3 步的文件不存在时当没有。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DATA, ROOT, dirs } from './config.mjs';

const home = os.homedir();

/** 测试、示例：不碰本机原来的档案和归档 */
export const testMode = () => Boolean(process.env.JOT_DATA || process.env.JOT_AICODING);

export const LEGACY = {
  sites: path.join(home, '.config', 'jingran', 'sites.json'),
  gsc: path.join(home, '.config', 'jingran', 'archive', 'gsc.sqlite'),
  bing: path.join(home, '.config', 'jingran', 'archive', 'bing.sqlite'),
  plausible: path.join(home, '.config', 'plausible', 'plausible-stats.mjs'),
  siteStats: path.join(home, '.config', 'supabase', 'site-stats.mjs'),
  ga4: path.join(home, '.config', 'ga4', 'ga4-stats.mjs'),
  mail: path.join(home, '.config', 'jingran', 'archive', 'mail.sqlite'), // 客服邮件归档（飞书、Zoho 的归档脚本写的）
};

export const OWN = {
  sites: path.join(DATA, 'sites.json'),
  gsc: path.join(DATA, 'archive', 'gsc.sqlite'),
  bing: path.join(DATA, 'archive', 'bing.sqlite'),
  gfs: path.join(DATA, 'archive', 'gfs.sqlite'),
  mail: path.join(DATA, 'archive', 'mail.sqlite'),
};

/** “接数据”页存的密钥，一个来源一个文件，只有自己能读（0600） */
export const CONNECT_DIR = path.join(DATA, 'connect');
export const KEYS = {
  plausible: path.join(CONNECT_DIR, 'plausible.json'),
  gsc: path.join(CONNECT_DIR, 'gsc-service-account.json'),
  bing: path.join(CONNECT_DIR, 'bing-api-key'),
  db: path.join(CONNECT_DIR, 'db.json'), // 业务库：一个站一个只读账号的连接
  dbCa: path.join(CONNECT_DIR, 'db-ca.pem'), // 业务库多信任的一张根证书（Supabase 的），没有就只认系统的
  mail: path.join(CONNECT_DIR, 'mail.json'), // 客服邮箱：IMAP 收信、SMTP 发信的服务器和应用专用密码
  ga4: path.join(CONNECT_DIR, 'ga4.json'), // GA4 的显式启用标记 { enabled: true }：光有 GSC 服务账号不算接了 GA4
};

/** 仓库里自带的取数脚本 */
export const CONNECTORS = {
  plausible: path.join(ROOT, 'connectors', 'plausible-stats.mjs'),
  gsc: path.join(ROOT, 'connectors', 'gsc-archive.mjs'),
  bing: path.join(ROOT, 'connectors', 'bing-archive.mjs'),
  gfs: path.join(ROOT, 'connectors', 'gfs-archive.mjs'),
  siteStats: path.join(ROOT, 'connectors', 'site-stats.mjs'),
  ga4: path.join(ROOT, 'connectors', 'ga4-stats.mjs'),
  mail: path.join(ROOT, 'connectors', 'mail-archive.mjs'),
};

export const exists = (p) => {
  try {
    return Boolean(p) && fs.existsSync(p);
  } catch {
    return false;
  }
};

/**
 * 用哪个文件、从哪来：from 是 env（环境变量指定）、legacy（本机原来的）、own（inf-agent 自己的）。
 * file 是 null 表示测试里还没有
 */
function pick(envName, legacy, own) {
  if (process.env[envName]) return { file: process.env[envName], from: 'env' };
  if (!testMode() && exists(legacy)) return { file: legacy, from: 'legacy' };
  return { file: testMode() && !exists(own) ? null : own, from: 'own' };
}

export const sitesSource = () => pick('JOT_SITES', LEGACY.sites, OWN.sites);
export const gscSource = () => pick('JOT_GSC_DB', LEGACY.gsc, OWN.gsc);
export const bingSource = () => pick('JOT_BING_DB', LEGACY.bing, OWN.bing);
export const gfsSource = () => ({ file: process.env.JOT_GFS_DB || OWN.gfs, from: 'own' });
export const mailSource = () => pick('JOT_MAIL_DB', LEGACY.mail, OWN.mail);

/** 访客统计的取数脚本：自带的那个要先在“接数据”页填了 Plausible 的密钥才算有 */
export function plausibleSource() {
  if (process.env.JOT_TRAFFIC_STATS) return { file: process.env.JOT_TRAFFIC_STATS, from: 'env' };
  if (!testMode() && exists(LEGACY.plausible)) return { file: LEGACY.plausible, from: 'legacy' };
  return { file: exists(KEYS.plausible) ? CONNECTORS.plausible : null, from: 'own' };
}

/** 业务库的连接（data/connect/db.json）里存了几个站：{ 站名: { domain, host, … } }，读不了就是空的 */
export function dbSites(file = process.env.JOT_DB_CONFIG || KEYS.db) {
  try {
    const all = JSON.parse(fs.readFileSync(file, 'utf8'));
    return all && typeof all === 'object' && !Array.isArray(all) ? all : {};
  } catch {
    return {};
  }
}

/** 业务库的取数脚本：自带的那个要先在“接数据”页接上至少一个站才算有 */
export function siteStatsSource() {
  if (process.env.JOT_SITE_STATS) return { file: process.env.JOT_SITE_STATS, from: 'env' };
  if (!testMode() && exists(LEGACY.siteStats)) return { file: LEGACY.siteStats, from: 'legacy' };
  return { file: Object.keys(dbSites()).length ? CONNECTORS.siteStats : null, from: 'own' };
}

const readJson = (file) => {
  try {
    const v = JSON.parse(fs.readFileSync(file, 'utf8'));
    return v && typeof v === 'object' ? v : null;
  } catch {
    return null;
  }
};

/**
 * Plausible 算不算已配置：环境变量/本机原来的脚本在，或在“接数据”页填了密钥。
 * 没配置时页面不放入口、不拉数、不报错（接数据页的可选区里还能展开接入）。
 */
export function plausibleConfigured() {
  const s = plausibleSource();
  if (s.from !== 'own') return exists(s.file);
  return Boolean(readJson(KEYS.plausible)?.api_key);
}

/** GA4 能用的服务账号在不在：GSC 的 OAuth 授权不覆盖 GA4，只有服务账号 JSON 才行 */
export function ga4ServiceAccount() {
  const k = readJson(process.env.JOT_GSC_KEY || KEYS.gsc);
  return k && k.type !== 'oauth' && typeof k.client_email === 'string' && k.client_email ? k : null;
}

/**
 * GA4 算不算已配置：必须显式启用过（data/connect/ga4.json 的 enabled，
 * 在接数据页点“启用并试一下”时写入），光有 GSC 密钥不算——不然只接了 GSC 的人
 * 导航、流量页、总览里全是 GA4 入口和读不到的报错。
 * 以前试通过（connect 状态里 ga4.test.ok）的老用户算已启用，不用再点一次；
 * 断开时会清掉那个状态，不会自己长回来。
 * 环境变量/本机原来的 GA4 脚本是显式配置，照旧算已配置。
 */
export function ga4Configured() {
  if (process.env.JOT_GA4_STATS) return exists(process.env.JOT_GA4_STATS);
  if (!testMode() && exists(LEGACY.ga4)) return true;
  if (!ga4ServiceAccount()) return false;
  if (readJson(KEYS.ga4)?.enabled === true) return true;
  return readJson(path.join(dirs.state, 'connect.json'))?.ga4?.test?.ok === true;
}

/** GA4 的取数脚本：自带的那个和 Google 搜索共用服务账号的 JSON，但要显式启用过才算有（见 ga4Configured） */
export function ga4Source() {
  if (process.env.JOT_GA4_STATS) return { file: process.env.JOT_GA4_STATS, from: 'env' };
  if (!testMode() && exists(LEGACY.ga4)) return { file: LEGACY.ga4, from: 'legacy' };
  return { file: ga4Configured() ? CONNECTORS.ga4 : null, from: 'own' };
}

/** 写成 ~/… 给人看 */
export const tilde = (p) => (p ? String(p).replace(home, '~') : p);
