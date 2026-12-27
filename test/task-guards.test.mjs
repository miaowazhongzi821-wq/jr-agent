import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
const root = mkdtempSync(path.join(os.tmpdir(), 'inf-guards-'));
process.env.JOT_DATA = root;
process.env.JOT_AI = 'none';
const T = await import('../src/tasks.mjs');
(await import('../src/config.mjs')).ensureDirs();
test.after(() => rmSync(root, { recursive:true, force:true }));
const now = new Date('2026-12-26T05:00:00Z');
const next = n => new Date(+now + n * 86400000);
const create = fields => T.createTask({ title:'核验样本', executor:'agent', assignee:'landun', proposed_by:'dun', review_policy:'release', ...fields }, { now });
const claim = (id, n = 0) => T.dispatchTask(id, 'claim', { actor:'landun', opKey:`claim-${n}`, now:next(n) }).dispatch.claim_id;
const report = (id, claimId, options = {}) => T.dispatchTask(id, 'complete', { actor:'landun', opKey:'report-0', claimId, evidence:'线上复查样本', now, ...options });
for (const state of ['proposed','manual','waiting','blocked','ready','claimed','maybe_done','paused','published']) {
  test(`受管卡 ${state}：整理与旧入口不能关单、清锁或改写证据`, () => {
    const { id } = create({ ...({ proposed:{status:'proposed'}, manual:{blocked_by:'owner'}, waiting:{wait_kind:'data', next_check_at:next(1).toISOString()}, blocked:{status:'blocked'}, published:{publish_required:true} })[state] });
    if (state === 'claimed') claim(id);
    if (state === 'maybe_done') report(id, claim(id));
    if (state === 'paused') for (let n=0;n<2;n++) {
      const out = report(id,claim(id,n),{ opKey:`submit-${n}`,now:next(n) });
      T.dispatchTask(id,'return',{ actor:out.dispatch.reviewer, opKey:`return-${n}`,reviewId:out.dispatch.review_id,reason:'缺少核验数据',now:next(n) });
    }
    if (state === 'published') {
      const a={ actor:'landun', evidence:'已验证版本一致',revision:'v23',now };
      const sub=T.dispatchTask(id,'submit_for_review',{ ...a,claimId:claim(id),opKey:'submit-pub' });
      a.reviewId=sub.dispatch.publish_review_id;
      T.dispatchTask(id,'approve_publish',{ ...a,actor:'dun',opKey:'approve-pub' });
      T.dispatchTask(id,'record_publish',{ ...a,opKey:'record-pub',claimId:claim(id,1),now:next(1) });
    }
    const before=T.readTask(id);
    for (const source of ['cli','web']) T.applyTasks({ id:'E-12345678',source,text:`${id} 已完成：不可信的样本说明` },[],{now});
    assert.deepEqual(T.readTask(id),before);
    for(const by of ['landun','我','codex']) {
      const opts={by,now,record:false,evidence:'不可信的样本说明'};
      assert.throws(()=>T.finishTask(id,opts));
      assert.throws(()=>T.reviewTask(id,opts));
      assert.throws(()=>T.confirmMaybe(id,opts));
      if(state !== 'ready') {
        assert.throws(()=>T.setTask(id,{status:'open'},opts));
        assert.throws(()=>T.reopenTask(id,opts));
      }
      if(state === 'claimed') assert.throws(()=>T.releaseTask(id,opts));
      if(before.maybe_done) assert.throws(()=>T.dismissMaybe(id,opts));
      assert.deepEqual(T.readTask(id),before);
    }
  });
}
test('延期只收未来时间，重放不计数，第三次停而不关',()=>{
  const {id}=create({});
  for(let n=0;n<3;n++) {
    const at=next(n);
    const args={ actor:'landun',opKey:`retry-${n}`,claimId:claim(id,n),waitKind:'data',nextCheckAt:next(n+1).toISOString(),now:at };
    for(const bad of [next(n-1),at]) assert.throws(()=>T.dispatchTask(id,'defer',{...args,nextCheckAt:bad.toISOString()}),/未来/);
    const out=T.dispatchTask(id,'defer',args);
    assert.equal(out.dispatch.state,n<2?'waiting_data':'blocked');
    assert.equal(T.dispatchTask(id,'defer',args).duplicate,true);
    assert.equal(T.readTask(id).defer_count,Math.min(2,n+1));
  }
  assert.throws(()=>claim(id,3));
});
test('同伴须已注册、有权且与执行和提案独立；失权后读写选择相同替补，无人则暂停',()=>{
  const reviewer='agent_aaaaaaaaaaaa';
  const {id}=create({reviewer,proposed_by:'antigravity'});
  const cid=claim(id);
  const active=new Set([reviewer,'dun','huangdou','antigravity']);
  const policy={ knownAgent:k=>active.has(k)||k==='landun', canReview:k=>active.has(k) };
  for(const bad of ['agent_111111111111','landun','antigravity','dun']) assert.throws(()=>report(id,cid,{...policy,reviewer:bad}));
  const r=report(id,cid,policy);
  assert.equal(r.dispatch.reviewer,reviewer);
  assert.ok(!r.dispatch.allowed_actions.includes('escalate'));
  const opts={...policy,actor:reviewer,reviewId:r.dispatch.review_id,opKey:'verdict-1',reason:'重新复核证据',evidence:'抽样证据一致',now};
  assert.throws(()=>T.dispatchTask(id,'escalate',opts));
  active.delete(reviewer);
  const read=()=>T.taskDispatch(T.readTask(id),{...policy,now});
  assert.equal(read().reviewer,'huangdou');
  assert.throws(()=>T.dispatchTask(id,'accept',opts));
  active.delete('huangdou');active.delete('dun');
  assert.equal(read().reviewer,null);
  assert.deepEqual(read().allowed_actions,[]);
  active.add('dun');
  assert.equal(T.dispatchTask(id,'accept',{...opts,actor:'dun'}).task.status,'done');
});
test('提案者不能作为交付验收人，未授权 AGY 无升级动作',()=>{
  const {id}=create({proposed_by:'huangdou'});
  const canReview=k=>k!=='antigravity';
  const r=report(id,claim(id),{canReview});
  assert.equal(r.dispatch.reviewer,'dun');
  assert.ok(!r.dispatch.allowed_actions.includes('escalate'));
  assert.throws(()=>T.dispatchTask(id,'escalate',{ canReview,actor:'dun',opKey:'escalate-review',reviewId:r.dispatch.review_id,reason:'需要复核样本',now }));
});

