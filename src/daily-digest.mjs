import { isAbsolute } from 'node:path';
import { effectiveWorkspaceEnv } from '../integrations/dot-mcp/workspace-settings.mjs';
import { opsSites, withDailyDb, dailyOpsRows } from '../integrations/dot-mcp/ops-ledger.mjs';
import { isValidAgentKey } from '../integrations/dot-mcp/mcp-policy.mjs';
import { batchHash, buildDigest, opsFacts, scopeHash, validDomain, validFact, validProject, yesterday } from './daily-facts.mjs';
export { buildDigest, digestCounts, opsFacts, yesterday } from './daily-facts.mjs';

const list = value => (value || '').split(',').map(s=>s.trim()).filter(Boolean);
const beijingTime = now => new Date(+now+8*3600000).toISOString().slice(11,16);
function configuration(env) {
  const sites=opsSites(env);
  if(!sites.length || !env.JOT_DATA || !isAbsolute(env.JOT_DATA)) return null;
  const domains=new Set([...sites.map(s=>s.domain), ...list(env.JOT_DAILY_DOMAINS)]);
  const projects=new Set(list(env.JOT_DAILY_PROJECTS));
  if(![...domains].every(validDomain) || ![...projects].every(validProject)) return null;
  return {sites,domains,projects,scope:scopeHash(domains,projects)};
}
const inScope = (v,c) => (v.kind==='git' ? c.projects : c.domains).has(v.site);
const requireValid = ok => { if (!ok) throw Error('Daily evidence unavailable or invalid.'); };
function transaction(env,fn) {
  return withDailyDb(env,true,db=>{
    db.exec(`BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS daily_batches (
        day TEXT NOT NULL, actor TEXT NOT NULL, batch TEXT NOT NULL, idx INTEGER NOT NULL,
        total INTEGER NOT NULL, coverage TEXT NOT NULL, scope TEXT NOT NULL, payload TEXT NOT NULL,
        PRIMARY KEY(day,actor,batch,idx)) STRICT;
      CREATE TABLE IF NOT EXISTS daily_upload_order (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, day TEXT NOT NULL, actor TEXT NOT NULL, batch TEXT NOT NULL,
        UNIQUE(day,actor,batch)) STRICT;
      CREATE TABLE IF NOT EXISTS daily_digest (
        day TEXT PRIMARY KEY, stage TEXT NOT NULL, text TEXT NOT NULL, coverage TEXT NOT NULL,
        refs TEXT NOT NULL, scope TEXT NOT NULL) STRICT;`);
    try {
      const result=fn(db);
      db.exec('COMMIT');
      return result;
    } catch(err) {db.exec('ROLLBACK'); throw err;}
  });
}

// Per-agent batches are idempotent and may arrive out of order. Never grant
// complete coverage for a partial transfer, even if its last chunk arrived.
export function recordDailyFacts(input,{actor,env=effectiveWorkspaceEnv(),now=new Date()}={}) {
  const config=configuration(env);
  const {day,batch,index,total,scope,coverage,facts,upload}=input;
  requireValid(config && isValidAgentKey(actor) && day===yesterday(now) && beijingTime(now)<'09:00' &&
    (upload===undefined || (typeof upload==='string' && /^[a-f0-9]{32}$/.test(upload))) &&
    [batch,scope].every(s=>typeof s==='string' && /^[a-f0-9]{64}$/.test(s)) && ['complete','partial'].includes(coverage) &&
    Number.isSafeInteger(index) && Number.isSafeInteger(total) && index>=0 && index<total && total<=512 &&
    Array.isArray(facts) && facts.length<=32 && (facts.length || total===1) && facts.every(v=>validFact(v,day) && inScope(v,config)));
  return transaction(env,db=>{
    requireValid(!db.prepare("SELECT 1 FROM daily_digest WHERE day=? AND stage='final'").get(day));
    // One sequence per upload, not per chunk. A late final chunk cannot
    // reactivate an earlier transfer. Original single-packet clients have no
    // upload id, so each complete, atomic submission is a new activation.
    if (!upload && total===1) db.prepare('DELETE FROM daily_upload_order WHERE day=? AND actor=? AND batch=?').run(day,actor,batch);
    db.prepare('INSERT OR IGNORE INTO daily_upload_order(day,actor,batch) VALUES(?,?,?)').run(day,actor,batch);
    const payload=JSON.stringify(facts);
    db.prepare('INSERT OR IGNORE INTO daily_batches VALUES(?,?,?,?,?,?,?,?)').run(day,actor,batch,index,total,coverage,scope,payload);
    const rows=db.prepare('SELECT * FROM daily_batches WHERE day=? AND actor=? AND batch=? ORDER BY idx').all(day,actor,batch);
    requireValid(rows.every(r=>r.total===total && r.coverage===coverage && r.scope===scope && (r.idx!==index || r.payload===payload)));
    const complete=rows.length===total;
    if(complete) requireValid(batchHash({day,scope,coverage,upload,facts:rows.flatMap(r=>JSON.parse(r.payload))})===batch);
    return {status:'ready',received:rows.length,complete};
  });
}

