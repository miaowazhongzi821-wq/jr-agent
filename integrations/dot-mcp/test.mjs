import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import crypto from 'node:crypto';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {fileURLToPath} from 'node:url';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';

test('IRMAA pilot: real calls, persistence, approval and site boundaries', async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'jr-irmaa-mcp-test-'));
  const token=crypto.randomBytes(36).toString('base64url');
  const sock=net.createServer();
  await new Promise((resolve,reject)=>{sock.once('error',reject);sock.listen(0,'127.0.0.1',resolve);});
  const {port}=sock.address();
  await new Promise(resolve=>sock.close(resolve));
  const endpoint=new URL('http://127.0.0.1:'+port+'/mcp');
  process.env.JOT_DATA=dir;
  process.env.JOT_AI='none';
  process.env.JOT_CONNECT_SYNC='0';
  const {createTask,approveTask,readTask,taskPath,readiness} = await import('../../src/tasks.mjs');
  const {addEntry,readEntry,Index} = await import('../../src/store.mjs');
  const {addProject} = await import('../../src/projects.mjs');
  addProject({name:'IRMAA Calc'});
  let child;
  const start=async(extraEnv={})=>{
    const cleanEnv={...process.env};
    for(const k of ['DOT_GFS_MCP_URL','DOT_GFS_READ_TOKEN','JOT_GSC_KEY','JOT_BING_KEY','JOT_BING_DB','JOT_GSC_DB','DOT_OPS_SITES_JSON','DOT_OPS_ALLOW_WRITE']) delete cleanEnv[k];
    child=spawn(process.execPath,[fileURLToPath(new URL('./server.mjs',import.meta.url))],{
      env:{...cleanEnv,...extraEnv,DOT_MCP_PORT:String(port),DOT_MCP_TOKEN:token},stdio:['ignore','ignore','pipe']
    });
    const ready=new Promise((resolve,reject)=>{
      child.stderr.on('data',b=>{if(b.toString().includes('pilot ready'))resolve();});
      child.once('error',reject);child.once('exit',code=>reject(new Error('Server exited '+code)));
    });
    let timer;
    try {await Promise.race([ready,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('Server not ready')),7000);})]);}
    finally {clearTimeout(timer);}
  };
  const stop=async()=>{if(!child || child.exitCode!==null || child.signalCode!==null)return; const event=once(child,'exit');child.kill();await event;};
  t.after(async()=>{await stop();await fs.rm(dir,{recursive:true,force:true});});

  const old=createTask({title:'已安排 1月19日 Google 收录复查',project:'IRMAA Calc',kind:'check',
    status:'open',due:'2030-03-03',done_when:'记录收录、展现与点击'}, {by:'我'});
  const other=createTask({title:'Other project private task',project:'Other',status:'open'});
  addEntry({text:'Other project private note',source:'dot',preset:{title:'private',summary:'must never leak',project:'Other',type:'记录'}});
  const otherBefore=await fs.readFile(taskPath(other.id));
  const startupClient=async()=>{
    const c=new Client({name:'jr-agent-pilot-smoke',version:'1.0.0'});
    await c.connect(new StreamableHTTPClientTransport(endpoint,{requestInit:{headers:{Authorization:'Bearer '+token}}}));
    t.after(()=>c.close());
    return c;
  };
  await start();
  let c=await startupClient();
  const call=(name,args)=>c.callTool({name,arguments:args});
  const v={site:'irmaacalc.xyz',version:7,release_date:'2030-03-01',changes:'试点示例发布',verified:'模拟验收通过；此条只写入测试数据。'};
  const names=(await c.listTools()).tools.map(x=>x.name).sort();
  assert.deepEqual(names,['approve_followup','list_alerts','list_gfs_portfolio','list_lesson_candidates','list_opportunities','list_ops_work','list_playbook','list_site_work','note_followup','propose_followup','propose_lesson','read_gfs_portfolio_site','read_site_series','read_site_snapshot','record_site_release','reject_followup','review_lesson','submit_growth']);

  await t.test('snapshot read returns unconfigured data sources without treating them as zero',async()=>{
    const input={site:'irmaacalc.xyz',start_date:'2026-11-18',end_date:'2026-12-15'};
    const rsp=await call('read_site_snapshot',input);
    assert.equal(rsp.isError,undefined);
    assert.deepEqual(Object.values(rsp.structuredContent.sources).map(s=>s.status),Array(4).fill('not_configured'));
    assert.deepEqual(rsp.structuredContent.analysis.opportunities,[]);
    const forbidden=await call('read_site_snapshot',{...input,site:'different.site'});
    assert.equal(forbidden.isError,true);
  });
  await t.test('anonymous/browser-origin requests are rejected, and no shell tool exists',async()=>{
    const base={method:'POST',headers:{'content-type':'application/json','accept':'application/json, text/event-stream'},body:'{}'};
    assert.equal((await fetch(endpoint,base)).status,401);
    assert.equal((await fetch(endpoint,{...base,headers:{...base.headers,authorization:'Bearer '+token,origin:'https://untrusted.example'}})).status,403);
    assert.ok(!names.some(n=>/delete|shell|deploy|finish/.test(n)));
    const wrong=await call('list_site_work',{site:'saversmatch.site'});assert.equal(wrong.isError,true);
    const injected=await call('record_site_release',{...v,status:'published',repo:'/tmp/test'});assert.equal(injected.isError,true);
  });
  let releaseId;
  await t.test('concurrent retries write one organized release and conflict does not overwrite',async()=>{
    const two=await Promise.all([call('record_site_release',v),call('record_site_release',v)]);
    assert.ok(two.every(a=>!a.isError),JSON.stringify(two));
    assert.equal(two[0].structuredContent.entry_id,two[1].structuredContent.entry_id);
    assert.deepEqual(two.map(a=>a.structuredContent.duplicate).sort(),[false,true]);
    releaseId=two[0].structuredContent.entry_id;
    const e=readEntry(releaseId);
    assert.equal(e.source,'dot');assert.equal(e.status,'organized');assert.equal(e.project,'IRMAA Calc');
    assert.equal((await call('record_site_release',{...v,changes:'different result'})).isError,true);
    const ix=new Index();ix.refresh();
    assert.equal(ix.all().filter(x=>x.project==='IRMAA Calc').length,1);
    assert.equal(ix.allTasks().length,2);
  });
  await t.test('note links the existing fixture task exactly once and leaves status alone',async()=>{
    const args={site:v.site,key:'fixture-existing-followup',task_id:old.id,
      release_entry_id:releaseId,note:'关联测试复查任务，不另设提醒。'};
    assert.equal((await call('note_followup',{...args,task_id:other.id})).isError,true);
    assert.equal((await call('note_followup',args)).structuredContent.duplicate,false);
    assert.equal((await call('note_followup',args)).structuredContent.duplicate,true);
    assert.equal((await call('note_followup',{...args,note:'change submitted note'})).isError,true);
    assert.deepEqual(readTask(old.id).sources,[releaseId]);
    assert.equal(readTask(old.id).status,'open');
    assert.equal(readTask(old.id).due,'2030-03-03');
    assert.deepEqual(await fs.readFile(taskPath(other.id)),otherBefore);
    const got=(await call('list_site_work',{site:v.site,limit:5})).structuredContent;
    assert.equal(got.entries.length,1);assert.equal(got.tasks.length,1);assert.ok(!JSON.stringify(got).includes('private'));
  });
  await t.test('new proposals remain pending and retry preserves approval and ID',async()=>{
    const q={site:v.site,key:'sample-not-for-real',title:'仅测试：待审批记录',detail:'这是临时数据，不会新增实际提醒。',acceptance:'双重提交返回同一张卡。'};
    const a=await call('propose_followup',q);
    assert.ok(!a.isError,JSON.stringify(a));const id=a.structuredContent.task.id;
    assert.equal(readTask(id).status,'proposed');assert.equal(readiness(readTask(id)).ready,false);
    assert.throws(() => approveTask(id, {by:'我'}));
    approveTask(id, {ownerAction:true});
    const b=await call('propose_followup',q);
    assert.equal(b.structuredContent.task.id,id);assert.equal(b.structuredContent.duplicate,true);
    assert.equal(readTask(id).status,'open');
    const changed=await call('propose_followup',{...q,detail:'Different text'});
    assert.equal(changed.isError,true);
  });
  await t.test('agent can approve/reject proposed followups: site check, reason, idempotent, approver recorded',async()=>{
    const q={site:v.site,key:'review-approve',title:'仅测试：agent 批准',detail:'临时数据。',acceptance:'批准后能领。'};
    const id=(await call('propose_followup',q)).structuredContent.task.id;
    assert.equal(readTask(id).status,'proposed');
    // 越站批不了；理由必填（schema 挡）；不许冒充“我”
    assert.equal((await call('approve_followup',{site:'saversmatch.site',task_id:id,key:'review-approve-1',reason:'跨站'})).isError,true);
    assert.equal((await call('approve_followup',{site:v.site,task_id:id,key:'review-approve-1'})).isError,true);
    assert.equal((await call('approve_followup',{site:v.site,task_id:id,key:'review-approve-1',reason:'冒充',by:'我'})).isError,true);
    assert.equal(readTask(id).status,'proposed');
    const a=await call('approve_followup',{site:v.site,task_id:id,key:'review-approve-1',reason:'常规运营项'});
    assert.ok(!a.isError,JSON.stringify(a));
    assert.equal(a.structuredContent.duplicate,false);
    assert.equal(a.structuredContent.task.status,'open');
    assert.equal(a.structuredContent.task.reviewed_by,'agent');
    assert.equal(a.structuredContent.task.review_reason,'常规运营项');
    assert.equal(readTask(id).review_decision,'approve');
    // 同 key 同内容重试幂等；同 key 不同理由报错；批过再打回报错
    const retry=await call('approve_followup',{site:v.site,task_id:id,key:'review-approve-1',reason:'常规运营项'});
    assert.equal(retry.structuredContent.duplicate,true);
    assert.equal((await call('approve_followup',{site:v.site,task_id:id,key:'review-approve-1',reason:'换个理由'})).isError,true);
    assert.equal((await call('reject_followup',{site:v.site,task_id:id,key:'review-reject-1',reason:'反悔'})).isError,true);
    assert.equal(readTask(id).status,'open');
    // 打回：记录打回人（by 可写 agent 名字），重试幂等，关掉后不能再批
    const q2={site:v.site,key:'review-reject',title:'仅测试：agent 打回',detail:'临时数据。',acceptance:'打回后关掉。'};
    const id2=(await call('propose_followup',q2)).structuredContent.task.id;
    const r=await call('reject_followup',{site:v.site,task_id:id2,key:'review-reject-2',reason:'和现有卡重复',by:'claude'});
    assert.ok(!r.isError,JSON.stringify(r));
    assert.equal(r.structuredContent.task.status,'dropped');
    assert.equal(r.structuredContent.task.reviewed_by,'claude');
    assert.equal((await call('reject_followup',{site:v.site,task_id:id2,key:'review-reject-2',reason:'和现有卡重复',by:'claude'})).structuredContent.duplicate,true);
    assert.equal((await call('approve_followup',{site:v.site,task_id:id2,key:'review-approve-2',reason:'改主意'})).isError,true);
    // 没等批的普通卡不能批
    assert.equal((await call('approve_followup',{site:v.site,task_id:old.id,key:'review-approve-3',reason:'本来就开着'})).isError,true);
  });
  await t.test('ops allowlist sites can propose followups and record proposed ops results',async()=>{
    await c.close();await stop();
    await start({DOT_OPS_ALLOW_WRITE:'1',DOT_OPS_SITES_JSON:JSON.stringify([
      {engineId:'eng_test1',siteId:'s_test1',domain:'saversmatch.site',label:"Saver's Match 2027 Calculator"},
      {engineId:'eng_test1',siteId:'s_test2',domain:'irmaacalc.xyz',label:'IRMAA Calc 2027'}])});
    c=await startupClient();
    const names2=(await c.listTools()).tools.map(x=>x.name);
    assert.ok(names2.includes('record_ops_result') && names2.includes('record_ops_release'));
    const q={site:'saversmatch.site',key:'loop-round1',title:'税季前补内容',detail:'GSC 28天曝光26点击0。',acceptance:'上线后28天有点击。'};
    const a=await call('propose_followup',q);
    assert.ok(!a.isError,JSON.stringify(a));
    assert.equal(readTask(a.structuredContent.task.id).project,"Saver's Match 2027 Calculator");
    assert.equal(readTask(a.structuredContent.task.id).status,'proposed');
    const b=await call('propose_followup',q);
    assert.equal(b.structuredContent.duplicate,true);
    assert.equal((await call('propose_followup',{...q,site:'not-allowed.example.com'})).isError,true);
    const rec=await call('record_ops_result',{engineId:'eng_test1',siteId:'s_test1',kind:'data',
      key:'loop-round1-diagnosis',title:'正循环第1轮诊断',summary:'最值得做：税季前补内容。',result:'proposed'});
    assert.ok(!rec.isError,JSON.stringify(rec));
    assert.equal(rec.structuredContent.entry.result,'proposed');
    const work=(await call('list_ops_work',{limit:5})).structuredContent;
    assert.equal(work.entries.length,1);
    const listed=(await call('list_site_work',{site:'saversmatch.site',limit:5})).structuredContent;
    assert.equal(listed.tasks.length,1);
  });
  await t.test('archive tools read any allowlisted site and list_ops_work carries alerts',async()=>{
    const {DatabaseSync}=await import('node:sqlite');
    await fs.mkdir(path.join(dir,'archive'),{recursive:true});
    const mk=(name,schema)=>{const db=new DatabaseSync(path.join(dir,'archive',name));db.exec(schema);return db;};
    const gsc=mk('gsc.sqlite',`create table site_daily(site text,date text,clicks integer,impressions integer,ctr real,position real,primary key(site,date));
      create table dim_daily(site text,date text,dim text,key text,clicks integer,impressions integer,ctr real,position real,primary key(site,date,dim,key));
      create table query_page_daily(site text,date text,query text,page text,clicks integer,impressions integer,ctr real,position real,primary key(site,date,query,page));
      create table site_meta(site text primary key,incomplete_date text,incomplete_hour text,hourly_at text,hourly_error text);`);
    const bing=mk('bing.sqlite',`create table site_daily(site text,date text,clicks integer,impressions integer,primary key(site,date));
      create table weekly(site text,dim text,week text,key text,clicks integer,impressions integer,position real,click_position real,primary key(site,dim,week,key));
      create table site_meta(site text primary key,bing_url text,fetched_at text,error text);`);
    const gfs=mk('gfs.sqlite',`create table site_daily(site text,date text,pv integer,uv integer,uv_clean integer,uv_all integer,sessions integer,primary key(site,date));
      create table site_meta(site text primary key,gfs_site_id text,engine_id text,fetched_at text,error text);`);
    const day=(from,n)=>new Date(Date.parse(from)+n*86400000).toISOString().slice(0,10);
    for(let i=0;i<28;i++){const d=day('2026-11-20',i);
      gsc.prepare('insert into site_daily values (?,?,?,?,?,?)').run('saversmatch.site',d,i<21?10:2,200,.05,12);
      bing.prepare('insert into site_daily values (?,?,?,?)').run('saversmatch.site',d,i<21?5:0,i<21?100:0);
      gfs.prepare('insert into site_daily values (?,?,?,?,?,?,?)').run('saversmatch.site',d,50,30,20,40,25);}
    gsc.prepare("insert into site_meta(site,incomplete_date) values ('saversmatch.site','2026-12-18')").run();
    gsc.prepare('insert into query_page_daily values (?,?,?,?,?,?,?,?)')
      .run('saversmatch.site','2026-12-01','savers match 2027','https://saversmatch.site/',0,120,0,9);
    bing.prepare("insert into site_meta values ('saversmatch.site','https://saversmatch.site/','2026-12-18T00:00:00Z',null)").run();
    gfs.prepare("insert into site_meta values ('saversmatch.site','s_test1','eng_test1','2026-12-18T00:00:00Z',null)").run();
    gsc.close();bing.close();gfs.close();
    const snap=(await call('read_site_snapshot',{site:'saversmatch.site',start_date:'2026-11-20',end_date:'2026-12-17'})).structuredContent;
    assert.deepEqual(Object.values(snap.sources).map(s=>s.status),Array(4).fill('ready'));
    assert.equal(snap.sources.pvuv.data.pv,28*50);
    assert.equal(snap.analysis.opportunities[0].query,'savers match 2027');
    const opps=(await call('list_opportunities',{days:28})).structuredContent;
    assert.ok(opps.opportunities.some(o=>o.site==='saversmatch.site'&&o.kind==='ctr'));
    const series=(await call('read_site_series',{site:'saversmatch.site',days:7})).structuredContent;
    assert.equal(series.rows.length,7);
    assert.equal(series.rows.at(-1).bing.impressions,0);
    const alerts=(await call('list_alerts',{})).structuredContent;
    assert.ok(alerts.alerts.some(a=>a.site==='saversmatch.site'&&a.type==='zero_impressions'&&a.source==='bing'),JSON.stringify(alerts));
    assert.ok(alerts.alerts.some(a=>a.site==='saversmatch.site'&&a.type==='clicks_drop_7d'&&a.source==='google'));
    const work=(await call('list_ops_work',{limit:5})).structuredContent;
    assert.ok(Array.isArray(work.alerts)&&work.alerts.length>0);
    assert.equal((await call('read_site_series',{site:'not-allowed.example.com'})).isError,true);
  });
  await t.test('after process restart, same published version still resolves to same ID',async()=>{
    await c.close();await stop();await start();c=await startupClient();
    const retry=await call('record_site_release',v);
    assert.equal(retry.structuredContent.entry_id,releaseId);assert.equal(retry.structuredContent.duplicate,true);
  });
  await t.test('lessons peer review: propose -> list_lesson_candidates -> reject self -> 1 peer confirm -> list_playbook',async()=>{
    const prop=await call('propose_lesson',{
      site:v.site,key:'mcp-peer-lesson-1',title:'只读排查不挂发布闸门',
      when:'创建只读 GEO 或收录排查任务时',
      action:'在验收标准中明确标出仅只读排查不改站',
      why:'避免误触发发布前评审闸门造成任务积压',
      source_url:'https://developers.google.com/search/docs/fundamentals/seo-starter-guide',
    });
    assert.ok(!prop.isError,JSON.stringify(prop));
    const lid=prop.structuredContent.id;
    assert.equal(prop.structuredContent.status,'candidate');
    const cands=(await call('list_lesson_candidates',{site:v.site})).structuredContent;
    assert.ok(cands.items.some(x=>x.id===lid));
    // 自审被拒（主令牌 by=主令牌）
    assert.equal((await call('review_lesson',{lesson_id:lid,action:'confirm',key:'rev-self',reason:'尝试自己审核自己'})).isError,true);
    // 冒充站长被拒
    assert.equal((await call('review_lesson',{lesson_id:lid,action:'confirm',key:'rev-owner',by:'我',reason:'冒充站长审核'})).isError,true);
    // 独立同伴 1 位确认即生效
    const ok=await call('review_lesson',{lesson_id:lid,action:'confirm',key:'rev-peer-1',by:'蓝墩儿',reason:'已核对官方文档，口径准确无误'});
    assert.ok(!ok.isError,JSON.stringify(ok));
    assert.equal(ok.structuredContent.status,'confirmed');
    assert.equal(ok.structuredContent.reviewed_by,'蓝墩儿');
    assert.equal(ok.structuredContent.duplicate,false);
    // 同 key 重试幂等
    const dup=await call('review_lesson',{lesson_id:lid,action:'confirm',key:'rev-peer-1',by:'蓝墩儿',reason:'已核对官方文档，口径准确无误'});
    assert.equal(dup.structuredContent.duplicate,true);
    // 立刻进入 Playbook
    const pb=(await call('list_playbook',{site:v.site})).structuredContent;
    assert.ok(pb.items.some(x=>x.id===lid && x.reviewed_by==='蓝墩儿'));
  });
});
