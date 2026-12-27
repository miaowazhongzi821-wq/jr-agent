// Windows workstation only. Never imported by the server or the remote scheduler.
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { DatabaseSync } from 'node:sqlite';
import { Writable } from 'node:stream';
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
  return 'v2:' + fingerprint(JSON.stringify(['jacob',status.appId,id]));
}

// Only fixed messages reach the log, never CLI diagnostics or suggested flags.
const alerts = {
  confirmation_required:'high-risk-write：jacob 机器人私信已绑定本人昨日成稿需明确确认，已停服。',
  permission_denied:'飞书授权或权限不足，已停服，请人工核查。',
  identity_mismatch:'飞书机器人、应用或本人身份不符，已停服。',
  cli_failure:'飞书调用异常，已停服，请人工核查。',
  mcp_denied:'日报服务拒绝授权，已停服。',
  mcp_failure:'日报服务地址或应答异常，已停服。',
  worker_failure:'本机设置或数据异常，已停服。',
};
function alert(reason,log) {
  log(`${reason}: ${alerts[reason]}`);
  return reason === 'confirmation_required' ? 10 : 1;
}
function stopReason(cause) {
  let detail = cause?.error;
  if (cause?.stderr) {
    try { detail = JSON.parse(cause.stderr)?.error; } catch { /* exit 10 alone is enough to stop */ }
  }
  if (Number(cause?.code) === 10 || (detail?.type === 'confirmation' && detail.subtype === 'confirmation_required')) return 'confirmation_required';
  if (cause?.identity && cause.identity !== 'bot') return 'identity_mismatch';
  if (['authentication','authorization','permission'].includes(detail?.type) ||
      ['missing_scope','missing_scopes','permission_denied','invalid_token'].includes(detail?.subtype) ||
      [401,403,99991679].includes(Number(detail?.code))) return 'permission_denied';
  if (cause?.killed || ['ETIMEDOUT','ECONNRESET','EAI_AGAIN','ENETUNREACH'].includes(cause?.code) ||
      ['network','timeout','rate_limit'].includes(detail?.type)) return null;
  return 'cli_failure';
}
async function checkedLark(store,invoke,recoveryReason=null) {
  if (store.haltReason() !== recoveryReason || recoveryReason === 'confirmation_required') return;
  try {
    const result = await invoke();
    if (result?.error || result?.code === 10 || (result?.identity && result.identity !== 'bot')) throw result;
    return result;
  } catch (cause) {
    const reason = stopReason(cause);
    if (!reason) throw Object.assign(Error('Temporary Lark failure'),{dailyFailure:'retry'});
    store.halt(reason);
  }
}

