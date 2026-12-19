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
});
