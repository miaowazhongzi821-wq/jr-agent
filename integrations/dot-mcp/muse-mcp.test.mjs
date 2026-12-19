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
