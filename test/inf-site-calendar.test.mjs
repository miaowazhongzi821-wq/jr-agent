import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { buildSiteCalendar, humanizeEvent, normalizeAgent } from '../src/inf-site-calendar.mjs';
import { submitGrowth } from '../src/inf-growth.mjs';
import { serialize } from '../src/store.mjs';
import { readAllOpsEntries, recordOpsEntry } from '../integrations/dot-mcp/ops-ledger.mjs';

function makeFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inf-site-cal-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sites = [
    { engineId: 'eng_main', siteId: 's_frost', domain: 'sendfrostpost.com', label: 'Frostpost' },
    { engineId: 'eng_main', siteId: 's_fermi', domain: 'fermigame.fun', label: 'FermiGame' },
    { engineId: 'eng_main', siteId: 's_bingo', domain: 'bingocard.cc', label: 'BingoCard' },
  ];
  const env = {
    JOT_DATA: dir,
    DOT_OPS_SITES_JSON: JSON.stringify(sites),
  };
  return { dir, env, sites };
}

function writeMd(file, meta, body = '') {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, serialize(meta, body), 'utf8');
}

test('ops-ledger persists optional actor metadata and readAllOpsEntries returns it', (t) => {
  const { env } = makeFixture(t);
  const res = recordOpsEntry({
    engineId: 'eng_main',
    siteId: 's_frost',
    kind: 'backlink',
    key: 'indieshelf-1',
    title: 'IndieShelf 免费提交已上线',
    summary: '免费目录提交完成',
    result: 'done',
    urls: ['https://sendfrostpost.com/'],
  }, {
    env,
    actor: { agentKey: 'landun', agentLabel: '蓝墩儿' },
  });
  assert.equal(res.status, 'ready');
  assert.equal(res.duplicate, false);

  const all = readAllOpsEntries({ env });
  assert.equal(all.status, 'ready');
  assert.equal(all.entries.length, 1);
  assert.equal(all.entries[0].domain, 'sendfrostpost.com');
  assert.equal(all.entries[0].agentKey, 'landun');
  assert.equal(all.entries[0].agentLabel, '蓝墩儿');
});

