import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'inf-muse-mcp-'));
const DATA = path.join(TMP, 'data');
process.env.JOT_DATA = DATA;
process.env.DOT_OPS_SITES_JSON = JSON.stringify([
  { engineId: 'eng_main', siteId: 's_demo1', domain: 'example-tool.com', label: 'Example Tool' },
  { engineId: 'eng_main', siteId: 's_irmaa', domain: 'irmaacalc.xyz', label: 'IRMAA Calc 2027' },
]);
fs.mkdirSync(DATA, { recursive: true });
fs.writeFileSync(path.join(DATA, 'config.json'), JSON.stringify({ projects: ['IRMAA Calc', 'Example Tool'] }));

const { proposeInfTask, resolveOpsSite } = await import('./inf-proposal.mjs');
const L = await import('../../src/lessons.mjs');

test.after(() => fs.rmSync(TMP, { recursive: true, force: true }));

test('resolveOpsSite maps IRMAA legacy project and ops allowlist domains', () => {
  assert.equal(resolveOpsSite('irmaacalc.xyz').project, 'IRMAA Calc');
  assert.equal(resolveOpsSite('EXAMPLE-TOOL.COM').project, 'Example Tool');
  assert.throws(() => resolveOpsSite('evil.com'), /allowlist/);
});

test('proposeInfTask validates input, deduplicates exact retries, rejects conflicting key reuse', () => {
  const first = proposeInfTask({
    site: 'example-tool.com',
    key: 'muse:seo-check:01',
    title: '检查首页 canonical',
    detail: '确认首页 canonical 指向 https://example-tool.com/',
    acceptance: 'curl 检查返回 200 且 canonical 唯一',
    due: '2026-12-28',
  }, 'Muse');
  assert.equal(first.duplicate, false);
  assert.equal(first.site, 'example-tool.com');
  assert.equal(first.task.status, 'proposed');
  assert.equal(first.task.project, 'Example Tool');
  assert.equal(first.task.kind, 'check');
  assert.equal(first.task.executor, 'agent');
  assert.equal(first.task.due, '2026-12-28');

  const retry = proposeInfTask({
    site: 'example-tool.com',
    key: 'muse:seo-check:01',
    title: '检查首页 canonical',
    detail: '确认首页 canonical 指向 https://example-tool.com/',
    acceptance: 'curl 检查返回 200 且 canonical 唯一',
    due: '2026-12-28',
  }, 'Muse');
  assert.equal(retry.duplicate, true);
  assert.equal(retry.task.id, first.task.id);

  assert.throws(() => proposeInfTask({
    site: 'example-tool.com',
    key: 'muse:seo-check:01',
    title: '改成别的任务',
    detail: '冲突内容',
    acceptance: '冲突验收',
  }, 'Muse'), /different follow-up content/);

  assert.throws(() => proposeInfTask({
    site: 'evil.com', key: 'k1', title: 't', detail: 'd', acceptance: 'a',
  }), /allowlist/);
  assert.throws(() => proposeInfTask({
    site: 'example-tool.com', key: 'bad key!', title: 't', detail: 'd', acceptance: 'a',
  }), /Invalid operation key/);
  assert.throws(() => proposeInfTask({
    site: 'example-tool.com', key: 'bad-date', title: 't', detail: 'd', acceptance: 'a', due: '2026-02-30',
  }), /calendar date/);
});

test('sanitizeExternalSourceUrl strips tracking params and rejects unsafe/secret URLs', () => {
  assert.equal(
    L.sanitizeExternalSourceUrl('https://developers.google.com/search/docs?utm_source=x&fbclid=1&gclid=2&ref=abc&hl=en'),
    'https://developers.google.com/search/docs?hl=en',
  );
  for (const bad of [
    'javascript:alert(1)',
    'file:///etc/passwd',
    'data:text/html,hi',
    'http://localhost:8080/x',
    'http://127.0.0.1/admin',
    'http://192.168.1.5/info',
    'https://user:pass@example.com/a',
    'https://example.com/page?api_key=secret',
    'https://example.com/page?token=abc',
    'https://example.com/page?auth=1',
  ]) {
    assert.throws(() => L.sanitizeExternalSourceUrl(bad), `should reject ${bad}`);
  }
});