test('四方开工、交验版本和共享摘要说明一致，不从 UI 静态标签宣称在线或授权',async()=>{
  const {readFileSync}=await import('node:fs');
  const source=name=>readFileSync(new URL('../'+name,import.meta.url),'utf8');
  for(const file of ['AGENTS.md','docs/TASK-DISPATCH.md','docs/muse-a.md','docs/muse-b.md','integrations/dot-mcp/server.mjs']) {
    const guide=source(file);
    for(const term of ['my_turn','my_actions','actionable_only','shared_evidence','approve_publish','return_publish','record_publish',
      'review_id: task.publish_review_id','revision: task.publish_revision','review_id: task.review_id','lesson_feedback']) assert.ok(guide.includes(term),`${file}: ${term}`);
    assert.doesNotMatch(guide,/仍需人工确认关闭|交给 Antigravity 或我|三方轮询职责/);
  }
  const panel=source('public/inf-shell.js').split('class="inf-team-grid"')[1].split('inf-shell-private')[0];
  for(const name of ['黄豆儿','蓝墩儿','Antigravity','Dun']) assert.ok(panel.includes(name));
  assert.doesNotMatch(panel,/不能审批|已在线|已在岗|默认授予全部/);
  const managedBrief=T.briefTask(create({}),{byId:new Map()});
  assert.match(managedBrief,/my_turn.*my_actions/);
  assert.doesNotMatch(managedBrief,/task (?:claim|done) T-/);
});

