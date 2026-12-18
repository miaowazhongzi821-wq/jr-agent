#!/usr/bin/env node
/**
 * GFS PVUV 本地归档（只读）
 *
 * GFS 引擎的访客数据（PV/UV）原来只实时读、只看 7/30 天总数，没法和 GSC 点击按日对齐拼漏斗。
 * 这里把每站每天的 PV/UV 存进本地 SQLite（仿 gsc/bing archive），总览/流量/项目页读归档。
 *
 * - 数据源：GFS 只读 MCP（integrations/dot-mcp/gfs-portfolio.mjs 的 readGfsPvuvDaily），
 *   接口只给区间汇总，逐日用单日区间查；站点 = GFS 清单里有域名的站
 * - 每次跑：补最近 BACKFILL_DAYS 天里还没存的（不含今天，今天还没过完），
 *   一次最多 MAX_CALLS 个站·天，新的先补；首次回补分几轮跑完，之后每天只补昨天
 * - inf-agent 开着时每 6 小时检查一次（src/connect.mjs 调度，启动 15 秒补跑），
 *   同一时间只跑一个（数据库旁边的 .lock 文件）
 * - 读不到的那天不写行（不填零），下次再补；站读不到记 site_meta.error
 *
 * 用法：
 *   node connectors/gfs-archive.mjs              补归档
 *   node connectors/gfs-archive.mjs --site example.com  只补一个站
 *   node connectors/gfs-archive.mjs --summary    看每个站存到哪天、多少行
 *   加 --json：最后一行输出一个 JSON 小结，过程写到 stderr（inf-agent 自己调用时用）
 *   --db 文件   归档（默认 JOT_GFS_DB，再默认 data/archive/gfs.sqlite）
 *
 * 表：
 *   site_daily  每天整站 PV/UV（site + date；uv 是过滤后访客，uv_all 含全部，uv_clean 干净访客）
 *   site_meta   每站：GFS site/engine id、上次拉的时间、报错
 *   runs        每次跑的记录和报错
 */
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { OWN } from '../src/connect-files.mjs';
import { cliOptions, openArchive, takeLock } from './lib.mjs';

export const dbFile = () => process.env.JOT_GFS_DB || OWN.gfs;
export const BACKFILL_DAYS = 90;
export const MAX_CALLS = 600;

export class GfsSyncError extends Error {}
const fail = (msg) => { throw new GfsSyncError(msg); };
const DAY = 86400_000;
export const dayStr = (ms) => new Date(ms).toISOString().slice(0, 10);
/** 要补的日子：昨天往前 days 天（UTC 日，和 GFS period 的日子口径一致） */
export function targetDates(now = Date.now(), days = BACKFILL_DAYS) {
  const today = Date.parse(`${dayStr(now)}T00:00:00Z`);
  return Array.from({ length: days }, (_, i) => dayStr(today - (i + 1) * DAY));
}

const SCHEMA = `
  pragma journal_mode = wal;
  create table if not exists site_daily (
    site text not null, engine_id text not null default '', date text not null,
    pv integer, uv integer, uv_clean integer, uv_all integer, sessions integer,
    primary key (site, engine_id, date)
  );
  create table if not exists site_meta (
    site text not null, gfs_site_id text, engine_id text not null default '', fetched_at text, error text,
    primary key (site, engine_id)
  );
  create table if not exists runs (
    id integer primary key, started_at text, finished_at text, sites integer, rows integer, error text
  );
`;