test('proposeExternalLesson creates candidate external=true, deduplicates, and NEVER auto-promotes', () => {
  const first = L.proposeExternalLesson({
    site: 'Example Tool',
    key: 'muse:lesson:robots-01',
    title: '放行 AI 搜索爬虫',
    when: '上线新工具站配置 robots.txt 时',
    action: '明确放行 OAI-SearchBot 与 PerplexityBot',
    why: '误拦截会导致 AI 搜索无法抓取页面',
    source_url: 'https://platform.openai.com/docs/bots?utm_source=muse',
    stop: '不要把敏感后台路径暴露在 Allow 中',
    by: 'Muse',
  });
  assert.equal(first.duplicate, false);
  assert.equal(first.lesson.status, 'candidate');
  assert.equal(first.lesson.external, true);
  assert.equal(first.lesson.source_url, 'https://platform.openai.com/docs/bots');
  assert.equal(first.lesson.stop, '不要把敏感后台路径暴露在 Allow 中');
  assert.equal(first.lesson.by, 'Muse');

  // exact retry -> duplicate
  const retry = L.proposeExternalLesson({
    site: 'Example Tool',
    key: 'muse:lesson:robots-01',
    title: '放行 AI 搜索爬虫',
    when: '上线新工具站配置 robots.txt 时',
    action: '明确放行 OAI-SearchBot 与 PerplexityBot',
    why: '误拦截会导致 AI 搜索无法抓取页面',
    source_url: 'https://platform.openai.com/docs/bots?gclid=xyz',
    stop: '不要把敏感后台路径暴露在 Allow 中',
    by: 'Muse',
  });
  assert.equal(retry.duplicate, true);
  assert.equal(retry.lesson.id, first.lesson.id);

  // same key, different payload -> error
  assert.throws(() => L.proposeExternalLesson({
    site: 'Example Tool',
    key: 'muse:lesson:robots-01',
    title: '另一个标题',
    when: '另一时机',
    action: '另一动作',
    why: '另一原因',
    source_url: 'https://platform.openai.com/docs/bots',
    by: 'Muse',
  }), /different lesson content/);

  // canonical source_url + title dedup even with new key
  const dupUrl = L.proposeExternalLesson({
    site: 'Example Tool',
    key: 'muse:lesson:robots-02',
    title: '放行 AI 搜索爬虫',
    when: '上线新工具站配置 robots.txt 时',
    action: '明确放行 OAI-SearchBot 与 PerplexityBot',
    why: '误拦截会导致 AI 搜索无法抓取页面',
    source_url: 'https://platform.openai.com/docs/bots',
    by: 'Muse',
  });
  assert.equal(dupUrl.duplicate, true);
  assert.equal(dupUrl.lesson.id, first.lesson.id);

  // Reuse/projects-count in applyLessons MUST NOT auto-promote external lessons
  L.applyLessons(
    { id: 'e-ext-1', project: 'IRMAA Calc', source: 'codex', text: `经验：在上线新工具站配置 robots.txt 时，明确放行 OAI-SearchBot 与 PerplexityBot，因为误拦截会导致 AI 搜索无法抓取页面` },
    { promote: true },
  );
  L.applyLessons(
    { id: 'e-ext-2', project: 'IRMAA Calc', source: 'codex', text: `${first.lesson.id} 用上了` },
    { promote: true },
  );
  L.applyLessons(
    { id: 'e-ext-3', project: 'Example Tool', source: 'codex', text: `${first.lesson.id} 用上了` },
    { promote: true },
  );
  assert.equal(L.readLesson(first.lesson.id).status, 'candidate');

  // Explicit human approval promotes it
  const confirmed = L.reviewLesson(first.lesson.id, { action: 'confirm', by: '我' });
  assert.equal(confirmed.status, 'confirmed');
});