async function webFixture(t,{loginEnabled=false,demo=false}={}) {
  const {spawn}=await import('node:child_process');
  const {once}=await import('node:events');
  const {createServer}=await import('node:net');
  const {sha512crypt}=await import('../src/auth.mjs');
    const s=createServer().listen(0,'127.0.0.1');
    await once(s,'listening');
    const {port}=s.address();
    s.close(); await once(s,'close');
    const origin=`http://127.0.0.1:${port}`;
    const env={PATH:process.env.PATH,SystemRoot:process.env.SystemRoot,HOME:root,USERPROFILE:root,JOT_PORT:String(port),JOT_DATA:root,
      JOT_AI:'none',JOT_CONNECT_SYNC:'0',JOT_KNOWN_SECRETS:'off',JOT_WORKSPACE_MODE:'gfs',JOT_AICODING:root,JOT_BUTLER:root,JOT_CODEX_HOME:root,JOT_CLAUDE_DIR:root};
    if(loginEnabled) env.JOT_ADMIN_PASSWORD_HASH=sha512crypt('fixture-only','$6$rounds=1000$fixture$');
    if(demo) env.JOT_DEMO='1';
    const child=spawn(process.execPath,['src/server.mjs'],{env,stdio:['ignore','pipe','pipe']});
    const close=async()=>{if(child.exitCode===null && child.signalCode===null){const stopped=once(child,'exit'); child.kill(); await stopped;}};
    t.after(close);
    await new Promise((resolve,reject)=>{
      child.stdout.on('data',buf=>{if(buf.toString().includes(`localhost:${port}`))resolve();});
      child.once('exit',()=>reject(Error('Fixture server exited')));
      child.once('error',reject);
    });
    const headers={origin,'content-type':'application/json'};
    const patch=(id,body)=>fetch(`${origin}/api/task/${id}`,{method:'PATCH',headers,body:JSON.stringify({by:'我',ownerAction:true,...body}),signal:AbortSignal.timeout(3000)});
    const get=path=>fetch(origin+'/api/'+path,{headers,signal:AbortSignal.timeout(3000)});
    const login=async()=>{
      const result=await fetch(`${origin}/api/auth/login`,{method:'POST',headers,body:JSON.stringify({user:'admin',password:'fixture-only'})});
      assert.equal(result.status,200);
      headers.cookie=result.headers.get('set-cookie').split(';')[0];
    };
    return {patch,get,login,close};
}

test('站长权限只来自启用登录后的有效会话，不信请求体；无登录模式仍可处理普通本地卡',{timeout:20000},async t=>{
  const protectedCard=create({status:'proposed',blocked_by:'owner'});
  const ordinary=T.createTask({title:'整理本地样本',executor:'agent'});
  const waiting=create({wait_kind:'reply',next_check_at:'2040-12-24T11:00:00+08:00'});
  for(const loginEnabled of [false,true]) {
    const {patch,login,close}=await webFixture(t,{loginEnabled});
    assert.equal((await patch(protectedCard.id,{approve:true})).status,loginEnabled?401:403);
    assert.equal(T.readTask(protectedCard.id).status,'proposed');
    if(!loginEnabled) {
      assert.equal((await patch(protectedCard.id,{fields:{blocked_by:null}})).status,403);
      assert.equal((await patch(protectedCard.id,{convert_to_peer:true})).status,403);
      assert.equal(T.readTask(protectedCard.id).blocked_by,'owner');
      const before=T.readTask(waiting.id);
      assert.equal((await patch(waiting.id,{reply:{evidence:'普通来信'}})).status,403);
      assert.equal((await patch(waiting.id,{fields:{wait_kind:'reply',next_check_at:'2041-01-01T11:00:00+08:00'}})).status,403);
      assert.deepEqual(T.readTask(waiting.id),before);
      assert.equal((await patch(ordinary.id,{done:true})).status,200);
      assert.equal(T.readTask(ordinary.id).status,'done');
    } else {
      await login();
      assert.equal((await patch(protectedCard.id,{approve:true,ownerAction:false})).status,200);
      assert.equal(T.readTask(protectedCard.id).status,'open');
    }
    await close();
  }
});