test('buildSiteCalendar aggregates all 8 types, deduplicates releases, and attributes agents accurately', (t) => {
  const { dir, env } = makeFixture(t);
  const now = new Date('2026-12-28T08:00:00.000Z'); // 北京时间 2026-12-28 16:00

  // 1) GFS 首次上线日期（launch）
  const gfsPortfolio = {
    status: 'ready',
    sites: [
      { id: 's_frost', engineId: 'eng_main', domain: 'sendfrostpost.com', name: 'Frostpost', liveVersion: 39, firstPublishedAt: '2026-12-02T04:00:00.000Z' },
      { id: 's_fermi', engineId: 'eng_main', domain: 'fermigame.fun', name: 'FermiGame', liveVersion: 20, firstPublishedAt: '2026-11-26T04:00:00.000Z' },
      { id: 's_bingo', engineId: 'eng_main', domain: 'bingocard.cc', name: 'BingoCard', liveVersion: 11, firstPublishedAt: '2026-12-09T04:00:00.000Z' },
    ],
  };

  // 2) Ops ledger entries（显式 actor + 审计回溯 + 文本谨慎推断）
  const opsBacklink = recordOpsEntry({
    engineId: 'eng_main', siteId: 's_bingo', kind: 'backlink', key: 'bl-globaltools',
    title: '01:50外链复检 GlobalToolsBox BingoCard存活',
    summary: '复检 200 存活，rel=nofollow',
    result: 'done',
    urls: ['https://bingocard.cc/'],
  }, { env, actor: { agentKey: 'landun', agentLabel: '蓝墩儿' } });
  assert.equal(opsBacklink.status, 'ready');

  const opsVideo = recordOpsEntry({
    engineId: 'eng_main', siteId: 's_fermi', kind: 'data', key: 'vid-queue29',
    title: '视频发布 Pinterest+YouTube：FermiGame 航班餐巾纸估算',
    summary: '视频已公开可播放，带 UTM 外链',
    result: 'done',
  }, { env, actor: { agentKey: 'huangdou', agentLabel: '黄豆儿' } });
  assert.equal(opsVideo.status, 'ready');

  const opsRelease = recordOpsEntry({
    engineId: 'eng_main', siteId: 's_frost', kind: 'release', key: 'release-v39',
    releaseVersion: 39,
    title: 'Frostpost v39 已上线',
    summary: '首页圣诞主题更新并核验通过',
    result: 'done',
    urls: ['https://sendfrostpost.com/'],
  }, { env, actor: { agentKey: 'antigravity', agentLabel: 'Antigravity' } });
  assert.equal(opsRelease.status, 'ready');

  // 无显式 actor，但可通过审计关联到 Dun
  const opsAuditMatched = recordOpsEntry({
    engineId: 'eng_main', siteId: 's_frost', kind: 'data', key: 'traffic-p1',
    title: '[流量异动][P1] sendfrostpost 异常上行',
    summary: '待蓝墩儿复审，仅记录异动样本',
    result: 'done',
  }, { env });
  assert.equal(opsAuditMatched.status, 'ready');

  const auditRows = [{
    id: 1,
    at: opsAuditMatched.entry.createdAt,
    tokenId: 'tok_1',
    agentKey: 'dun',
    agentLabel: 'Dun',
    transport: 'url',
    toolName: 'record_ops_result',
    action: 'call',
    outcome: 'ok',
  }];

  // 3) Journal entries：同日同版本发版应与 ops-ledger 去重，非重复记录保留
  const opsRelDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date(opsRelease.entry.createdAt));
  writeMd(path.join(dir, 'entries', '2026', '12', '28', '20261228-100000-aaaa.md'), {
    id: '20261228-100000-aaaa',
    captured_at: `${opsRelDate}T10:00:00+08:00`,
    event_date: opsRelDate,
    source: 'dot',
    agent_key: 'antigravity',
    agent_label: 'Antigravity',
    title: 'Frostpost v39 已上线',
    type: '记录',
    project: 'Frostpost',
    tags: ['Dot', '发布'],
    summary: '重复的同日同版本发版日记',
  }, '重复发版正文');

  writeMd(path.join(dir, 'entries', '2026', '12', '26', '20261226-110000-bbbb.md'), {
    id: '20261226-110000-bbbb',
    captured_at: '2026-12-26T11:00:00+08:00',
    event_date: '2026-12-26',
    source: 'dot',
    agent_key: 'antigravity',
    agent_label: 'Antigravity',
    title: 'FermiGame v20 已上线',
    type: '记录',
    project: 'FermiGame',
    tags: ['Dot', '发布'],
    summary: '新增每日 5 题入口',
  }, '上线日期：2026-12-26');

  // 4) Tasks：已完成任务进 card，未完成任务不进日历
  writeMd(path.join(dir, 'tasks', 'T-0088.md'), {
    id: 'T-0088',
    title: 'Frostpost 圣诞卡导出文案验收',
    project: 'Frostpost',
    site_ref: { domain: 'sendfrostpost.com', engineId: 'eng_main', siteId: 's_frost' },
    status: 'done',
    assignee: 'landun',
    done_by: 'landun',
    reviewed_by: 'huangdou',
    done_at: '2026-12-27T09:30:00.000Z',
    evidence: '线上双端已验证通过',
    created_at: '2026-12-25T02:00:00.000Z',
    updated_at: '2026-12-27T09:30:00.000Z',
  }, '验收上下文');

  writeMd(path.join(dir, 'tasks', 'T-0099.md'), {
    id: 'T-0099',
    title: '尚未完成的待办',
    project: 'Frostpost',
    site_ref: { domain: 'sendfrostpost.com', engineId: 'eng_main', siteId: 's_frost' },
    status: 'open',
    assignee: 'huangdou',
    created_at: '2026-12-28T02:00:00.000Z',
    updated_at: '2026-12-28T02:00:00.000Z',
  }, '');

  // 5) Growth Center：QA + Research
  submitGrowth({
    kind: 'qa',
    site: 'fermigame.fun',
    key: 'qa-v20',
    title: 'FermiGame v20 双端 QA 通过',
    detail: '桌面与 390x844 移动端均无溢出',
    evidence: '2026-12-28 实测 200',
  }, '蓝墩儿', { env });

  submitGrowth({
    kind: 'competitor',
    site: 'bingocard.cc',
    key: 'comp-bingo',
    title: 'BingoCard 竞品免费额度对比',
    detail: '竞品支持批量打印',
    evidence: 'SERP 前五实查',
  }, '黄豆儿', { env });

  const month = opsRelDate.slice(0, 7);
  // 用当前 ops 写入月份测试 ops + growth，同时专门测试 2026-12 的历史事件
  const dec = buildSiteCalendar({ month: '2026-12', env, gfsPortfolio, auditRows, now });
  assert.equal(dec.status, 'ready');
  assert.equal(dec.month, '2026-12');
  // 2026-12 含：launch(2: frost + bingo)、entry release(fermi v20)、task done(T-0088)
  // 若当前系统时间恰好是 2026-12，则还含 ops + growth；无论当前年份如何，均能精确验证各自月份
  assert.ok(dec.events.some((e) => e.type === 'launch' && e.site === 'sendfrostpost.com' && e.agentKey === 'system'));
  assert.ok(dec.events.some((e) => e.type === 'launch' && e.site === 'bingocard.cc' && e.agentKey === 'system'));
  assert.ok(!dec.events.some((e) => e.site === 'fermigame.fun' && e.type === 'launch')); // 11 月的上线不在 12 月
  assert.ok(dec.events.some((e) => e.type === 'release' && e.site === 'fermigame.fun' && e.agentKey === 'antigravity'));
  assert.ok(dec.events.some((e) => e.type === 'card' && e.taskId === 'T-0088' && e.agentKey === 'landun'));
  assert.ok(!dec.events.some((e) => e.taskId === 'T-0099')); // open 任务不出现

  const cur = buildSiteCalendar({ month, env, gfsPortfolio, auditRows, now });
  // 验证去重：同日同版本 v39 只出现 1 次
  const v39s = cur.events.filter((e) => e.type === 'release' && e.site === 'sendfrostpost.com' && e.releaseVersion === 39);
  assert.equal(v39s.length, 1);
  assert.equal(v39s[0].agentKey, 'antigravity');
  assert.equal(v39s[0].agentSource, 'recorded');

  // 验证视频、外链、QA、研究、其他 + 审计关联 Dun（不会被“待蓝墩儿复审”误伤）
  assert.ok(cur.events.some((e) => e.type === 'video' && e.site === 'fermigame.fun' && e.agentKey === 'huangdou'));
  assert.ok(cur.events.some((e) => e.type === 'backlink' && e.site === 'bingocard.cc' && e.agentKey === 'landun'));
  assert.ok(cur.events.some((e) => e.type === 'qa' && e.site === 'fermigame.fun' && e.agentKey === 'landun'));
  assert.ok(cur.events.some((e) => e.type === 'research' && e.site === 'bingocard.cc' && e.agentKey === 'huangdou'));
  const p1 = cur.events.find((e) => e.type === 'other' && e.site === 'sendfrostpost.com');
  assert.ok(p1);
  assert.equal(p1.agentKey, 'dun');
  assert.equal(p1.agentSource, 'audit');

  // 验证按 Agent 过滤
  const onlyHuangdou = buildSiteCalendar({ month, agent: 'huangdou', env, gfsPortfolio, auditRows, now });
  assert.ok(onlyHuangdou.events.length >= 2);
  assert.ok(onlyHuangdou.events.every((e) => e.agentKey === 'huangdou'));
  assert.ok(onlyHuangdou.agents.some((a) => a.key === 'huangdou' && a.count >= 2));
  assert.ok(onlyHuangdou.agents.some((a) => a.key === 'landun' && a.count >= 2));
  assert.ok(onlyHuangdou.agents.some((a) => a.key === 'antigravity' && a.count >= 1));
  assert.ok(onlyHuangdou.agents.some((a) => a.key === 'dun' && a.count >= 1));
});

