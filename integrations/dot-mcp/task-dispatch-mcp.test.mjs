import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createMcpToken } from './mcp-tokens.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

function startMcpProcess(env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['server.mjs'], {
      cwd: HERE,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      reject(new Error(`MCP server did not emit ready banner within timeout; stderr=${stderr.slice(0, 300)}`));
    }, 8000);
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
      if (stderr.includes('IRMAA MCP loopback pilot ready.')) {
        clearTimeout(timer);
        resolve(child);
      }
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`MCP server exited early (${code}): ${stderr.slice(0, 300)}`));
    });
  });
}

async function connectClient(port, token) {
  const client = new Client({ name: 'task-dispatch-mcp-test', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  await client.connect(transport);
  return client;
}

test('task-dispatch multi-token SDK workflow (strict principal.id binding + coexists with keyword pool)', { skip: process.platform === 'win32' ? 'POSIX 0600 SQLite token store is verified on Linux CI' : false }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jot-dispatch-mcp-'));
  const masterToken = randomBytes(32).toString('base64url');
  const port = await freePort();
  const prevData = process.env.JOT_DATA;
  process.env.JOT_DATA = dir;

  t.after(() => {
    if (prevData === undefined) delete process.env.JOT_DATA;
    else process.env.JOT_DATA = prevData;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const { ensureDirs } = await import('../../src/config.mjs');
  const { addProject } = await import('../../src/projects.mjs');
  const { createTask } = await import('../../src/tasks.mjs');
  ensureDirs();
  addProject({ name: 'IRMAA Calc' });
  addProject({ name: 'Example Tool' });

  const { createLesson, readLesson, listLessons } = await import('../../src/lessons.mjs');
  const scopeLesson = createLesson({ title: '核查索引', when: '核查索引', do: '检查归档样本', status: 'confirmed', projects: ['example.com'] });
  const outsideLesson = createLesson({ title: '其他站经验', do: '其他站的证据', status: 'confirmed', projects: ['elsewhere.example'] });
  createLesson({ title: '未确认', do: '候选不可见', projects: ['example.com'] });
  const hdTask = createTask({
    title: '核查 example.com 索引',
    project: 'Example Tool',
    site_ref: { domain: 'example.com' },
    assignee: 'huangdou',
    wait_kind: 'none',
    done_when: '完成索引核查',
  });
  const ldProp = createTask({
    title: '待审批 example.com 外链',
    project: 'Example Tool',
    site_ref: { domain: 'example.com' },
    assignee: 'landun',
    status: 'proposed',
    done_when: '完成提交',
  });

  const hdTok = createMcpToken({ name: '黄豆儿', permission: 'contribute' }, { JOT_DATA: dir });
  const ldTok = createMcpToken({ name: '蓝墩儿', permission: 'write' }, { JOT_DATA: dir });
  const agContribTok = createMcpToken({ name: 'antigravity', permission: 'contribute' }, { JOT_DATA: dir });
  const dunTok = createMcpToken({ name: 'dun', permission: 'write' }, { JOT_DATA: dir });
  const readTok = createMcpToken({ name: 'reader', permission: 'read' }, { JOT_DATA: dir });
  const unmappedTok = createMcpToken({ name: 'huangdou', permission: 'write' }, { JOT_DATA: dir }); // 同名但未映射 UUID

  const actorMap = JSON.stringify({
    [hdTok.record.id]: 'huangdou',
    [ldTok.record.id]: 'landun',
    [agContribTok.record.id]: 'antigravity',
    [dunTok.record.id]: 'dun',
    [readTok.record.id]: 'huangdou',
  });

  const child = await startMcpProcess({
    JOT_DATA: dir,
    JOT_AI: 'none',
    JOT_CONNECT_SYNC: '0',
    DOT_MCP_PORT: String(port),
    DOT_MCP_TOKEN: masterToken,
    DOT_OPS_SITES_JSON: JSON.stringify([{ engineId: 'eng_test1', siteId: 's_test1', domain: 'example.com', label: 'Example Tool' }]),
    DOT_MCP_ACTOR_MAP: actorMap,
  });
  t.after(() => {
    try { child.kill('SIGTERM'); } catch {}
  });

  const cMaster = await connectClient(port, masterToken);
  const cHd = await connectClient(port, hdTok.token);
  const cLd = await connectClient(port, ldTok.token);
  const cAgContrib = await connectClient(port, agContribTok.token);
  const cDun = await connectClient(port, dunTok.token);
  const cRead = await connectClient(port, readTok.token);
  const cUnmapped = await connectClient(port, unmappedTok.token);
  t.after(async () => {
    await Promise.allSettled([cMaster.close(), cHd.close(), cLd.close(), cAgContrib.close(), cDun.close(), cRead.close(), cUnmapped.close()]);
  });

  const toolNames = async (c) => (await c.listTools()).tools.map((x) => x.name);
  const hdNames = await toolNames(cHd);
  const ldNames = await toolNames(cLd);
  assert.ok(hdNames.includes('dispatch_followup'));
  assert.ok(hdNames.includes('claim_keyword'));
  assert.ok(ldNames.includes('dispatch_followup'));
  assert.ok(ldNames.includes('claim_keyword'));

  // 主令牌、未映射同名令牌、dun、read 以及仅 contribute 的 antigravity 均不暴露 dispatch_followup
  for (const c of [cMaster, cUnmapped, cDun, cRead, cAgContrib]) {
    const names = await toolNames(c);
    assert.equal(names.includes('dispatch_followup'), false);
  }

  // 蓝墩儿不可冒名或领黄豆儿的卡
  const crossRes = await cLd.callTool({
    name: 'dispatch_followup',
    arguments: { site: 'example.com', task_id: hdTask.id, action: 'claim', op_key: 'ld-cross-1' },
  });
  assert.equal(crossRes.isError, true);

  const spoofRes = await cLd.callTool({
    name: 'dispatch_followup',
    arguments: { site: 'example.com', task_id: hdTask.id, action: 'claim', op_key: 'ld-spoof-1', actor: 'huangdou' },
  });
  assert.equal(spoofRes.isError, true);

  // 蓝墩儿不可审批指派给自己的卡
  const selfApprove = await cLd.callTool({
    name: 'approve_followup',
    arguments: { site: 'example.com', task_id: ldProp.id, key: 'ld-self-approve-1', reason: '想自批' },
  });
  assert.equal(selfApprove.isError, true);

  // 黄豆儿（contribute + mapped）正常领取并交验进 maybe_done
  const claimRes = await cHd.callTool({
    name: 'dispatch_followup',
    arguments: { site: 'example.com', task_id: hdTask.id, action: 'claim', op_key: 'hd-claim-1' },
  });
  assert.equal(claimRes.isError, undefined, JSON.stringify(claimRes));
  const claimId = claimRes.structuredContent.claim_id;
  assert.match(claimId, /^clm_[a-f0-9]{12}$/);
  assert.deepEqual(claimRes.structuredContent.playbook.map(x => x.id), [scopeLesson.id]);
  const held = await cHd.callTool({ name: 'list_ops_work', arguments: { my_turn: true, task_limit: 1 } });
  assert.equal(held.structuredContent.task_queue[0].id, hdTask.id);
  assert.ok(held.structuredContent.task_queue[0].my_actions.includes('complete'));
  assert.equal('claim_id' in held.structuredContent.task_queue[0], false);
  for (const reader of [cMaster, cUnmapped, cRead]) {
    const none = await reader.callTool({ name: 'list_ops_work', arguments: { my_turn: true } });
    assert.equal(none.structuredContent.tasks_total, 0);
  }

  // 列表不暴露 claim_id
  const opsList = await cHd.callTool({ name: 'list_ops_work', arguments: { assignee: 'huangdou' } });
  assert.equal(opsList.isError, undefined);
  assert.equal('claim_id' in opsList.structuredContent.task_queue[0], false);

  const revRes = await cHd.callTool({
    name: 'dispatch_followup',
    arguments: { site: 'example.com', task_id: hdTask.id, action: 'review', op_key: 'hd-rev-1', claim_id: claimId, evidence: '已完成索引核查，待站长验收' },
  });
  assert.equal(revRes.isError, undefined, JSON.stringify(revRes));
  assert.equal(revRes.structuredContent.task.dispatch_state, 'maybe_done');
  assert.equal(revRes.structuredContent.claim_id, null);

  // 蓝墩儿自提指定给黄豆儿的卡，蓝墩儿不可自批，黄豆儿亦不可审批指派给自己的卡
  const ldPropForHd = await cLd.callTool({
    name: 'propose_followup',
    arguments: {
      site: 'example.com',
      key: 'ld-propose-hd-1',
      title: '建议核查 example.com 收录',
      detail: '核查新页收录状态',
      acceptance: '完成核查',
      assignee: 'huangdou',
    },
  });
  assert.equal(ldPropForHd.isError, undefined, JSON.stringify(ldPropForHd));
  const propTaskId = ldPropForHd.structuredContent.task.id;
  const selfPropApprove = await cLd.callTool({
    name: 'approve_followup',
    arguments: { site: 'example.com', task_id: propTaskId, key: 'ld-self-prop-1', reason: '想批自己提的卡' },
  });
  assert.equal(selfPropApprove.isError, true);

  // Dun 通过 URL 托管模式与自定义 Agent 完整提案、领取、交验与防自批
  const { createMcpAgent } = await import('./mcp-tokens.mjs');
  const customAgent = createMcpAgent({ label: '执行助手', roleSummary: '站群执行' }, { JOT_DATA: dir });
  const dunManagedTok = createMcpToken({
    name: 'Dun 任务令牌',
    agentKey: 'dun',
    transport: 'url',
    capabilities: ['tasks.read', 'tasks.propose', 'tasks.claim', 'tasks.report'],
  }, { JOT_DATA: dir });
  const customTok = createMcpToken({
    name: '执行助手令牌',
    agentKey: customAgent.key,
    transport: 'bearer',
    capabilities: ['tasks.read', 'tasks.propose', 'tasks.claim', 'tasks.report', 'tasks.approve'],
  }, { JOT_DATA: dir });

  const cDunManaged = new Client({ name: 'dun-dispatch', version: '1.0.0' });
  await cDunManaged.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp?token=${dunManagedTok.token}`)));

  const cCustom = new Client({ name: 'custom-dispatch', version: '1.0.0' });
  await cCustom.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${customTok.token}` } },
  }));
  t.after(async () => {
    await Promise.allSettled([cDunManaged.close(), cCustom.close()]);
  });

  // 自定义 Agent 提议指派给 Dun 的任务
  const propForDun = await cCustom.callTool({
    name: 'propose_followup',
    arguments: {
      site: 'example.com',
      key: 'custom-for-dun-1',
      title: '请 Dun 跟进 example.com',
      detail: '补充调研与分析',
      acceptance: '交验报告',
      assignee: 'dun',
    },
  });
  assert.equal(propForDun.isError, undefined, JSON.stringify(propForDun));
  const dunTaskId = propForDun.structuredContent.task.id;

  // 自定义 Agent 不能审批自己提议的卡
  const customSelfApprove = await cCustom.callTool({
    name: 'approve_followup',
    arguments: { site: 'example.com', task_id: dunTaskId, key: 'self-app-1', reason: '不能自批' },
  });
  assert.equal(customSelfApprove.isError, true);

  // 蓝墩儿（write 权限，且非提议人非被指派人）审批通过，Dun 才可领取
  const ldApprove = await cLd.callTool({
    name: 'approve_followup',
    arguments: { site: 'example.com', task_id: dunTaskId, key: 'ld-app-dun-1', reason: '非本人提议且非指派，同意执行' },
  });
  assert.equal(ldApprove.isError, undefined, JSON.stringify(ldApprove));

  // 自定义 Agent 不可代领指派给 Dun 的任务
  const stealClaim = await cCustom.callTool({
    name: 'dispatch_followup',
    arguments: { site: 'example.com', task_id: dunTaskId, action: 'claim', op_key: 'steal-1' },
  });
  assert.equal(stealClaim.isError, true);

  // Dun 通过 URL 模式领取并提交验收
  const dunClaim = await cDunManaged.callTool({
    name: 'dispatch_followup',
    arguments: { site: 'example.com', task_id: dunTaskId, action: 'claim', op_key: 'dun-clm-1' },
  });
  assert.equal(dunClaim.isError, undefined, JSON.stringify(dunClaim));
  assert.equal('playbook' in dunClaim.structuredContent, false);
  const mine = await cDunManaged.callTool({ name: 'list_site_work', arguments: { site: 'example.com', my_turn: true, limit: 1 } });
  assert.deepEqual(mine.structuredContent.tasks.map(t => t.id), [dunTaskId]);
  const dunCid = dunClaim.structuredContent.claim_id;
  const dunReview = await cDunManaged.callTool({
    name: 'dispatch_followup',
    arguments: { site: 'example.com', task_id: dunTaskId, action: 'review', op_key: 'dun-rev-1', claim_id: dunCid, evidence: '已完成 Dun 任务交验' },
  });
  assert.equal(dunReview.isError, undefined, JSON.stringify(dunReview));
  assert.equal(dunReview.structuredContent.task.dispatch_state, 'maybe_done');

  // 反向：Dun 提议指派给自定义 Agent，第三方审批后，自定义 Agent 领取、幂等复领、错误 claim_id 拒绝、交验 maybe_done
  const propForCustom = await cDunManaged.callTool({
    name: 'propose_followup',
    arguments: {
      site: 'example.com',
      key: 'dun-for-custom-1',
      title: '请执行助手处理 example.com',
      detail: '修复页面问题',
      acceptance: '完成验收',
      assignee: customAgent.key,
    },
  });
  assert.equal(propForCustom.isError, undefined, JSON.stringify(propForCustom));
  const customTaskId = propForCustom.structuredContent.task.id;

  const customSelfApp2 = await cCustom.callTool({
    name: 'approve_followup',
    arguments: { site: 'example.com', task_id: customTaskId, key: 'cust-self-app-2', reason: '不能自批指派给自己的卡' },
  });
  assert.equal(customSelfApp2.isError, true);

  const ldApprove2 = await cLd.callTool({
    name: 'approve_followup',
    arguments: { site: 'example.com', task_id: customTaskId, key: 'ld-app-cust-1', reason: '第三方审批通过' },
  });
  assert.equal(ldApprove2.isError, undefined, JSON.stringify(ldApprove2));

  const customClaim = await cCustom.callTool({
    name: 'dispatch_followup',
    arguments: { site: 'example.com', task_id: customTaskId, action: 'claim', op_key: 'cust-clm-1' },
  });
  assert.equal(customClaim.isError, undefined, JSON.stringify(customClaim));
  const customCid = customClaim.structuredContent.claim_id;

  // 幂等复领返回同一 claim_id
  const customReclaim = await cCustom.callTool({
    name: 'dispatch_followup',
    arguments: { site: 'example.com', task_id: customTaskId, action: 'claim', op_key: 'cust-clm-1' },
  });
  assert.equal(customReclaim.isError, undefined);
  assert.equal(customReclaim.structuredContent.claim_id, customCid);

  // 错误 claim_id 交验被拒
  const badCidRev = await cCustom.callTool({
    name: 'dispatch_followup',
    arguments: { site: 'example.com', task_id: customTaskId, action: 'review', op_key: 'cust-bad-rev', claim_id: 'clm_000000000000', evidence: 'wrong' },
  });
  assert.equal(badCidRev.isError, true);

  // 正确 claim_id 交验进 maybe_done
  const customRev = await cCustom.callTool({
    name: 'dispatch_followup',
    arguments: { site: 'example.com', task_id: customTaskId, action: 'review', op_key: 'cust-rev-1', claim_id: customCid, evidence: '自定义 Agent 已完成交验' },
  });
  assert.equal(customRev.isError, undefined, JSON.stringify(customRev));
  assert.equal(customRev.structuredContent.task.dispatch_state, 'maybe_done');

  // 托管审批拒绝无明确来源（缺少 proposed_by）的待审任务
  const noProposerTask = createTask({
    title: '无来源待审任务',
    project: 'Example Tool',
    site_ref: { domain: 'example.com' },
    assignee: 'dun',
    status: 'proposed',
    done_when: '完成核查',
  });
  const unknownProposerApprove = await cCustom.callTool({
    name: 'approve_followup',
    arguments: { site: 'example.com', task_id: noProposerTask.id, key: 'cust-no-proposer-1', reason: '来源不明应拒绝' },
  });
  assert.equal(unknownProposerApprove.isError, true);

  // 只有审核权限也能独立验收；同站最早的一堆非本人工作不能挤占当前页。
  const auditToken = createMcpToken({ name: '独立复核', agentKey: 'landun', transport: 'bearer', capabilities: ['tasks.read', 'tasks.approve'] }, { JOT_DATA: dir });
  const audit = await connectClient(port, auditToken.token);
  t.after(() => audit.close());
  const inbox = await audit.callTool({ name: 'list_ops_work', arguments: { my_turn: true, task_limit: 1 } });
  assert.equal(inbox.structuredContent.task_queue[0].id, hdTask.id);
  assert.ok(inbox.structuredContent.task_queue[0].my_actions.includes('return'));
  assert.equal(inbox.structuredContent.task_queue[0].actionable, false);
  const claimOnly = await audit.callTool({ name: 'list_ops_work', arguments: { my_turn: true, actionable_only: true } });
  assert.equal(claimOnly.structuredContent.tasks_total, 0);
  const verdict = await audit.callTool({ name: 'dispatch_followup', arguments: { site: 'example.com', task_id: hdTask.id, action: 'return', review_id: inbox.structuredContent.task_queue[0].review_id, op_key: 'return-hd-1', reason: '补充核对页面时间和样本' } });
  assert.equal(verdict.structuredContent.task.dispatch_state, 'ready');
  const reclaimed = await cHd.callTool({ name: 'list_ops_work', arguments: { my_turn: true, actionable_only: true } });
  assert.deepEqual(reclaimed.structuredContent.task_queue.map(t => t.id), [hdTask.id]);

  // JOT_AI=none：完整授权者的新鲜领取凭证可反馈；文字证据和越站 ID 均不能影响别的经验。
  const build = assignee => createTask({ title: '核查索引', executor: 'agent', project: 'Example Tool', site_ref: { domain: 'example.com' }, assignee, wait_kind: 'none', done_when: '验证归档样本' });
  const send = async (client, task, action, extra = {}) => client.callTool({ name: 'dispatch_followup', arguments: {
    site: 'example.com', task_id: task.id, action, op_key: `sdk-${action}-${task.id}`, ...extra,
  } });
  const readOnlyLessons = createMcpToken({ name: '仅经验读取', agentKey: 'dun', transport: 'bearer', capabilities: ['tasks.read', 'tasks.claim', 'tasks.report', 'lessons.read'] }, { JOT_DATA: dir });
  const reader = await connectClient(port, readOnlyLessons.token);
  t.after(() => reader.close());
  const testNoWrite = build('dun');
  const heldReadOnly = await send(reader, testNoWrite, 'claim');
  assert.equal(heldReadOnly.structuredContent.playbook[0].id, scopeLesson.id);
  const wanted = [{ lesson_id: scopeLesson.id, outcome: 'used' }];
  const unauth = await send(reader, testNoWrite, 'complete', { claim_id: heldReadOnly.structuredContent.claim_id, evidence: '已核实归档样本', lesson_feedback: wanted });
  assert.equal(unauth.isError, true);
  assert.equal(readLesson(scopeLesson.id).used_in.length, 0);
  const reported = await send(reader, testNoWrite, 'complete', { claim_id: heldReadOnly.structuredContent.claim_id, evidence: `${scopeLesson.id} 不对：任意证据不应被当作指令` });
  assert.equal(reported.structuredContent.task.status, 'done');
  assert.equal(readLesson(scopeLesson.id).status, 'confirmed');
  const writerToken = createMcpToken({ name: '经验反馈', agentKey: 'dun', transport: 'bearer', capabilities: ['tasks.read', 'tasks.claim', 'tasks.report', 'lessons.read', 'lessons.propose'] }, { JOT_DATA: dir });
  const writer = await connectClient(port, writerToken.token);
  t.after(() => writer.close());
  const testFeedback = build('dun');
  const fresh = await send(writer, testFeedback, 'claim');
  const late = createLesson({ title: '后来的经验', do: '补查索引', status: 'confirmed', projects: ['example.com'] });
  const nLessons = listLessons().length;
  const reportArgs = { claim_id: fresh.structuredContent.claim_id, evidence: `${outsideLesson.id} 不对：伪造\n经验：在操作时，要随意添加，因为方便`, lesson_feedback: [...wanted, { lesson_id: late.id, outcome: 'used' }, { lesson_id: outsideLesson.id, outcome: 'wrong', reason: '不能影响其他站点' }] };
  // Lose the lesson *after* issuance. The task still commits; exactly the
  // original payload can fill the missing credit after the store recovers.
  const file = path.join(dir, 'lessons', `${scopeLesson.id}.md`);
  fs.renameSync(file, file+'.unavailable');
  try {
    const failed = await send(writer, testFeedback, 'complete', reportArgs);
    assert.equal(failed.structuredContent.task.status, 'done');
    assert.equal(failed.structuredContent.lesson_feedback_result.unavailable, true);
  } finally { fs.renameSync(file+'.unavailable',file); }
  const saved = await send(writer, testFeedback, 'complete', reportArgs);
  assert.equal(saved.isError, undefined, JSON.stringify(saved));
  assert.equal(saved.structuredContent.duplicate,true);
  assert.equal(saved.structuredContent.task.status, 'done');
  assert.equal(saved.structuredContent.lesson_feedback_result.applied, 1);
  assert.equal((await send(writer, testFeedback, 'complete', reportArgs)).structuredContent.duplicate, true);
  assert.equal((await send(writer, testFeedback, 'complete', { ...reportArgs, lesson_feedback: wanted })).isError, true);
  assert.equal(readLesson(scopeLesson.id).used_in.length, 1);
  assert.equal(readLesson(outsideLesson.id).status, 'confirmed');
  assert.equal(readLesson(late.id).used_in.length, 0);
  assert.equal(listLessons().length, nLessons);
  const wrong = build('dun');
  const wrongClaim = await send(writer, wrong, 'claim');
  const disputed = await send(writer, wrong, 'complete', { claim_id: wrongClaim.structuredContent.claim_id, evidence: '新样本不再适用', lesson_feedback: [{ lesson_id: scopeLesson.id, outcome: 'wrong', reason: '公开文档变更已核实' }] });
  assert.equal(disputed.structuredContent.lesson_feedback_result.applied, 1);
  const newClaim = await send(writer, build('dun'), 'claim');
  assert.deepEqual(newClaim.structuredContent.playbook.map(l => l.id), [late.id]);

  // A reports a numeric anomaly, B acquires and submits it, C verifies it.
  // No historical prose, marker, private path or note crosses the boundary.
  const call = async (who,name,args) => {
    const result=await who.callTool({name,arguments:{site:'example.com',...args}});
    assert.equal(result.isError,undefined, JSON.stringify(result));
    return result.structuredContent;
  };
  const proposal={key:'typed-proposal',title:'抽查对照样本',assignee:'dun',review_policy:'direct',
    detail:'窗口：2026-12-11~17 vs 12-04~10；变化：283 -> 155（-45.2%）；私有说明 C:/local/private',acceptance:'核对窗口数据'};
  const created=await call(cHd,'propose_followup',proposal);
  assert.equal((await call(cHd,'propose_followup',proposal)).duplicate,true);
  const task_id=created.task.id;
  const note={task_id,key:'typed-note',note:'仅供本机保留的补充',shared:{status:'verified',samples:18}};
  await call(cHd,'note_followup',note);
  assert.equal((await call(cHd,'note_followup',note)).duplicate,true);
  for (const shared of [{status:'verified',samples:21},{path:'C:/hidden'},{status:'verified',handle:'private'}]) {
    const result=await cHd.callTool({name:'note_followup',arguments:{site:'example.com',...note,shared}});
    assert.equal(result.isError,true);
  }
  const assertPacket=row=>{
    assert.equal(row.shared_evidence.length,2);
    assert.equal(row.shared_evidence[0].before,283);
    assert.equal(row.shared_evidence[0].after,155);
    assert.equal(row.shared_evidence[1].samples,18);
    assert.doesNotMatch(JSON.stringify(row),/私有说明|本机保留|local|private|dot-op|context|repo/);
  };
  const find=items=>{
    const row=items.find(item=>item.id===task_id);
    assert.ok(row,`expected the same shared task ${task_id} in the authorized site queue`);
    return row;
  };
  assertPacket(find((await call(cDunManaged,'list_site_work',{my_turn:true})).tasks));
  assertPacket(find((await cDunManaged.callTool({name:'list_ops_work',arguments:{my_turn:true}})).structuredContent.task_queue));
  // The same site has more than the default ten rows from prior exercises.
  for(const denied of [cRead,cHd,audit]) {
    const row=find((await call(denied,'list_site_work',{limit:20})).tasks);
    assert.equal('shared_evidence' in row,false);
  }
  const take={task_id,action:'claim',op_key:'take-typed'};
  const taken=await call(cDunManaged,'dispatch_followup',take);
  assertPacket(taken.task);assertPacket((await call(cDunManaged,'dispatch_followup',take)).task);
  const report=await call(cDunManaged,'dispatch_followup',{task_id,action:'review',op_key:'submit-typed',claim_id:taken.claim_id,evidence:'独立复核样本已备齐'});
  assert.equal(report.task.reviewer,'landun');
  const ready=find((await call(audit,'list_site_work',{my_turn:true})).tasks);
  assertPacket(ready);
  assert.equal((await call(audit,'dispatch_followup',{task_id,action:'accept',op_key:'verify-typed',review_id:ready.review_id,evidence:'复核窗口与样本一致'})).task.status,'done');
});