// Persist the reservation BEFORE spawning the CLI. A crash, missing receipt or
// expired Feishu idempotency window never makes an attempt eligible again.
export function openDeliveryStore(file) {
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA busy_timeout=3000; PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS owner (id INTEGER PRIMARY KEY CHECK(id=1), pin TEXT NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS halt (id INTEGER PRIMARY KEY CHECK(id=1), reason TEXT NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS deliveries (day TEXT PRIMARY KEY, message_id TEXT) STRICT;`);
  const pin = () => db.prepare('SELECT pin FROM owner WHERE id=1').get()?.pin;
  const verifiedPin = (status,proof) => {
    const hash = binding(status);
    if (!hash || status.appId !== proof?.appId || status.identities.user.openId !== proof?.openId) throw Error('Unverified identity');
    return hash; // Only IDs from the verified CLI form the pin, never the human input.
  };
  return {
    pair(status,proof) {
      db.prepare('INSERT INTO owner VALUES(1,?)').run(verifiedPin(status,proof));
    },
    recover(status,proof,reason) {
      // A manual recovery can neither authorize a high-risk write nor change
      // the bound identity or the outcome of any previous delivery.
      const result = db.prepare(`DELETE FROM halt WHERE reason=? AND reason!='confirmation_required'
        AND EXISTS(SELECT 1 FROM owner WHERE pin=?)`).run(reason,verifiedPin(status,proof));
      if (result.changes !== 1) throw Error('Recovery denied');
    },
    paired: () => pin()?.startsWith('v2:') ?? false,
    halt(reason) {
      db.prepare(`INSERT INTO halt VALUES(1,?) ON CONFLICT(id) DO UPDATE SET reason=excluded.reason
        WHERE excluded.reason='confirmation_required'`).run(reason);
    },
    haltReason() {
      const row = db.prepare('SELECT reason FROM halt WHERE id=1').get();
      return row ? (Object.hasOwn(alerts,row.reason) ? row.reason : 'cli_failure') : null;
    },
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
  if (store.haltReason()) return store.haltReason();
  if (time(now) < '09:00' || !isDailyReport(report) || report.day !== yesterday(now)) return 'blocked';
  if (!store.matches(recipient)) { store.halt('identity_mismatch'); return store.haltReason(); }
  const { day, text } = report;
  if (!store.claim(day)) return store.status(day);
  let timer;
  try {
    const response = await Promise.race([
      checkedLark(store,() => send({recipient:recipient.identities.user.openId, text, idempotencyKey:`inf-daily-${day}`})),
      new Promise(resolve => { timer = setTimeout(resolve, timeoutMs); }),
    ]);
    const id = response?.data?.message_id;
    if (response?.ok === true && !response.error && (response.identity === undefined || response.identity === 'bot') &&
        typeof id === 'string' && /^om_[a-zA-Z0-9_-]+$/.test(id)) store.sent(day,id);
  } catch { /* Cannot infer non-delivery from a process error. */ }
  finally { clearTimeout(timer); }
  return store.haltReason() ?? store.status(day);
}

// One caller, two non-overlapping phases. Only read_daily_digest supplies text.
export function createDailyWorker({store,run,env,fetchImpl,clock=()=>new Date(),preview=false,service=true}) {
  let syncedDay;
  const tick = async () => {
    if (store.haltReason()) return store.haltReason();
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
    const recipient = await checkedLark(store,() => run(authArgs));
    if (store.haltReason()) return store.haltReason();
    if (!store.matches(recipient)) { store.halt('identity_mismatch'); return store.haltReason(); }
    const checked = clock();
    if (day !== yesterday(checked) || time(checked) < '09:00') return 'blocked';
    const send = ({recipient,text,idempotencyKey}) => run(['--profile','jacob','im','+messages-send','--as','bot',
      '--user-id',recipient,'--idempotency-key',idempotencyKey,'--text','-','--json',...(preview ? ['--dry-run'] : [])],text);
    if (preview) {
      await checkedLark(store,() => send({recipient:recipient.identities.user.openId,text:report.text,idempotencyKey:`inf-daily-${day}`}));
      return store.haltReason() ?? 'preview';
    }
    return deliverDaily({report,recipient,send,store,now:checked});
  };
  return async () => {
    try { return await tick(); }
    catch (err) {
      if (err?.dailyFailure === 'retry') return 'unavailable';
      if (err?.dailyFailure === 'write_rejected' && time(clock()) >= '09:00') return 'sync_closed';
      store.halt(['mcp_denied','mcp_failure'].includes(err?.dailyFailure) ? err.dailyFailure : 'worker_failure');
      return store.haltReason();
    }
  };
}

// No shell or arbitrary recipient/file argument. Do not forward the MCP token
// to Lark, or expose subprocess output, credentials, IDs or report text in logs.
function runLark(args,input) {
  const cli = join(process.env.APPDATA,'npm','node_modules','@larksuite','cli','scripts','run.js');
  const env = Object.fromEntries(Object.entries(process.env).filter(([k])=>!/^(JOT_|DOT_)/i.test(k)));
  return new Promise((resolve,reject) => {
    let brokenPipe = false;
    const child = execFile(process.execPath,[cli,...args],{env,shell:false,windowsHide:true,timeout:30000},(err,out,stderr) => {
      if (err || brokenPipe) return reject({code:err?.code,killed:err?.killed,stderr});
      if (args.includes('--dry-run')) return resolve();
      try { resolve(JSON.parse(out)); } catch { reject(Error('Invalid receipt')); }
    });
    // Wait for exit status: an early EPIPE must not mask a confirmation gate.
    child.stdin.on('error',() => { brokenPipe = true; });
    child.stdin.end(input);
  });
}

export async function pairOwner({store,run,input=process.stdin,output=process.stdout,recover=false}) {
  const reason = store.haltReason();
  const permitted = recover ? store.paired() && reason && reason !== 'confirmation_required' : !store.paired() && !reason;
  if (!input.isTTY || !output.isTTY || !input.setRawMode || !permitted) throw Error('Manual pairing required');
  const status = await checkedLark(store,() => run(authArgs),reason);
  if (store.haltReason() !== reason) return;
  if (!binding(status) || (recover && !store.matches(status))) throw Error('Unverified identity');
  // Raw TTY prevents terminal echo; readline output goes to a sink, not stdout.
  const sink = new Writable({write(_chunk,_encoding,done) {done();}});
  const tty = createInterface({input,output:sink,terminal:true,historySize:0});
  const cancel = new AbortController();
  tty.on('SIGINT',() => cancel.abort());
  tty.on('close',() => cancel.abort());
  const ask = label => {
    if (!input.isRaw) throw Error('Secure input unavailable');
    output.write(`${label}（独立核对后输入，不回显）：\n`);
    return tty.question('',{signal:cancel.signal});
  };
  try {
    const appId = await ask('jacob 应用 App ID');
    const openId = await ask('本人在该应用下的 Open ID');
    if (recover) store.recover(status,{appId,openId},reason);
    else store.pair(status,{appId,openId});
  } finally { tty.close(); sink.destroy(); }
}

export async function runDeliveryLoop({tick,service,log=console.log,sleepImpl=sleep}) {
  let previous;
  do {
    const status = await tick().catch(() => 'worker_failure');
    if (Object.hasOwn(alerts,status)) return alert(status,log);
    if (status !== previous) log(status);
    previous = status;
    if (!service) return ['preview','sent'].includes(status) ? 0 : 1;
    await sleepImpl(60000 - Date.now() % 60000);
  } while (service);
}

async function main(args) {
  const [mode] = args;
  if (args.length !== 1 || !['--pair','--recover','--dry-run','--send-once','--service','--status'].includes(mode)) {
    console.log('Usage: node scripts/deliver-daily.mjs --pair | --recover | --dry-run | --send-once | --service | --status');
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
    const reason = store.haltReason(), recover = mode === '--recover';
    if (reason && (!recover || reason === 'confirmation_required')) { process.exitCode = alert(reason,console.error); return; }
    if (mode === '--pair' || recover) {
      await pairOwner({store,run:runLark,recover});
      if (store.haltReason()) process.exitCode = alert(store.haltReason(),console.error);
      else console.log(recover ? 'recovered' : 'paired');
      return;
    }
    if (!store.paired()) throw Error();
    if (mode === '--status') return console.log(store.status(yesterday()) ?? 'not_attempted');
    const service = mode === '--service';
    // A dedicated SQLite lock survives concurrent launches, not process exit.
    lock = new DatabaseSync(join(dir,'worker.sqlite'));
    lock.exec('BEGIN EXCLUSIVE');
    const tick = createDailyWorker({store,run:runLark,env:process.env,service,preview:mode === '--dry-run'});
    process.exitCode = await runDeliveryLoop({tick,service});
  } finally { lock?.close(); store.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch(() => { console.error('Daily worker unavailable. Check pairing, configuration and active instances.'); process.exitCode = 1; });
}