export async function openDb(file = dbFile()) {
  const db = await openArchive(file, SCHEMA, GfsSyncError);
  // 旧库迁移：site_daily/site_meta 原来只按域名，多引擎同域名会串；补 engine_id 并入主键
  const cols = db.prepare("select name from pragma_table_info('site_daily')").all().map(r => r.name);
  if (!cols.includes('engine_id')) {
    db.exec(`begin;
      alter table site_daily rename to site_daily_old;
      create table site_daily (site text not null, engine_id text not null default '', date text not null,
        pv integer, uv integer, uv_clean integer, uv_all integer, sessions integer,
        primary key (site, engine_id, date));
      insert or ignore into site_daily (site, engine_id, date, pv, uv, uv_clean, uv_all, sessions)
        select site, coalesce((select engine_id from site_meta m where m.site = site_daily_old.site), ''), date, pv, uv, uv_clean, uv_all, sessions from site_daily_old;
      drop table site_daily_old;
      alter table site_meta rename to site_meta_old;
      create table site_meta (site text not null, gfs_site_id text, engine_id text not null default '', fetched_at text, error text,
        primary key (site, engine_id));
      insert or ignore into site_meta select site, gfs_site_id, coalesce(engine_id, ''), fetched_at, error from site_meta_old;
      drop table site_meta_old;
      commit;`);
  }
  return db;
}

/**
 * 跑一次归档。deps.readDaily / deps.readInventory 测试时换假的。
 * 返回 { sites, rows, failed: [{site,error}], missing, pending }
 * pending：这轮没补完的站·天数（下轮接着补）
 */
export async function run({ db: file = dbFile(), site: onlySite, log = () => {}, now = Date.now(),
  days = BACKFILL_DAYS, maxCalls = MAX_CALLS, deps = {} } = {}) {
  const release = takeLock(file);
  if (!release) return { skipped: true, sites: 0, rows: 0, failed: [], missing: [], pending: 0 };
  let db;
  try {
    db = await openDb(file);
    const runRow = db.prepare('insert into runs (started_at) values (?)').run(new Date(now).toISOString());
    const finish = (sites, rows, error) => db.prepare(
      'update runs set finished_at = ?, sites = ?, rows = ?, error = ? where id = ?')
      .run(new Date().toISOString(), sites, rows, error, runRow.lastInsertRowid);
    const portfolio = (deps.readInventory && deps.readDaily) ? null
      : await import('../integrations/dot-mcp/gfs-portfolio.mjs');
    const inventory = deps.readInventory ? await deps.readInventory() : await portfolio.readGfsPortfolio();
    if (inventory.status === 'not_configured') { finish(0, 0, 'GFS 只读连接还没配置'); fail('GFS 只读连接还没配置'); }
    if (inventory.status === 'error') { finish(0, 0, 'GFS 清单读不到'); fail('GFS 清单读不到'); }
    let sites = (inventory.sites || []).filter((s) => s.domain);
    const only = onlySite ? String(onlySite).toLowerCase() : null;
    if (only) {
      sites = sites.filter((s) => s.domain === only);
      if (!sites.length) fail(`${only} 不在 GFS 清单里`);
    }
    const dates = targetDates(now, days);
    const have = new Set(db.prepare('select site, engine_id, date from site_daily where date >= ?')
      .all(dates[dates.length - 1]).map((r) => `${r.site}|${r.engine_id}|${r.date}`));
    // 新的日子先补：最近几天先齐，漏斗马上能对齐，老历史慢慢回补
    const jobs = [];
    for (const date of dates) for (const s of sites) {
      if (!have.has(`${s.domain}|${s.engineId}|${date}`)) jobs.push({ site: s, date });
    }
    const batch = jobs.slice(0, maxCalls);
    const pending = jobs.length - batch.length;
    const byDate = new Map();
    for (const j of batch) {
      if (!byDate.has(j.date)) byDate.set(j.date, []);
      byDate.get(j.date).push(j.site);
    }
    log(`${new Date(now).toISOString()}  ${sites.length} 个站，待补 ${jobs.length} 站·天，本轮 ${batch.length} → ${file}`);
    const readDaily = deps.readDaily || (({ sites: ss, dates: dd }) =>
      portfolio.readGfsPvuvDaily({ sites: ss, dates: dd }, { timeoutMs: 15 * 60_000 }));
    const domainOf = new Map(sites.map((s) => [`${s.engineId}/${s.id}`, s.domain]));
    const ins = db.prepare('insert or replace into site_daily values (?, ?, ?, ?, ?, ?, ?, ?)');
    const metaOk = db.prepare(`insert into site_meta (site, gfs_site_id, engine_id, fetched_at, error)
      values (?, ?, ?, ?, null) on conflict(site, engine_id) do update set gfs_site_id = excluded.gfs_site_id,
      engine_id = excluded.engine_id, fetched_at = excluded.fetched_at, error = null`);
    const metaErr = db.prepare(`insert into site_meta (site, gfs_site_id, engine_id, error)
      values (?, ?, ?, ?) on conflict(site, engine_id) do update set gfs_site_id = excluded.gfs_site_id,
      engine_id = excluded.engine_id, error = excluded.error`);
    const failedBySite = new Map();
    let rows = 0;
    for (const [date, daySites] of byDate) {
      const out = await readDaily({
        sites: daySites.map((s) => ({ id: s.id, engineId: s.engineId })), dates: [date],
      });
      if (out.status !== 'ready') { finish(0, rows, 'GFS PVUV 读不到'); fail('GFS PVUV 读不到'); }
      db.exec('begin');
      try {
        for (const r of out.rows) {
          const domain = domainOf.get(`${r.engineId}/${r.id}`);
          if (!domain) continue;
          if (r.status !== 'ready') { failedBySite.set(domain, r.reason || 'pvuv_read_failed'); continue; }
          ins.run(domain, r.engineId, r.date, r.pv, r.uv, r.uvClean, r.uvAll, r.sessions);
          rows++;
        }
        db.exec('commit');
      } catch (e) { db.exec('rollback'); throw e; }
    }
    for (const s of sites) {
      const err = failedBySite.get(s.domain);
      if (err) metaErr.run(s.domain, s.id, s.engineId, err);
      else metaOk.run(s.domain, s.id, s.engineId, new Date().toISOString());
    }
    const failed = [...failedBySite].map(([site, error]) => ({ site, error }));
    finish(sites.length - failed.length, rows, failed.length ? `${failed.length} 个站有日子没读到` : null);
    log(`  ✓ 写入 ${rows} 行${pending ? `，还差 ${pending} 站·天下轮补` : ''}${failed.length ? `，${failed.length} 个站有失败` : ''}`);
    return { sites: sites.length, rows, failed, missing: [], pending };
  } finally {
    db?.close();
    release();
  }
}

