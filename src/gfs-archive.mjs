// GFS PVUV 归档读取：connectors/gfs-archive.mjs 日采落库后，总览/流量页从这里读，
// 能和 GSC 点击按日对齐。归档还没有时返回 null，调用方回退实时读。无数据不填零。
import fs from 'node:fs';
import { gfsSource } from './connect-files.mjs';
import { loadSqlite } from '../connectors/lib.mjs';

async function open() {
  const { file } = gfsSource();
  if (!fs.existsSync(file)) return null;
  const Db = await loadSqlite();
  if (!Db) return null;
  try {
    return new Db(file, { readOnly: true });
  } catch {
    return null;
  }
}

const DAY = 86400_000;
const dayStr = (ms) => new Date(ms).toISOString().slice(0, 10);

/** 近 days 个完整日（到昨天）每站 PV/UV 合计 + 实际覆盖天数。归档空返回 null */
export async function gfsArchiveSums({ days = 7, now = Date.now() } = {}) {
  const db = await open();
  if (!db) return null;
  try {
    const end = dayStr(now - DAY);
    const start = dayStr(now - days * DAY);
    const rows = db.prepare(`
      select site, count(*) as covered, sum(pv) as pv, sum(uv) as uv,
        sum(uv_clean) as uv_clean, sum(sessions) as sessions, max(date) as last
      from site_daily where date >= ? and date <= ? group by site, engine_id`).all(start, end);
    if (!rows.length) return null;
    const prevRows = db.prepare(`
      select site, sum(pv) as pv, sum(uv) as uv from site_daily
      where date >= ? and date < ? group by site`).all(dayStr(now - 2 * days * DAY), start);
    const prev = Object.fromEntries(prevRows.map((r) => [r.site, { pv: r.pv || 0, uv: r.uv || 0 }]));
    const bySite = {};
    for (const r of rows) {
      const cur = bySite[r.site] ||= { site: r.site, covered: 0, pv: 0, uv: 0, uv_clean: 0, sessions: 0, last: r.last, engines: [] };
      cur.covered = Math.max(cur.covered, r.covered); cur.pv += r.pv || 0; cur.uv += r.uv || 0;
      cur.uv_clean += r.uv_clean || 0; cur.sessions += r.sessions || 0;
      if (r.last > cur.last) cur.last = r.last;
      cur.engines.push(r.engine_id);
    }
    return { start, end, days, rows: bySite, prev };
  } catch {
    return null;
  } finally {
    db.close();
  }
}

/** 一个站按日序列（拼漏斗用）：缺的日子就是没有行，不填零 */
export async function gfsArchiveDaily(site, { days = 28, now = Date.now(), engineId = null } = {}) {
  const db = await open();
  if (!db) return null;
  try {
    const end = dayStr(now - DAY);
    const start = dayStr(now - days * DAY);
    const rows = db.prepare(`
      select date, engine_id, sum(pv) as pv, sum(uv) as uv, sum(uv_clean) as uv_clean,
        sum(uv_all) as uv_all, sum(sessions) as sessions from site_daily
      where site = ? and date >= ? and date <= ? ${engineId ? 'and engine_id = ?' : ''}
      group by date, engine_id order by date`).all(...(engineId ? [site, start, end, engineId] : [site, start, end]));
    return { site, start, end, days, rows };
  } catch {
    return null;
  } finally {
    db.close();
  }
}