const assertWebTask=(row,id,{owner=false}={})=>{
  assert.equal(row?.id,id,'must find the actual linked task, not an empty projection');
  assert.ok(!('dispatch_ops' in row));
  assert.doesNotMatch(JSON.stringify(row),/dispatch_ops|claim_id|claim_digest|lesson_refs|site_request_id|shared_evidence|review_op|review_id|dot-op:|test-internal-|clm_[a-f0-9]{12}/);
  if(!owner)assert.doesNotMatch(JSON.stringify(row),/test-private-|"(?:context|log|evidence|repo|maybe_done|review_history|publish_review|readiness)":/);
};
for(const mode of ['local','demo','owner']) test(`任务 Web 投影 ${mode}：详情、条目、列表和写回均不携带内部回执`,{timeout:20000},async t=>{
  const {addEntry}=await import('../src/store.mjs');
  const owner=mode==='owner';
  const e=addEntry({text:`关联记录 ${mode}`,preset:{title:'关联记录',type:'记录'},now});
  const fields={sources:[e.id],due:'2026-12-26',context:'test-private-note\n\n[dot-op:test-internal-key:test-internal-marker]',
    done_when:'test-private-criteria',repo:'test-private-repo',site_ref:{domain:'example.org'},shared_evidence:[{samples:12,status:'verified'}]};
  const {id}=create(fields);
  const proposed=create({...fields,status:'proposed'});
  const local=T.createTask({title:'本地未托管',context:'本地工作详情',executor:'human'});
  const manual=T.createTask({title:'手工站点卡',executor:'human',site_ref:{domain:'example.org',siteId:'s_one'},site_request_id:'a'.repeat(32)});
  const lease=T.dispatchTask(id,'claim',{actor:'landun',opKey:'live-lease'}).dispatch.claim_id;
  T.updateTask(id,row=>{
    row.review_op='test-internal-review';
    row.dispatch_ops[0].delivery={grant:'test-internal-grant',feedback:[{reason:'test-internal-reason'}]};
    row.review_history=[{action:'return',review_id:'test-internal-history',reason:'test-private-criteria'}];
    row.publish_review={id:'test-internal-publish',stage:'returned',evidence:'test-private-evidence'};
  });
  const orig=T.readTask(id);
  assert.equal(orig.claim_id,lease);
  assert.ok(orig.dispatch_ops.length && orig.shared_evidence.length);
  const {get,login,patch}=await webFixture(t,{loginEnabled:mode!=='local',demo:mode==='demo'});
  const read=async path=>{const response=await get(path); assert.equal(response.status,200,path);return response.json();};
  if(owner) {
    for(const path of [`task/${id}`,`entry/${e.id}`,'day?date=2026-12-26','overview']) assert.equal((await get(path)).status,401,path);
    await login();
  }
  const detail=await read(`task/${id}`);
  assertWebTask(detail,id,{owner});
  if(owner){assert.match(detail.context,/test-private-note/);assert.equal(detail.done_when,fields.done_when);assert.ok(detail.readiness);}
  assert.equal((await read(`task/${local.id}`)).context,'本地工作详情');
  const hand=await read(`task/${manual.id}`);
  assert.equal(hand.site_ref.siteId,'s_one');assert.ok(!('site_request_id' in hand));
  const entry=await read(`entry/${e.id}`);
  const day=await read('day?date=2026-12-26');
  const lists=[entry.todos,day.entries.find(x=>x.id===e.id).todos,day.due,Object.values((await read('overview')).todos).flat()];
  for(const rows of lists)for(const taskId of [id,proposed.id]) assertWebTask(rows.find(x=>x.id===taskId),taskId,{owner});
  if(owner) {
    const edited=await patch(id,{fields:{title:'核验样本改名'}});
    assert.equal(edited.status,200);
    const updated=await edited.json();
    assertWebTask(updated,id,{owner});assert.equal(updated.title,'核验样本改名');
    const approved=await patch(proposed.id,{approve:true});
    assert.equal(approved.status,200);assertWebTask(await approved.json(),proposed.id,{owner});
  }
  const after=T.readTask(id);
  for(const key of ['claim_id','context','dispatch_ops','review_op','review_history','publish_review','shared_evidence']) assert.deepEqual(after[key],orig[key]);
});