function aggregate(db,config,day,now) {
  const start = new Date(day+'T00:00:00+08:00').toISOString();
  // Also consider a receipt recorded this morning with an explicit time yesterday.
  const {entries,partial}=dailyOpsRows(db,config.sites,start,now.toISOString());
  const inf=opsFacts({day,sites:config.sites,entries});
  const facts=[...inf.facts];
  const batches=db.prepare(`SELECT b.actor,b.batch,b.total,b.scope,b.coverage,count(*) AS n
    FROM daily_batches b LEFT JOIN daily_upload_order o USING(day,actor,batch)
    WHERE b.day=? GROUP BY b.actor,b.batch ORDER BY o.seq DESC,min(b.rowid) DESC`).all(day);
  const used=new Set();
  let complete=!partial && inf.coverage==='complete' && batches.length>0 && config.projects.size>0;
  for(const b of batches) {
    if(used.has(b.actor)) continue;
    if(b.n!==b.total) {complete=false; continue;}
    used.add(b.actor);
    if(b.coverage!=='complete' || b.scope!==config.scope) complete=false;
    const rows=db.prepare('SELECT payload FROM daily_batches WHERE day=? AND actor=? AND batch=? ORDER BY idx').all(day,b.actor,b.batch);
    const kinds=new Set();
    for(const row of rows) for(const v of JSON.parse(row.payload)) {
      if(validFact(v,day) && inScope(v,config)) {facts.push(v);kinds.add(v.kind);} else complete=false;
    }
    if(!['submitted','live','release'].every(k=>kinds.has(k))) complete=false;
  }
  return buildDigest({day,facts,coverage:complete?'complete':'partial'});
}

export function runDigestTick({env=effectiveWorkspaceEnv(),now=new Date()}={}) {
  const time=beijingTime(now);
  if(time<'08:50') return {status:'early'};
  const config=configuration(env);
  if(!config) return {status:'not_configured'};
  const day=yesterday(now), stage=time<'09:00'?'draft':'final';
  return transaction(env,db=>{
    if(db.prepare("SELECT 1 FROM daily_digest WHERE day=? AND stage='final'").get(day)) return {status:'final',day};
    const result=aggregate(db,config,day,now);
    db.prepare(`INSERT INTO daily_digest VALUES(?,?,?,?,?,?) ON CONFLICT(day) DO UPDATE SET
      stage=excluded.stage,text=excluded.text,coverage=excluded.coverage,refs=excluded.refs,scope=excluded.scope
      WHERE daily_digest.stage='draft'`).run(day,stage,result.text,result.coverage,JSON.stringify(result.refs),config.scope);
    return {status:stage,day,coverage:result.coverage};
  });
}

export function readDailyDigest({env=effectiveWorkspaceEnv(),now=new Date()}={}) {
  if(beijingTime(now)<'09:00') return null;
  try {
    const config=configuration(env);
    if(!config) return null;
    const row=withDailyDb(env,false,db=>db.prepare("SELECT day,text FROM daily_digest WHERE day=? AND stage='final' AND scope=?")
      .get(yesterday(now),config.scope));
    return row ? {day:row.day,text:row.text} : null;
  } catch { return null; }
}
