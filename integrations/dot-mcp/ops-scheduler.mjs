import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { readGfsPortfolioSite, readAudioOpsFunnel } from './gfs-portfolio.mjs';

const TZ = 'Asia/Shanghai';
const formatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: TZ, weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', hourCycle: 'h23',
});
const definitions = [
  ['data', '每日 GFS 流量读取', 'daily'],
  ['rank', '每日排名检查', 'daily', '排名检查待执行；需独立 GSC/Bing 来源。'],
  ['keyword', '每月关键词观察', 'monthly:first', '关键词观察待执行；先读最近 28 个结算日的搜索词×页面，再核对现有页面。'],
  ['competitor', '每周竞品检查', 'weekly:Mon', '竞品检查待执行；需人工核对对象及证据。'],
  ['backlink', '每周外链检查', 'weekly:Thu', '外链检查待执行；未创建、提交或联系任何外部站点。'],
];
const isEnabled = (env) => env.JOT_OPS_SCHEDULE === '1';
const identity = (s) => typeof s?.engineId === 'string' && typeof s?.siteId === 'string' &&
  /^eng_[A-Za-z0-9_-]{1,100}$/.test(s.engineId) && /^s_[A-Za-z0-9_-]{1,100}$/.test(s.siteId);

export function getOpsJobs(options = {}) {
  const now = options.now ?? new Date();
  const env = options.env ?? (options === process.env ? options : process.env);
  const p = Object.fromEntries(formatter.formatToParts(now).map(x => [x.type, x.value]));
  const localDate = `${p.year}-${p.month}-${p.day}`;
  return definitions.map(([kind, title, cadence, summary]) => {
    const enabled = isEnabled(env) && (kind !== 'keyword' || env.JOT_OPS_KEYWORD_WATCH === '1');
    const dayMatches = cadence === 'daily' || cadence === `weekly:${p.weekday}` ||
      (cadence === 'monthly:first' && p.day === '01');
    const due = enabled && dayMatches && Number(p.hour) >= 18;
    const schedule = ({ daily:'每天', 'weekly:Mon':'每周一', 'weekly:Thu':'每周四', 'monthly:first':'每月 1 日' })[cadence] + ' 18:00（北京时间）';
    return { kind, label: title, title, cadence, schedule, summary, timeZone: TZ, localTime: '18:00', localDate,
      enabled, due, state: !enabled ? 'disabled' : 'scheduled' };
  });
}

export const opsScheduleKey = ({ engineId, siteId, kind, localDate }) => {
  const key = `schedule:${engineId}:${siteId}:${kind}:${localDate}`;
  return key.length <= 120 ? key : `schedule:${kind}:${localDate}:${createHash('sha256').update(key).digest('hex')}`;
};

async function traffic(site, env, readSite, readAudio, now) {
  try {
    const d = await readSite({ id: site.siteId, engineId: site.engineId, env, period: '7d' });
    const totals = d?.pvuv;
    if (d?.status !== 'ready' || d?.site?.id !== site.siteId || d.site.engineId !== site.engineId || (site.domain && d.site.domain !== site.domain) ||
        totals?.status !== 'ready' || totals.period !== '7d') return null;
    const values = ['pv', 'uv', 'uvClean', 'sessions'].flatMap(k =>
      Number.isSafeInteger(totals[k]) && totals[k] >= 0 ? [`${k}=${totals[k]}`] : []);
    if (!values.length) return null;
    const overview = `GFS 最近7天：${values.join('、')}${totals.historyQualityNotice ? '。历史数据可能不完整。' : '。'}`;
    if (site.domain !== 'audiotomidionline.com') return overview;
    const f = await readAudio({engineId:site.engineId,siteId:site.siteId,env,now}).catch(()=>null);
    if (f?.status !== 'ready') return overview+'AudioToMIDI 试点漏斗未读到。';
    const label = 'MP3入口、选音频、转换成功、60秒下载发起';
    return overview+` ${f.window.start} 至 ${f.window.end} UTC，清洁流量同一顺序（${label}）：${f.counts.join('→')}。${f.organic ? '已归因自然流：'+f.organic.join('→')+'。' : '自然流未得到可验证分组。'}完整导出入口旁路：${f.fullExportOpened ?? '未知'}。${f.historyQualityNotice?'窗口有历史缺口，不用于归因。':''}下载发起不代表已保存，实际付款未核对。`;

  } catch {
    return null;
  }
}

export async function runOpsTick({
  now = new Date(), env = process.env, readSite = readGfsPortfolioSite, readAudio = readAudioOpsFunnel, record,
  sites, readState, clock = () => now,
} = {}) {
  const due = getOpsJobs({ now, env }).filter(job => job.due);
  const stats = { recorded: 0, skipped: 0, failed: 0, deferred: 0 };
  if (!due.length) return stats;
  const ledger = (record && sites && readState) ? null : await import('./ops-ledger.mjs');
  record ??= ledger.recordOpsEntry;
  sites ??= ledger.opsSites(env);
  readState ??= ledger.readOpsDashboard;
  const seen = new Set();
  let writes = 0, reads = 0;
  for (const site of sites.slice(0, 100)) {
    if (!identity(site)) continue;
    const { engineId, siteId } = site;
    const id = engineId + '/' + siteId;
    if (seen.has(id)) continue;
    seen.add(id);
    let state;
    try { state = await readState({ env, engineId, siteId, limit: 100 }); }
    catch { stats.failed++; continue; }
    if (state?.status !== 'ready' || !Array.isArray(state.entries)) { stats.failed++; continue; }
    for (const job of due) {
      const { kind, title, localDate } = job;
      const key = opsScheduleKey({ engineId, siteId, kind, localDate });
      if (state.entries.some(e => e.kind === kind && e.key === key)) { stats.skipped++; continue; }
      if (writes >= 24 || (kind === 'data' && reads >= 4) ||
          !getOpsJobs({ now: clock(), env }).some(j => j.kind === kind && j.due && j.localDate === localDate)) {
        stats.deferred++; continue;
      }
      writes++;
      const item = { engineId, siteId, kind, key, title, summary: job.summary, result: 'proposed' };
      if (kind === 'data') {
        reads++;
        const summary = await traffic(site, env, readSite, readAudio, now);
        item.result = summary ? 'done' : 'blocked';
        item.summary = summary ?? '未取得已验证的 GFS 近 7 天流量；未用零值替代。';
      }
      try {
        const out = await record(item, { env });
        if (out?.status !== 'ready') stats.failed++;
        else if (out.duplicate) stats.skipped++;
        else stats.recorded++;
      } catch { stats.failed++; }
    }
  }
  return stats;
}

async function main() {
  const stop = new AbortController();
  process.once('SIGTERM', () => stop.abort());
  process.once('SIGINT', () => stop.abort());
  if (!isEnabled(process.env)) {
    if (!process.argv.includes('--service')) return;
    console.log('Ops scheduler disabled.');
    while (!stop.signal.aborted) await sleep(60_000, undefined, {signal:stop.signal}).catch(()=>{});
    return;
  }
  while (!stop.signal.aborted) {
    try {
      const stats = await runOpsTick({ clock: () => new Date() });
      if (stats.recorded || stats.failed) console.log('Ops scheduler tick', JSON.stringify(stats));
    } catch {
      console.error('Ops scheduler tick failed');
    }
    await sleep(60_000, undefined, { signal: stop.signal }).catch(() => {});
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await main();
