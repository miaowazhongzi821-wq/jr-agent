import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const script = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const body = script.slice(script.indexOf('const gscMd = '), script.indexOf('/** 右上的两块'));
const scopes = ['[data-pj-google]', '[data-pj-bing]'];
const endpoints = ['/api/gsc/projects?days=7', '/api/bing/overview?range=7d'];
const emptyGoogle = { available: true, projects: {} };
const emptyBing = { available: true, sites: [], missing: [] };

function fixture(google, bing) {
  const boxes = scopes.map(() => ({ hidden: true, innerHTML: '', attached: true }));
  const fill = runInNewContext(body + '\npjSearchFill', {
    $: (selector) => boxes[scopes.indexOf(selector)],
    document: { contains: (node) => node.attached },
    PJ_TV_DAYS: 7,
    api: async (endpoint) => {
      const out = await [google, bing][endpoints.indexOf(endpoint)];
      if (out instanceof Error) throw out;
      return out;
    },
    gsHref: site => '#/gsc/' + site, bgHref: site => '#/bing/' + site,
    pjHd: (title, sub, acts) => `<h3>${title}${sub}</h3>${acts}`,
    pjNums: rows => rows.map(([label, value]) => `<div>${label}<b>${value}</b></div>`).join(''),
    esc: String, tvN: String, pjNum: String, pjPct: (x) => x == null ? '–' : x + '%',
    DV_FLAT: '', dvChg: () => '',
  });
  return { boxes, fill: () => fill({ name: '项目 A' }) };
}

test('both cards are visible if existing archives do not match the project', async () => {
  const { boxes, fill } = fixture(emptyGoogle, emptyBing);
  await fill();
  for (const [i, box] of boxes.entries()) {
    assert.equal(box.hidden, false);
    assert.match(box.innerHTML, /未匹配到项目/);
    assert.match(box.innerHTML, new RegExp('to=' + ['gsc', 'bing'][i]));
    assert.doesNotMatch(box.innerHTML, /点击<b>0/);
  }
});

test('empty archives and unreadable requests have distinct, actionable states', async () => {
  const { boxes, fill } = fixture({ available: false, reason: '归档里还没有数据' }, Error('internal detail'));
  await fill();
  assert.match(boxes[0].innerHTML, /暂无搜索归档.*to=gsc|to=gsc.*暂无搜索归档/s);
  assert.match(boxes[1].innerHTML, /读取失败/);
  assert.match(boxes[1].innerHTML, /to=bing/);
  assert.doesNotMatch(boxes[1].innerHTML, /internal detail|点击<b>0/);
});

test('registered sites without archives do not assert a permissions problem; read zeros still render', async () => {
  const dates = { available: true, from:'2026-12-01', to:'2026-12-07', prev_to:'2026-11-30' };
  const missing = { site: 'zero.example', missing: true };
  const metrics = { clicks: 0, impressions: 0, ctr: null, position: null };
  const now = { site: 'zero.example', project: '项目 A', now: metrics, prev: metrics, queries: [] };
  const waiting = { site: 'waiting.example', project: '项目 A', waiting: true };
  let view = fixture({ ...dates, projects: { '项目 A': [missing] } }, { ...dates, sites:[], missing:[waiting] });
  await view.fill();
  assert.match(view.boxes[0].innerHTML, /暂时没有 GSC 搜索归档/);
  assert.match(view.boxes[1].innerHTML, /Bing 暂未返回搜索数据/);
  assert.doesNotMatch(view.boxes.map(x => x.innerHTML).join(''), /受限|点击<b>0/);
  view = fixture({ ...dates, projects: { '项目 A': [now] } }, { ...dates, sites:[now], missing:[] });
  await view.fill();
  for (const box of view.boxes) {
    assert.match(box.innerHTML, /点击<b>0/);
    assert.match(box.innerHTML, /展示<b>0/);
    assert.match(box.innerHTML, /看报告/);
  }
});

test('a failed provider does not delay the other provider or touch a detached project panel', async () => {
  let finish;
  const late = new Promise((resolve) => { finish = resolve; });
  const { boxes, fill } = fixture(emptyGoogle, late);
  const done = fill();
  await new Promise(setImmediate);
  assert.match(boxes[0].innerHTML, /未匹配到项目/);
  assert.match(boxes[1].innerHTML, /正在读取/);
  boxes[1].attached = false;
  finish(Error());
  await done;
  assert.doesNotMatch(boxes[1].innerHTML, /读取失败/);
});