test('真实提案 → 超时队列 → 原子领取：只读示例可接力，夹带写入或技术动作一律不替补', async () => {
  const { readTask, dispatchTask } = await import('../../src/tasks.mjs');
  const { selectTaskQueue } = await import('./task-turn.mjs');
  const site = resolveOpsSite('example-tool.com');
  const access = { role: 'landun', canBackup: true, dispatchActions: ['claim', 'complete'] };
  const details = ['只读核查后改首页标题', '只读核查后补内链', '只读核查后给客户发通知', '只读核查后重写 FAQ',
    '只读核查后跑迁移脚本', '只读核查后修复代码', '只读核查后执行命令', '只读核查后替换 canonical',
    '只读核查后落实建议', '只读核查后转发报告', '只读核查后另做一件事', '仅提交目录', '只读核查 GSC 数据，不改站、不发布。'];
  const failures = [];
  for (const [i, detail] of details.entries()) {
    const p = proposeInfTask({ site: site.domain, key: `backup-check-${i}`, review_policy: 'direct', title: '只读核查 GSC 数据',
      detail, acceptance: '仅交指标报告' }, 'Dun', { proposedBy: 'dun' });
    const t = readTask(p.task.id);
    const now = new Date(Date.parse(t.updated_at) + 86400000);
    const peer = p.task.owner_assignee === access.role ? { ...access, role: 'huangdou' } : access;
    const q = selectTaskQueue([t], { sites: [site], access: peer, myTurn: true, now });
    const claim = () => dispatchTask(t.id, 'claim', { now, actor: peer.role, canBackup: true, opKey: `backup-${i}` });
    if (i === details.length - 1) {
      assert.equal(q.items[0]?.backup_claim, true, detail);
      assert.equal(claim().task.assignee, access.role);
    } else {
      if (q.total) failures.push(detail);
      else assert.throws(claim, /无权/, detail);
    }
  }
  assert.deepEqual(failures, []);
});

test('真实提案：条件说明不能吞掉后续上线操作，纯只读复盘不进入发布流程', () => {
  const actual = ['如果需要再提案，然后立即发布本次版本', '如果需要再提案，并正式部署新版本', '部署历史数据服务',
    '如果需要再提案然后执行部署', '如果需要再提案；正式上线', '只读检查，禁止发布或上线，然后部署本次版本'];
  const reports = ['只读核对上线后的 GSC 数据，不改站，不发布', '只读检查发布后的效果，不发布', '只读检查，禁止发布或上线'];
  const results = [...actual, ...reports].map((detail, i) => {
    const { task } = proposeInfTask({ site: 'example-tool.com', key: `release-check-${i}`, review_policy: 'direct',
      title: '只读核查 GSC 数据', detail, acceptance: '仅交指标报告' }, 'Dun', { proposedBy: 'dun' });
    return [detail, task.status, task.review_policy, task.publish_required];
  });
  assert.deepEqual(results, [...actual.map(d => [d, 'proposed', 'release', true]), ...reports.map(d => [d, 'open', 'direct', false])]);
});


test('原提案正文参与选人，后补备注不改变选人；next_action 的实际发布要求在建卡时锁定', async () => {
  const { readTask, taskDispatch, updateTask } = await import('../../src/tasks.mjs');
  const propose = (key, title, detail, extra = {}) => proposeInfTask({ site: 'example-tool.com', key, review_policy: 'direct',
    title, detail, acceptance: '提交结果', ...extra }, 'Dun', { proposedBy: 'dun' }).task;
  const link = propose('detail-link', '免费目录处理', '免费目录首次提交外链');
  const technical = propose('detail-dev', 'SEO 检查', '开发 GSC 报告工具');
  const check = propose('detail-observe', 'SEO 检查', '只读核查 GSC 数据');
  const late = updateTask(check.id, t => { t.context += '\n\nDun 补充：开发报告工具，立即发布'; });
  assert.deepEqual([link.owner_assignee, technical.owner_assignee, taskDispatch(late).owner_assignee], ['antigravity', 'antigravity', 'huangdou']);
  assert.equal(taskDispatch(late).publish_required, false);
  const p = propose('next-release', '只读核查 GSC 数据', '仅交报告', { next_action: '立即发布新版本', publish_required: false });
  assert.deepEqual([p.status, p.publish_required, p.review_policy], ['proposed', true, 'release']);
  assert.equal(readTask(p.id).publish_required, true);
  const changed = updateTask(p.id, t => { t.next_action = '改为只读'; });
  assert.equal(taskDispatch(changed).publish_required, true);
  assert.equal(taskDispatch(changed).review_policy, 'release');
});