test('normalizeAgent maps aliases cleanly without fabricating unknown actors', () => {
  assert.deepEqual(normalizeAgent('黄豆儿'), { key: 'huangdou', label: '黄豆儿' });
  assert.deepEqual(normalizeAgent('Muse 2'), { key: 'landun', label: '蓝墩儿' });
  assert.deepEqual(normalizeAgent('AGY'), { key: 'antigravity', label: 'Antigravity' });
  assert.deepEqual(normalizeAgent('dot'), { key: 'dun', label: 'Dun' });
  assert.deepEqual(normalizeAgent('我'), { key: 'owner', label: '站长' });
  assert.deepEqual(normalizeAgent(''), { key: 'unknown', label: '未标记' });
});

test('executed-only default hides proposed/blocked/no-op/open-experiment and humanizes shift jargon', (t) => {
  const { env } = makeFixture(t);
  const now = new Date();
  const ym = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(now).slice(0, 7);

  // 待执行（proposed）-> 默认隐藏
  recordOpsEntry({
    engineId: 'eng_main', siteId: 's_frost', kind: 'competitor', key: 'pending-demand',
    title: 'Demand research 2026-12-28',
    summary: 'Proposed gap T-0092',
    result: 'proposed',
  }, { env, actor: { agentKey: 'landun', agentLabel: '蓝墩儿' } });

  // 受阻（blocked）-> 默认隐藏
  recordOpsEntry({
    engineId: 'eng_main', siteId: 's_bingo', kind: 'backlink', key: 'blocked-captcha',
    title: 'ProjectRadar 提交被验证阻挡',
    summary: '停在 Cloudflare 验证',
    result: 'blocked',
  }, { env, actor: { agentKey: 'landun', agentLabel: '蓝墩儿' } });

  // 无产出的例行巡检 -> 默认隐藏
  recordOpsEntry({
    engineId: 'eng_main', siteId: 's_frost', kind: 'data', key: 'noop-gap',
    title: '15:35内容缺口:无新提案,vicerra/jepa缺口非新页可补',
    summary: '2026-12-28 15:35内容缺口|playbook已确认10条,15:12流量无异动,alerts28条已知下降',
    result: 'done',
  }, { env, actor: { agentKey: 'huangdou', agentLabel: '黄豆儿' } });

  // 未验证实验（experiment + open）-> 默认隐藏
  submitGrowth({
    kind: 'experiment', site: 'sendfrostpost.com', key: 'exp-running',
    title: '首页按钮文案 A/B 实验',
    detail: '实验刚开启，等待 14 天样本',
    evidence: '已上线观察中',
  }, '黄豆儿', { env });

  // 已完成的 QA 巡检（growth qa + open）-> 默认显示，且 result 为 done（不显示“进行中”）
  submitGrowth({
    kind: 'qa', site: 'sendfrostpost.com', key: 'qa-frost-pass',
    title: '12-28产品QA frostpost双端通过',
    detail: '桌面+移动首页及/pricing均200无横向溢出;Reveal without swiping揭晓信件正常',
    evidence: '双端实测通过',
  }, '蓝墩儿', { env });

  const def = buildSiteCalendar({ month: ym, env, now });
  assert.equal(def.includePending, false);
  assert.equal(def.hiddenPendingCount, 4);
  assert.equal(def.events.length, 1);
  assert.equal(def.events[0].type, 'qa');
  assert.equal(def.events[0].executed, true);
  assert.equal(def.events[0].result, 'done');
  assert.match(def.events[0].title, /网站体验巡检通过/);
  assert.match(def.events[0].summary, /电脑和手机端打开正常/);

  const all = buildSiteCalendar({ month: ym, includePending: true, env, now });
  assert.equal(all.includePending, true);
  assert.equal(all.events.length, 5);
  assert.equal(all.events.filter((e) => !e.executed).length, 4);

  const h = humanizeEvent({
    type: 'research',
    site: 'vicerra.app',
    siteLabel: 'Vicerra',
    title: '11:35竞品:Vicerra+JEPA.click',
    detail: '2026-12-28 11:35竞品轮换:playbook已确认10条,11:12流量无异动,alerts28条已知下降,公开检索(非官方排名):Vicerra七宗罪词未进前四',
  });
  assert.equal(h.title, '竞品对比调研：Vicerra+JEPA.click');
  assert.ok(!h.summary.includes('playbook'));
  assert.ok(!h.summary.includes('alerts'));
  assert.match(h.summary, /搜索实查：Vicerra七宗罪词未进前四/);
});

