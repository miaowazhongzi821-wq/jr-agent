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
