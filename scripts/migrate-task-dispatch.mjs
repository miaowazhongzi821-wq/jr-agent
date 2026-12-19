#!/usr/bin/env node
// 安全迁移脚本：默认 --dry-run 只打印拟变更项；显式传 --apply 才带锁写入。
// 严格核对 ID + 站点/项目 + 标题关键词 + 未关闭/未领取，避免误改他人已推进的任务。
import fs from 'node:fs';
import path from 'node:path';
import { readTask, updateTask } from '../src/tasks.mjs';

const args = process.argv.slice(2);
const apply = args.includes('--apply');
const planIdx = args.indexOf('--plan');
const planPath = planIdx >= 0 ? args[planIdx + 1] : null;
if (!planPath) {
  console.error('用法：node scripts/migrate-task-dispatch.mjs --plan <manifest.json> [--apply]');
  process.exit(1);
}
if (!process.env.JOT_DATA || !path.isAbsolute(process.env.JOT_DATA)) {
  console.error('错误：请显式设置绝对路径 JOT_DATA，避免误写默认目录。');
  process.exit(1);
}

const manifest = JSON.parse(fs.readFileSync(path.resolve(planPath), 'utf8'));
if (!Array.isArray(manifest)) {
  console.error('错误：清单必须是数组。');
  process.exit(1);
}

const ALLOWED_DISPATCH_FIELDS = new Set([
  'assignee',
  'blocked_by',
  'wait_kind',
  'next_check_at',
  'wait_event',
  'next_action',
]);

function validateTarget(t, item) {
  const { id, expect_title_includes: titleHint, expect_project_or_domain: scopeHint } = item;
  if (['done', 'dropped', 'claimed', 'proposed'].includes(t.status)) {
    return `当前状态=${t.status}，保留不覆盖`;
  }
  if (t.maybe_done) {
    return '当前处于待验收（maybe_done），保留不覆盖';
  }
  if (titleHint && !String(t.title || '').includes(titleHint)) {
    return `标题不匹配（期望含 "${titleHint}"，实际 "${t.title}"）`;
  }
  if (scopeHint) {
    const scope = `${t.project || ''} ${t.site_ref?.domain || ''}`.toLowerCase();
    if (!scope.includes(String(scopeHint).toLowerCase())) {
      return `站点/项目不匹配（期望含 "${scopeHint}"，实际 "${scope.trim()}"）`;
    }
  }
  if (item.only_if_unassigned && (t.assignee || t.wait_kind || t.next_check_at)) {
    return `已有派单字段（assignee=${t.assignee || ''} wait_kind=${t.wait_kind || ''} next_check_at=${t.next_check_at || ''}）`;
  }
  return null;
}

let updated = 0;
let skipped = 0;
for (const item of manifest) {
  const { id, fields, reason } = item || {};
  if (!id || !fields || typeof fields !== 'object' || Array.isArray(fields)) {
    console.log(`[SKIP] 无效条目：${JSON.stringify(item)}`);
    skipped += 1;
    continue;
  }
  const safeFields = {};
  for (const [k, v] of Object.entries(fields)) {
    if (ALLOWED_DISPATCH_FIELDS.has(k)) safeFields[k] = v;
  }
  if (Object.keys(safeFields).length === 0) {
    console.log(`[SKIP] ${id} 无允许的派单字段`);
    skipped += 1;
    continue;
  }
  if (!apply) {
    let t;
    try { t = readTask(id); } catch (e) { console.log(`[SKIP] ${id} 读取失败：${e.message}`); skipped += 1; continue; }
    const err = validateTarget(t, item);
    if (err) { console.log(`[SKIP] ${id} ${err}`); skipped += 1; continue; }
    console.log(`[DRY-RUN] ${id} "${t.title}" -> ${JSON.stringify(safeFields)} (${reason || ''})`);
    updated += 1;
    continue;
  }
  let skipReason = null;
  let appliedTitle = '';
  try {
    updateTask(id, (t) => {
      const err = validateTarget(t, item);
      if (err) { skipReason = err; return false; }
      Object.assign(t, safeFields);
      appliedTitle = t.title || '';
    }, { by: 'dispatch-migrate', what: reason || '批量补齐任务派单与检查时间' });
  } catch (e) {
    skipReason = `读取或写入失败：${e.message}`;
  }
  if (skipReason) {
    console.log(`[SKIP] ${id} ${skipReason}`);
    skipped += 1;
    continue;
  }
  console.log(`[APPLIED] ${id} "${appliedTitle}"`);
  updated += 1;
}

console.log(`\n完成：mode=${apply ? 'apply' : 'dry-run'} matched_or_updated=${updated} skipped=${skipped}`);