/** 每个站存到哪天、多少行 */
export async function summary(file = dbFile()) {
  if (!fs.existsSync(file)) return [];
  const db = await openDb(file);
  try {
    return db.prepare(`
      select site, engine_id, min(date) as first, max(date) as last, count(*) as days,
        sum(pv) as pv, sum(uv) as uv
      from site_daily group by site, engine_id order by uv desc`).all();
  } finally { db.close(); }
}

async function main() {
  const { opt, ...f } = cliOptions(process.argv.slice(2), ['summary', 'json', 'help']);
  const o = { ...f, db: opt('db'), site: opt('site') };
  if (o.help) {
    console.log('用法：gfs-archive.mjs [--site 域名] [--summary] [--json] [--db 文件]');
    return;
  }
  const log = o.json ? (s) => console.error(s) : (s) => console.log(s);
  const file = o.db || dbFile();
  if (o.summary) {
    const rows = await summary(file);
    if (o.json) console.log(JSON.stringify({ db: file, sites: rows }));
    else {
      console.table(rows);
      if (fs.existsSync(file)) console.log(`${file}  ${(fs.statSync(file).size / 1048576).toFixed(1)} MB`);
    }
    return;
  }
  const r = await run({ db: file, site: o.site, log });
  if (r.skipped) log('另一个归档正在跑，这次跳过');
  if (o.json) console.log(JSON.stringify(r));
  if (r.failed.length) process.exitCode = 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((e) => {
    console.error(String(e?.message || e).slice(0, 300));
    process.exitCode = 1;
  });
}