for(const mode of ['local','demo','owner']) test(`托管交验记录 ${mode}：正文、标题、历史退回和通过后不从条目或列表外泄`,{timeout:20000},async t=>{
  const {addEntry,readEntry,updateEntry}=await import('../src/store.mjs');
  const owner=mode==='owner';
  const day='2030-01-08',at=new Date(day+'T04:00:00Z');
  const handwritten=addEntry({text:`手写正文 ${mode}`,preset:{title:'手写标题',type:'记录'},now:at});
  const ordinary=T.createTask({title:`本地验收 ${mode}`,executor:'agent'},{now:at});
  const localId=T.reviewTask(ordinary.id,{by:'codex',evidence:'本地交验照常可见',now:at}).maybe_done.entry_id;
  const ids=[],taskIds=[];
  for(const [action,verdict] of [['review',null],['complete','return'],['record_publish','accept']]) {
    const published=action==='record_publish';
    const {id}=create({title:`private-dispatch-title ${action} ${mode}`,sources:[handwritten.id],publish_required:published,due:day});
    const step=(action,opts={})=>T.dispatchTask(id,action,{actor:'landun',opKey:`op-${action}`,now:at,...opts});
    let claimId=step('claim').dispatch.claim_id;
    const pre={};
    if(published) {
      pre.revision='v77';
      pre.reviewId=step('submit_for_review',{claimId,...pre,evidence:'版本和回滚点已核对'}).dispatch.publish_review_id;
      step('approve_publish',{...pre,actor:'dun',evidence:'确认草稿版本'});
      claimId=step('claim',{opKey:'reclaim-after-publish'}).dispatch.claim_id;
    }
    const report=step(action,{...pre,claimId,evidence:`test-private-proof ${action}`});
    const entryId=report.task.maybe_done.entry_id;
    assert.ok(entryId);ids.push(entryId);taskIds.push(id);
    if(verdict) {
      step(verdict,{actor:report.dispatch.reviewer,reviewId:report.dispatch.review_id,reason:'需要独立补证',evidence:'检查结果符合预期'});
      const task=T.readTask(id);
      assert.ok(!task.maybe_done && task.sources.includes(entryId));
      // Simulate pre-marker data, then rename the card to ensure association is by id.
      updateEntry(entryId,{dispatch_review_task:undefined,...(verdict==='return'?{title:'已改名的交验记录'}:{})});
      T.updateTask(id,row=>{row.title=`已改名 ${action}`;});
    }
    assert.match(readEntry(entryId).text,/test-private-proof/);
  }
  const {get,login}=await webFixture(t,{loginEnabled:mode!=='local',demo:mode==='demo'});
  if(owner) {assert.equal((await get(`entry/${ids[0]}`)).status,401);await login();}
  const read=async path=>{
    const response=await get(path);assert.equal(response.status,200,path);
    const result=await response.json();
    const all=JSON.stringify(result);
    if(!owner) assert.doesNotMatch(all,/private-dispatch-title|test-private-proof/,path);
    assert.doesNotMatch(all,/dispatch_review_task|dispatch_ops|shared_evidence/,path);
    return result;
  };
  for(const id of ids) {
    const entry=await read(`entry/${id}`);assert.equal(entry.id,id);
    if(owner){assert.match(entry.text,/test-private-proof/);assert.equal(entry.title,readEntry(id).title);}
  }
  assert.equal((await read(`entry/${handwritten.id}`)).text,`手写正文 ${mode}`);
  assert.match((await read(`entry/${localId}`)).text,/本地交验照常可见/);
  for(const rows of [(await read(`day?date=${day}`)).entries,(await read('recent?limit=50')).entries,
    (await read('month?ym=2030-01')).days[day].entries,(await read('search')).entries]) {
    for(const id of ids)assert.ok(rows.some(r=>r.id===id),`missing entry ${id}`);
    assert.equal(rows.find(r=>r.id===handwritten.id).title,'手写标题');
  }
  await read('overview');await read('mention?q=private-dispatch-title');
  const calendar=await read('calendar?ym=2030-01');
  assert.ok(calendar.days[day].notes.some(note=>note.id===ids[0]));
  assert.equal(readEntry(ids[0]).dispatch_review_task,taskIds[0]);
});
