// Windows workstation only. Never imported by the server or the remote scheduler.
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { fingerprint, yesterday } from '../src/daily-facts.mjs';
import { fetchDailyDigest, isDailyReport, syncDailyFacts } from './daily-client.mjs';

const authArgs = ['--profile','jacob','auth','status','--json','--verify'];
const time = now => new Date(+now + 8 * 3600000).toISOString().slice(11,16);
function binding(status) {
  const id = status?.identities?.user?.openId;
  if (status?.identity !== 'bot' || status.verified !== true || status.identities?.bot?.status !== 'ready' ||
      (status.ok !== undefined && status.ok !== true) || status.error ||
      typeof status.appId !== 'string' || !/^cli_[a-zA-Z0-9_-]+$/.test(status.appId) ||
      typeof id !== 'string' || !/^ou_[a-zA-Z0-9_-]+$/.test(id)) return null;
  return fingerprint(JSON.stringify(['jacob',status.appId,id]));
}

// Persist the reservation BEFORE spawning the CLI. A crash, missing receipt or
// expired Feishu idempotency window never makes an attempt eligible again.
export function openDeliveryStore(file) {
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA busy_timeout=3000; PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS owner (id INTEGER PRIMARY KEY CHECK(id=1), pin TEXT NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS deliveries (day TEXT PRIMARY KEY, message_id TEXT) STRICT;`);
  const pin = () => db.prepare('SELECT pin FROM owner WHERE id=1').get()?.pin;
  return {
    pair(status) {
      const hash = binding(status);
      if (!hash) throw Error('Unverified identity');
      db.prepare('INSERT INTO owner VALUES(1,?)').run(hash);
    },
    paired: () => Boolean(pin()),
    matches: status => { const hash = binding(status); return Boolean(hash) && pin() === hash; },
    status(day) {
      const row = db.prepare('SELECT message_id FROM deliveries WHERE day=?').get(day);
      return row ? (row.message_id ? 'sent' : 'pending') : null;
    },
    claim: day => db.prepare('INSERT OR IGNORE INTO deliveries(day) VALUES(?)').run(day).changes === 1,
    sent: (day,id) => db.prepare('UPDATE deliveries SET message_id=? WHERE day=? AND message_id IS NULL').run(id,day),
    close: () => db.close(),
  };
}

export async function deliverDaily({report,recipient,send,store,now=new Date(),timeoutMs=35000}) {
  if (time(now) < '09:00' || !isDailyReport(report) || report.day !== yesterday(now) || !store.matches(recipient)) return 'blocked';
  const { day, text } = report;
  if (!store.claim(day)) return store.status(day);
  let timer;
  try {
    const response = await Promise.race([
      send({recipient:recipient.identities.user.openId, text, idempotencyKey:`inf-daily-${day}`}),
      new Promise(resolve => { timer = setTimeout(resolve, timeoutMs); }),
    ]);
    const id = response?.data?.message_id;
    if (response?.ok === true && !response.error && (response.identity === undefined || response.identity === 'bot') &&
        typeof id === 'string' && /^om_[a-zA-Z0-9_-]+$/.test(id)) store.sent(day,id);
  } catch { /* Cannot infer non-delivery from a process error. */ }
  finally { clearTimeout(timer); }
  return store.status(day);
}

// One caller, two non-overlapping phases. Only read_daily_digest supplies text.
export function createDailyWorker({store,run,env,fetchImpl,clock=()=>new Date(),preview=false,service=true}) {
  let syncedDay;
  return async () => {
    const now = clock(), day = yesterday(now), local = time(now);
    if (!store.paired()) return 'blocked';
    if (local < '09:00') {
      if (!service || preview || local < '08:50' || syncedDay === day) return 'waiting';
      await syncDailyFacts({day,env,fetchImpl,seoRoot:env.JOT_DAILY_SEO_ROOT,
        domains:(env.JOT_DAILY_DOMAINS || '').split(',').map(v=>v.trim()).filter(Boolean),
        projects:JSON.parse(env.JOT_DAILY_PROJECT_PATHS || '{}')});
      syncedDay = day;
      return 'synced';
    }
    const existing = store.status(day);
    if (existing && !preview) return existing;
    const report = await fetchDailyDigest({day,env,fetchImpl});
    if (!report) return 'not_ready';
    const recipient = await run(authArgs);
    const checked = clock();
    if (!store.matches(recipient) || day !== yesterday(checked) || time(checked) < '09:00') return 'blocked';
    const send = ({recipient,text,idempotencyKey}) => run(['--profile','jacob','im','+messages-send','--as','bot',
      '--user-id',recipient,'--idempotency-key',idempotencyKey,'--text','-','--json',...(preview ? ['--dry-run'] : [])],text);
    if (preview) {
      await send({recipient:recipient.identities.user.openId,text:report.text,idempotencyKey:`inf-daily-${day}`});
      return 'preview';
    }
    return deliverDaily({report,recipient,send,store,now:checked});
  };
}

// No shell or arbitrary recipient/file argument. Do not forward the MCP token
// to Lark, or expose subprocess output, credentials, IDs or report text in logs.
function runLark(args,input) {
  const cli = join(process.env.APPDATA,'npm','node_modules','@larksuite','cli','scripts','run.js');
  const env = Object.fromEntries(Object.entries(process.env).filter(([k])=>!/^(JOT_|DOT_)/i.test(k)));
  return new Promise((resolve,reject) => {
    const child = execFile(process.execPath,[cli,...args],{env,shell:false,windowsHide:true,timeout:30000},(err,out) => {
      if (err) return reject(Error('Lark unavailable'));
      if (args.includes('--dry-run')) return resolve();
      try { resolve(JSON.parse(out)); } catch { reject(Error('Invalid receipt')); }
    });
    child.stdin.on('error',reject);
    child.stdin.end(input);
  });
}

async function pair(store) {
  if (!process.stdin.isTTY || !process.stdout.isTTY || store.paired()) throw Error('Manual pairing required');
  const status = await runLark(authArgs);
  if (!binding(status)) throw Error('Unverified identity');
  const tty = createInterface({input:process.stdin,output:process.stdout});
  try {
    const name = await tty.question('请先独立核对 jacob 应用与本人 Open ID。确认绑定后，输入本人的飞书全名：');
    if (!name.trim() || name !== status.identities.user.userName) throw Error('Wrong owner');
    store.pair(status);
    console.log('paired');
  } finally { tty.close(); }
}

async function main(args) {
  const [mode] = args;
  if (args.length !== 1 || !['--pair','--dry-run','--send-once','--service','--status'].includes(mode)) {
    console.log('Usage: node scripts/deliver-daily.mjs --pair | --dry-run | --send-once | --service | --status');
    return;
  }
  if (process.platform !== 'win32' || !isAbsolute(process.env.LOCALAPPDATA || '') || !isAbsolute(process.env.APPDATA || '')) throw Error();
  const dir = join(process.env.LOCALAPPDATA,'InfAgent','daily');
  const file = join(dir,'delivery.sqlite');
  if (mode === '--pair') mkdirSync(dir,{recursive:true});
  else if (!existsSync(file)) throw Error();
  const store = openDeliveryStore(file);
  let lock;
  try {
    if (mode === '--pair') return await pair(store);
    if (!store.paired()) throw Error();
    if (mode === '--status') return console.log(store.status(yesterday()) ?? 'not_attempted');
    const service = mode === '--service';
    // A dedicated SQLite lock survives concurrent launches, not process exit.
    lock = new DatabaseSync(join(dir,'worker.sqlite'));
    lock.exec('BEGIN EXCLUSIVE');
    const tick = createDailyWorker({store,run:runLark,env:process.env,service,preview:mode === '--dry-run'});
    let previous;
    do {
      const status = await tick().catch(() => 'unavailable');
      if (status !== previous) console.log(status);
      previous = status;
      if (!service) {
        if (!['preview','sent'].includes(status)) process.exitCode = 1;
        return;
      }
      await sleep(60000 - Date.now() % 60000);
    } while (service);
  } finally { lock?.close(); store.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch(() => { console.error('Daily worker unavailable. Check pairing, configuration and active instances.'); process.exitCode = 1; });
}