test('HTTP GET /api/inf/site-calendar returns aggregated month data and validates inputs', async (t) => {
  const { spawn } = await import('node:child_process');
  const { dir, env } = makeFixture(t);
  writeMd(path.join(dir, 'tasks', 'T-0101.md'), {
    id: 'T-0101',
    title: 'Frostpost 圣诞卡文案优化',
    project: 'Frostpost',
    site_ref: { domain: 'sendfrostpost.com', engineId: 'eng_main', siteId: 's_frost' },
    status: 'done',
    assignee: 'huangdou',
    done_by: 'huangdou',
    done_at: '2026-12-28T05:00:00.000Z',
    evidence: '线上标题已核验',
    created_at: '2026-12-27T02:00:00.000Z',
    updated_at: '2026-12-28T05:00:00.000Z',
  }, '');

  const port = 34000 + Math.floor(Math.random() * 10000);
  const child = spawn(process.execPath, ['src/server.mjs'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      ...env,
      JOT_PORT: String(port),
      JOT_WORKSPACE_MODE: 'gfs',
      JOT_AUTH_PASSWORD_HASH: '',
      JOT_NO_OPEN: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => { try { child.kill(); } catch {} });

  const base = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`${base}/api/overview`);
      if (r.ok) { ready = true; break; }
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  assert.equal(ready, true, 'server should boot');

  const okRes = await fetch(`${base}/api/inf/site-calendar?month=2026-12`);
  assert.equal(okRes.status, 200);
  const payload = await okRes.json();
  assert.equal(payload.status, 'ready');
  assert.equal(payload.month, '2026-12');
  assert.equal(payload.events.length, 1);
  assert.equal(payload.events[0].taskId, 'T-0101');
  assert.equal(payload.events[0].agentKey, 'huangdou');
  assert.equal(payload.events[0].agentLabel, '黄豆儿');

  const badMonth = await fetch(`${base}/api/inf/site-calendar?month=2026-13`);
  assert.equal(badMonth.status, 400);

  const badMethod = await fetch(`${base}/api/inf/site-calendar?month=2026-12`, {
    method: 'POST',
    headers: { Origin: base, 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(badMethod.status, 405);
});
