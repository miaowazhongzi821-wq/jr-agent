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

test('站长权限只来自启用登录后的有效会话，不信请求体；无登录模式仍可处理普通本地卡',{timeout:20000},async t=>{
  const {spawn}=await import('node:child_process');
  const {once}=await import('node:events');
  const {createServer}=await import('node:net');
  const {sha512crypt}=await import('../src/auth.mjs');
  const protectedCard=create({status:'proposed',blocked_by:'owner'});
  const ordinary=T.createTask({title:'整理本地样本',executor:'agent'});
  const waiting=create({wait_kind:'reply',next_check_at:'2040-12-24T11:00:00+08:00'});
  for(const loginEnabled of [false,true]) {
    const s=createServer().listen(0,'127.0.0.1');
    await once(s,'listening');
    const {port}=s.address();
    s.close(); await once(s,'close');
    const origin=`http://127.0.0.1:${port}`;
    const env={PATH:process.env.PATH,SystemRoot:process.env.SystemRoot,HOME:root,USERPROFILE:root,JOT_PORT:String(port),JOT_DATA:root,
      JOT_AI:'none',JOT_CONNECT_SYNC:'0',JOT_KNOWN_SECRETS:'off',JOT_WORKSPACE_MODE:'gfs',JOT_AICODING:root,JOT_BUTLER:root,JOT_CODEX_HOME:root,JOT_CLAUDE_DIR:root};
    if(loginEnabled) env.JOT_ADMIN_PASSWORD_HASH=sha512crypt('fixture-only','$6$rounds=1000$fixture$');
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
      const login=await fetch(`${origin}/api/auth/login`,{method:'POST',headers,body:JSON.stringify({user:'admin',password:'fixture-only'})});
      assert.equal(login.status,200);
      headers.cookie=login.headers.get('set-cookie').split(';')[0];
      assert.equal((await patch(protectedCard.id,{approve:true,ownerAction:false})).status,200);
      assert.equal(T.readTask(protectedCard.id).status,'open');
    }
    await close();
  }
});
