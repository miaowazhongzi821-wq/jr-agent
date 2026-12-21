// 四人对等协作收件箱（基于 node:sqlite DatabaseSync，零额外依赖）。
// 存储：JOT_DATA/peer-hub.sqlite（Linux/macOS 强制 0600，Windows 校验常规文件与单硬链）。
// 仅供严格内置四身份（huangdou / landun / dun / antigravity）的托管令牌调用；
// 消息仅用于协作传递，不替代任务审批、执行授权（dispatch_followup）或发布闸门。
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, lstatSync, openSync, closeSync, constants } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { redact } from '../../src/redact.mjs';
import { BUILTIN_AGENTS, BUILTIN_AGENT_KEYS, BUILTIN_AGENT_SET } from './mcp-policy.mjs';

export const PEER_AGENT_KEYS = Object.freeze([...BUILTIN_AGENT_KEYS]);
export const PEER_MESSAGE_KINDS = Object.freeze(['message', 'question', 'task_request', 'reply']);
export const PEER_DELIVERY_STATES = Object.freeze(['unread', 'acked', 'claimed', 'replied']);
export const MAX_BODY_CHARS = 2000;
export const MAX_BODY_BYTES = 8192;
export const MAX_RECIPIENTS = 3;
export const MAX_THREAD_DEPTH = 8;
export const MAX_THREAD_MESSAGES = 50;
const OP_KEY_RE = /^[a-zA-Z0-9._:-]{4,80}$/;

export class PeerHubError extends Error {
  constructor(code, message) {
    super(message || code);
    this.code = code;
  }
}

export function isPeerAgentKey(key) {
  return typeof key === 'string' && BUILTIN_AGENT_SET.has(key);
}

const digest = value => createHash('sha256').update(value).digest('hex');
const nowIso = () => new Date().toISOString();
const safeClean = value => redact(String(value ?? '')).text;

function sanitizeBody(raw) {
  if (typeof raw !== 'string') throw new PeerHubError('invalid_body', 'body must be a string.');
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_BODY_CHARS || Buffer.byteLength(trimmed, 'utf8') > MAX_BODY_BYTES) {
    throw new PeerHubError('invalid_body', `body must be 1..${MAX_BODY_CHARS} chars and at most ${MAX_BODY_BYTES} UTF-8 bytes.`);
  }
  if (redact(trimmed).hits > 0 || /\[dot-op:|<\/?(?:script|iframe)\b|-----BEGIN [A-Z ]+PRIVATE KEY-----/i.test(trimmed)) {
    throw new PeerHubError('sensitive_text', 'Sensitive or unsupported text. Send a short, non-secret summary instead.');
  }
  return trimmed;
}

function normalizeOpKey(raw) {
  if (typeof raw !== 'string' || !OP_KEY_RE.test(raw.trim())) {
    throw new PeerHubError('invalid_op_key', 'op_key must match /^[a-zA-Z0-9._:-]{4,80}$/.');
  }
  return raw.trim();
}

function normalizeRecipients(to, sender) {
  let arr;
  if (typeof to === 'string') {
    arr = [to];
  } else if (Array.isArray(to)) {
    arr = to;
  } else {
    throw new PeerHubError('invalid_recipient', 'Recipients must be a string or non-empty array.');
  }
  if (arr.length === 0) {
    throw new PeerHubError('invalid_recipient', 'At least one non-self recipient is required.');
  }
  const out = [];
  const seen = new Set();
  for (const item of arr) {
    if (typeof item !== 'string') {
      throw new PeerHubError('invalid_recipient', 'Recipient must be a string.');
    }
    const k = item.trim();
    if (!isPeerAgentKey(k)) {
      throw new PeerHubError('invalid_recipient', `Invalid recipient agent key: ${k}`);
    }
    if (k === sender) {
      throw new PeerHubError('invalid_recipient', 'Cannot send message to yourself.');
    }
    if (!seen.has(k)) {
      seen.add(k);
      out.push(k);
    }
  }
  if (out.length === 0) {
    throw new PeerHubError('invalid_recipient', 'At least one non-self recipient is required.');
  }
  if (out.length > MAX_RECIPIENTS) {
    throw new PeerHubError('invalid_recipient', `At most ${MAX_RECIPIENTS} recipients allowed.`);
  }
  return out.sort();
}

function withPeerDb(env, write, cb) {
  if (!env || typeof env.JOT_DATA !== 'string' || !isAbsolute(env.JOT_DATA)) {
    if (write) throw new PeerHubError('storage_unavailable', 'JOT_DATA must be an absolute path.');
    return cb(null);
  }
  const root = env.JOT_DATA;
  const file = join(root, 'peer-hub.sqlite');
  if (write) {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    try {
      closeSync(openSync(file, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW || 0), 0o600));
    } catch (err) {
      if (err.code !== 'EEXIST') throw new PeerHubError('storage_unavailable', 'Cannot initialize peer-hub database.');
    }
  }
  let stat;
  try {
    stat = lstatSync(file);
  } catch (err) {
    if (!write && err.code === 'ENOENT') return cb(null);
    throw new PeerHubError('storage_unavailable', 'Cannot inspect peer-hub database.');
  }
  if (!stat.isFile() || stat.nlink !== 1) {
    throw new PeerHubError('storage_unavailable', 'Unsafe peer-hub database path.');
  }
  if (process.platform !== 'win32' && (stat.mode & 0o777) !== 0o600) {
    throw new PeerHubError('storage_unavailable', 'peer-hub database must have 0600 permissions.');
  }
  const db = new DatabaseSync(file, { readOnly: !write });
  try {
    db.exec('PRAGMA busy_timeout=5000; PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON;');
    if (write) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS peer_threads(
          id TEXT PRIMARY KEY,
          root_message_id TEXT NOT NULL,
          site TEXT,
          task_id TEXT,
          created_by TEXT NOT NULL,
          participants_json TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS peer_messages(
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          id TEXT NOT NULL UNIQUE,
          thread_id TEXT NOT NULL REFERENCES peer_threads(id),
          parent_id TEXT,
          sender TEXT NOT NULL,
          recipients_json TEXT NOT NULL,
          kind TEXT NOT NULL CHECK(kind IN ('message','question','task_request','reply')),
          body TEXT NOT NULL,
          site TEXT,
          task_id TEXT,
          op_key TEXT NOT NULL,
          payload_hash TEXT NOT NULL,
          depth INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          UNIQUE(sender, op_key)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS peer_deliveries(
          message_id TEXT NOT NULL REFERENCES peer_messages(id),
          recipient TEXT NOT NULL,
          state TEXT NOT NULL CHECK(state IN ('unread','acked','claimed','replied')),
          acked_at TEXT,
          claimed_at TEXT,
          claimed_by_token TEXT,
          replied_at TEXT,
          reply_message_id TEXT,
          updated_at TEXT NOT NULL,
          PRIMARY KEY(message_id, recipient)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS idx_peer_deliveries_inbox ON peer_deliveries(recipient, state, message_id);
        CREATE INDEX IF NOT EXISTS idx_peer_messages_thread ON peer_messages(thread_id, seq);
      `);
    }
    return cb(db);
  } finally {
    db.close();
  }
}

const hasTables = db => Boolean(db && db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='peer_messages'").get());

function messageRecipients(msg) {
  return JSON.parse(msg.recipients_json);
}

function canAccessMessage(msg, caller) {
  if (!msg || !isPeerAgentKey(caller)) return false;
  if (msg.sender === caller) return true;
  return messageRecipients(msg).includes(caller);
}

function canAccessMessageId(db, messageId, caller) {
  if (!messageId || !isPeerAgentKey(caller)) return false;
  const row = db.prepare('SELECT sender, recipients_json FROM peer_messages WHERE id = ?').get(messageId);
  return canAccessMessage(row, caller);
}

function sanitizeDeliveryForViewer(db, msg, delivery, viewer) {
  let replyMessageId = delivery.reply_message_id || null;
  let repliedAt = delivery.replied_at || null;
  let state = delivery.state;
  if (replyMessageId && !canAccessMessageId(db, replyMessageId, viewer)) {
    replyMessageId = null;
    repliedAt = null;
    if (viewer === msg.sender && state === 'replied') {
      state = delivery.claimed_at ? 'claimed' : (delivery.acked_at ? 'acked' : 'unread');
    }
  }
  return {
    recipient: delivery.recipient,
    state,
    acked_at: delivery.acked_at || null,
    claimed_at: delivery.claimed_at || null,
    replied_at: repliedAt,
    reply_message_id: replyMessageId,
    updated_at: delivery.updated_at,
  };
}

function filterVisibleDeliveries(db, msg, viewer) {
  const rows = db.prepare('SELECT * FROM peer_deliveries WHERE message_id = ? ORDER BY recipient ASC').all(msg.id);
  const visible = viewer === msg.sender
    ? rows
    : rows.filter(d => d.recipient === viewer);
  return visible.map(d => sanitizeDeliveryForViewer(db, msg, d, viewer));
}

function formatMessage(row, deliveries = []) {
  return {
    seq: row.seq,
    id: row.id,
    thread_id: row.thread_id,
    parent_id: row.parent_id || null,
    sender: row.sender,
    recipients: messageRecipients(row),
    kind: row.kind,
    body: redact(row.body).text,
    site: row.site || null,
    task_id: row.task_id || null,
    depth: row.depth,
    created_at: row.created_at,
    deliveries,
  };
}

function checkScope(verifyScope, site, taskId) {
  if (taskId && !site) {
    throw new PeerHubError('missing_site', 'site is required when linking task_id.');
  }
  if (site && verifyScope) {
    verifyScope(site, taskId || null);
  }
}

export function listPeerAgents(env) {
  const out = BUILTIN_AGENTS.map(a => ({
    key: a.key,
    label: a.label || a.key,
    role_summary: a.roleSummary || '',
    builtin: true,
  }));
  return {
    mode: 'peer_hub_v1',
    agents: out,
    storage_ready: withPeerDb(env, false, db => hasTables(db)),
  };
}

export function sendPeerMessage({
  sender,
  to,
  kind = 'message',
  body,
  opKey,
  site = null,
  taskId = null,
  verifyTaskLink = null,
}, env) {
  if (!isPeerAgentKey(sender)) throw new PeerHubError('invalid_sender', 'Bound builtin sender identity is required.');
  if (!['message', 'question', 'task_request'].includes(kind)) {
    throw new PeerHubError('invalid_kind', 'kind must be message, question, or task_request.');
  }
  const recipients = normalizeRecipients(to, sender);
  const cleanBody = sanitizeBody(body);
  const cleanOpKey = normalizeOpKey(opKey);
  const cleanSite = site ? String(site).trim().toLowerCase() : null;
  const cleanTaskId = taskId ? String(taskId).trim().toUpperCase() : null;
  checkScope(verifyTaskLink, cleanSite, cleanTaskId);

  const payloadHash = digest(JSON.stringify({
    to: recipients, kind, body: cleanBody, site: cleanSite, task_id: cleanTaskId, parent_id: null,
  }));

  return withPeerDb(env, true, db => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const existing = db.prepare('SELECT * FROM peer_messages WHERE sender = ? AND op_key = ?').get(sender, cleanOpKey);
      if (existing) {
        if (existing.payload_hash !== payloadHash) {
          throw new PeerHubError('op_key_conflict', 'op_key already used with a different message payload.');
        }
        const msg = formatMessage(existing, filterVisibleDeliveries(db, existing, sender));
        db.exec('COMMIT');
        return { duplicate: true, message: msg };
      }
      const ts = nowIso();
      const msgId = `msg_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
      const threadId = `thr_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
      const participants = [...new Set([sender, ...recipients])].sort();
      db.prepare(`INSERT INTO peer_threads(id, root_message_id, site, task_id, created_by, participants_json, created_at, updated_at)
                  VALUES(?, ?, ?, ?, ?, ?, ?, ?)`).run(
        threadId, msgId, cleanSite, cleanTaskId, sender, JSON.stringify(participants), ts, ts,
      );
      db.prepare(`INSERT INTO peer_messages(id, thread_id, parent_id, sender, recipients_json, kind, body, site, task_id, op_key, payload_hash, depth, created_at)
                  VALUES(?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`).run(
        msgId, threadId, sender, JSON.stringify(recipients), kind, cleanBody, cleanSite, cleanTaskId, cleanOpKey, payloadHash, ts,
      );
      const insertDelivery = db.prepare(
        `INSERT INTO peer_deliveries(message_id, recipient, state, updated_at) VALUES(?, ?, 'unread', ?)`,
      );
      for (const r of recipients) insertDelivery.run(msgId, r, ts);
      const saved = db.prepare('SELECT * FROM peer_messages WHERE id = ?').get(msgId);
      const msg = formatMessage(saved, filterVisibleDeliveries(db, saved, sender));
      db.exec('COMMIT');
      return { duplicate: false, message: msg };
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      throw err;
    }
  });
}

export function replyPeerMessage({
  sender,
  parentId,
  to = null,
  body,
  opKey,
  verifyScope = null,
}, env) {
  if (!isPeerAgentKey(sender)) throw new PeerHubError('invalid_sender', 'Bound builtin sender identity is required.');
  const cleanBody = sanitizeBody(body);
  const cleanOpKey = normalizeOpKey(opKey);
  const cleanParentId = String(parentId || '').trim();
  if (!cleanParentId) throw new PeerHubError('invalid_parent', 'message_id is required.');

  return withPeerDb(env, true, db => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const parent = db.prepare('SELECT * FROM peer_messages WHERE id = ?').get(cleanParentId);
      if (!parent || !canAccessMessage(parent, sender)) {
        throw new PeerHubError('not_found', 'Not found.');
      }
      checkScope(verifyScope, parent.site, parent.task_id);

      const parentRecipients = messageRecipients(parent);
      const parentParticipants = [...new Set([parent.sender, ...parentRecipients])];
      let recipients;
      if (to === null || to === undefined) {
        recipients = parent.sender === sender
          ? parentRecipients.filter(p => p !== sender)
          : [parent.sender];
      } else {
        recipients = normalizeRecipients(to, sender);
        for (const r of recipients) {
          if (!parentParticipants.includes(r)) {
            throw new PeerHubError('audience_expansion', `Cannot expand reply recipients outside parent message participants: ${r}`);
          }
        }
      }
      if (recipients.length === 0) throw new PeerHubError('invalid_recipient', 'No valid recipient for reply.');

      const payloadHash = digest(JSON.stringify({
        to: recipients, kind: 'reply', body: cleanBody, site: parent.site, task_id: parent.task_id, parent_id: parent.id,
      }));
      const existing = db.prepare('SELECT * FROM peer_messages WHERE sender = ? AND op_key = ?').get(sender, cleanOpKey);
      if (existing) {
        if (existing.payload_hash !== payloadHash) {
          throw new PeerHubError('op_key_conflict', 'op_key already used with a different reply payload.');
        }
        const msg = formatMessage(existing, filterVisibleDeliveries(db, existing, sender));
        db.exec('COMMIT');
        return { duplicate: true, message: msg };
      }

      const nextDepth = parent.depth + 1;
      if (nextDepth > MAX_THREAD_DEPTH) {
        throw new PeerHubError('depth_limit', `Thread reply depth exceeded limit (${MAX_THREAD_DEPTH}). Start a new thread if needed.`);
      }
      const threadCount = db.prepare('SELECT COUNT(*) AS c FROM peer_messages WHERE thread_id = ?').get(parent.thread_id).c;
      if (threadCount >= MAX_THREAD_MESSAGES) {
        throw new PeerHubError('thread_limit', `Thread message count exceeded limit (${MAX_THREAD_MESSAGES}). Start a new thread if needed.`);
      }

      const ts = nowIso();
      const msgId = `msg_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
      db.prepare(`INSERT INTO peer_messages(id, thread_id, parent_id, sender, recipients_json, kind, body, site, task_id, op_key, payload_hash, depth, created_at)
                  VALUES(?, ?, ?, ?, ?, 'reply', ?, ?, ?, ?, ?, ?, ?)`).run(
        msgId, parent.thread_id, parent.id, sender, JSON.stringify(recipients), cleanBody,
        parent.site, parent.task_id, cleanOpKey, payloadHash, nextDepth, ts,
      );
      const insertDelivery = db.prepare(
        `INSERT INTO peer_deliveries(message_id, recipient, state, updated_at) VALUES(?, ?, 'unread', ?)`,
      );
      for (const r of recipients) insertDelivery.run(msgId, r, ts);

      const parentDelivery = db.prepare('SELECT * FROM peer_deliveries WHERE message_id = ? AND recipient = ?').get(parent.id, sender);
      if (parentDelivery) {
        db.prepare(`UPDATE peer_deliveries SET state = 'replied', replied_at = COALESCE(replied_at, ?), reply_message_id = COALESCE(reply_message_id, ?), updated_at = ?
                    WHERE message_id = ? AND recipient = ?`).run(ts, msgId, ts, parent.id, sender);
      }
      db.prepare('UPDATE peer_threads SET updated_at = ? WHERE id = ?').run(ts, parent.thread_id);
      const saved = db.prepare('SELECT * FROM peer_messages WHERE id = ?').get(msgId);
      const msg = formatMessage(saved, filterVisibleDeliveries(db, saved, sender));
      db.exec('COMMIT');
      return { duplicate: false, message: msg };
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      throw err;
    }
  });
}

export function getPeerInbox({ recipient, unreadOnly = true, afterSeq = 0, limit = 20, verifyScope = null }, env) {
  if (!isPeerAgentKey(recipient)) throw new PeerHubError('invalid_recipient', 'Bound builtin recipient identity is required.');
  const safeLimit = Math.min(Math.max(Number(limit) || 20, 1), 50);
  const safeAfter = Math.max(Number(afterSeq) || 0, 0);
  return withPeerDb(env, false, db => {
    if (!hasTables(db)) return { agent: recipient, items: [], next_cursor: safeAfter, has_more: false };
    const sql = unreadOnly
      ? `SELECT m.*, d.recipient AS my_recipient, d.state AS my_state, d.acked_at AS my_acked_at, d.claimed_at AS my_claimed_at,
                d.replied_at AS my_replied_at, d.reply_message_id AS my_reply_id, d.updated_at AS my_updated_at
         FROM peer_deliveries d JOIN peer_messages m ON m.id = d.message_id
         WHERE d.recipient = ? AND d.state = 'unread' AND m.seq > ?
         ORDER BY m.seq ASC LIMIT ?`
      : `SELECT m.*, d.recipient AS my_recipient, d.state AS my_state, d.acked_at AS my_acked_at, d.claimed_at AS my_claimed_at,
                d.replied_at AS my_replied_at, d.reply_message_id AS my_reply_id, d.updated_at AS my_updated_at
         FROM peer_deliveries d JOIN peer_messages m ON m.id = d.message_id
         WHERE d.recipient = ? AND m.seq > ?
         ORDER BY m.seq ASC LIMIT ?`;
    const rows = db.prepare(sql).all(recipient, safeAfter, safeLimit + 1);
    const hasMore = rows.length > safeLimit;
    const slice = hasMore ? rows.slice(0, safeLimit) : rows;
    const items = [];
    for (const r of slice) {
      if (r.site && verifyScope) {
        try {
          verifyScope(r.site, r.task_id || null);
        } catch {
          continue;
        }
      }
      const delivery = sanitizeDeliveryForViewer(db, r, {
        recipient: r.my_recipient,
        state: r.my_state,
        acked_at: r.my_acked_at,
        claimed_at: r.my_claimed_at,
        replied_at: r.my_replied_at,
        reply_message_id: r.my_reply_id,
        updated_at: r.my_updated_at,
      }, recipient);
      items.push(formatMessage(r, [delivery]));
    }
    const nextCursor = slice.length ? slice[slice.length - 1].seq : safeAfter;
    return { agent: recipient, items, next_cursor: nextCursor, has_more: hasMore };
  });
}

export function getPeerThread({ caller, threadId, verifyScope = null }, env) {
  if (!isPeerAgentKey(caller)) throw new PeerHubError('invalid_caller', 'Bound builtin identity is required.');
  return withPeerDb(env, false, db => {
    if (!hasTables(db)) throw new PeerHubError('not_found', 'Not found.');
    const thread = db.prepare('SELECT * FROM peer_threads WHERE id = ?').get(String(threadId || '').trim());
    if (!thread) throw new PeerHubError('not_found', 'Not found.');
    const msgs = db.prepare('SELECT * FROM peer_messages WHERE thread_id = ? ORDER BY seq ASC').all(thread.id);
    const visibleMsgs = msgs.filter(m => canAccessMessage(m, caller));
    if (visibleMsgs.length === 0) {
      throw new PeerHubError('not_found', 'Not found.');
    }
    checkScope(verifyScope, thread.site, thread.task_id);
    const visibleParticipants = [...new Set(
      visibleMsgs.flatMap(m => [m.sender, ...messageRecipients(m)]),
    )].sort();
    const rootVisible = visibleMsgs.some(m => m.id === thread.root_message_id);
    return {
      thread: {
        id: thread.id,
        root_message_id: rootVisible ? thread.root_message_id : null,
        site: thread.site || null,
        task_id: thread.task_id || null,
        created_by: rootVisible ? thread.created_by : null,
        participants: visibleParticipants,
        created_at: thread.created_at,
        updated_at: thread.updated_at,
      },
      messages: visibleMsgs.map(m => formatMessage(m, filterVisibleDeliveries(db, m, caller))),
    };
  });
}

export function getPeerResult({ caller, messageId, verifyScope = null }, env) {
  if (!isPeerAgentKey(caller)) throw new PeerHubError('invalid_caller', 'Bound builtin identity is required.');
  return withPeerDb(env, false, db => {
    if (!hasTables(db)) throw new PeerHubError('not_found', 'Not found.');
    const msg = db.prepare('SELECT * FROM peer_messages WHERE id = ?').get(String(messageId || '').trim());
    if (!msg || !canAccessMessage(msg, caller)) {
      throw new PeerHubError('not_found', 'Not found.');
    }
    checkScope(verifyScope, msg.site, msg.task_id);
    const replies = db.prepare('SELECT * FROM peer_messages WHERE parent_id = ? ORDER BY seq ASC')
      .all(msg.id)
      .filter(r => canAccessMessage(r, caller));
    return {
      message: formatMessage(msg, filterVisibleDeliveries(db, msg, caller)),
      replies: replies.map(r => formatMessage(r, filterVisibleDeliveries(db, r, caller))),
    };
  });
}

export function ackPeerMessage({ recipient, messageId, verifyScope = null }, env) {
  if (!isPeerAgentKey(recipient)) throw new PeerHubError('invalid_recipient', 'Bound builtin recipient identity is required.');
  return withPeerDb(env, true, db => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const msg = db.prepare('SELECT * FROM peer_messages WHERE id = ?').get(String(messageId || '').trim());
      if (!msg || !canAccessMessage(msg, recipient)) {
        throw new PeerHubError('not_found', 'Not found.');
      }
      const delivery = db.prepare('SELECT * FROM peer_deliveries WHERE message_id = ? AND recipient = ?').get(msg.id, recipient);
      if (!delivery) throw new PeerHubError('not_found', 'Not found.');
      checkScope(verifyScope, msg.site, msg.task_id);
      const ts = nowIso();
      if (delivery.state === 'unread') {
        db.prepare(`UPDATE peer_deliveries SET state = 'acked', acked_at = ?, updated_at = ? WHERE message_id = ? AND recipient = ?`)
          .run(ts, ts, delivery.message_id, recipient);
      }
      const updated = db.prepare('SELECT * FROM peer_deliveries WHERE message_id = ? AND recipient = ?').get(delivery.message_id, recipient);
      db.exec('COMMIT');
      return {
        message_id: delivery.message_id,
        recipient,
        state: updated.state,
        duplicate: delivery.state !== 'unread',
      };
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      throw err;
    }
  });
}

export function claimPeerRequest({ recipient, messageId, tokenId = '', verifyScope = null }, env) {
  if (!isPeerAgentKey(recipient)) throw new PeerHubError('invalid_recipient', 'Bound builtin recipient identity is required.');
  return withPeerDb(env, true, db => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const msg = db.prepare('SELECT * FROM peer_messages WHERE id = ?').get(String(messageId || '').trim());
      if (!msg || !canAccessMessage(msg, recipient)) {
        throw new PeerHubError('not_found', 'Not found.');
      }
      const delivery = db.prepare('SELECT * FROM peer_deliveries WHERE message_id = ? AND recipient = ?').get(msg.id, recipient);
      if (!delivery) throw new PeerHubError('not_found', 'Not found.');
      checkScope(verifyScope, msg.site, msg.task_id);
      if (msg.kind !== 'task_request') {
        throw new PeerHubError('not_claimable', 'Only task_request messages can be claimed.');
      }
      if (delivery.state === 'replied') {
        throw new PeerHubError('already_replied', 'This task_request has already been replied to.');
      }
      const ts = nowIso();
      const duplicate = delivery.state === 'claimed';
      if (!duplicate) {
        db.prepare(`UPDATE peer_deliveries SET state = 'claimed', acked_at = COALESCE(acked_at, ?), claimed_at = ?, claimed_by_token = ?, updated_at = ?
                    WHERE message_id = ? AND recipient = ?`).run(ts, ts, String(tokenId || ''), ts, msg.id, recipient);
      }
      const updated = db.prepare('SELECT * FROM peer_deliveries WHERE message_id = ? AND recipient = ?').get(msg.id, recipient);
      const visible = sanitizeDeliveryForViewer(db, msg, updated, recipient);
      db.exec('COMMIT');
      return {
        message_id: msg.id,
        thread_id: msg.thread_id,
        recipient,
        state: visible.state,
        duplicate,
        ack_only: true,
        grants_task_execution: false,
        note: 'Message receipt acknowledgement only; not equivalent to dispatch_followup task execution authorization.',
        message: formatMessage(msg, [visible]),
      };
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      throw err;
    }
  });
}

const peerSpec = (title, description, inputSchema, readOnlyHint, idempotentHint = true) => ({
  title,
  description,
  inputSchema,
  annotations: { readOnlyHint, destructiveHint: false, idempotentHint, openWorldHint: false },
});

const wrapPeerCall = fn => async args => {
  try {
    const value = await fn(args);
    return { content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value };
  } catch (err) {
    if (err instanceof PeerHubError) {
      return { isError: true, content: [{ type: 'text', text: `${err.code}: ${safeClean(err.message).slice(0, 200)}` }] };
    }
    const msg = typeof err?.code === 'string'
      ? 'Operation unavailable; check the server configuration.'
      : safeClean(err?.message || 'error').slice(0, 200);
    return { isError: true, content: [{ type: 'text', text: msg }] };
  }
};

export function registerPeerHubTools(registerTool, {
  principal,
  env = null,
  getEnv = null,
  getActiveManagedPolicy,
  resolveSite,
  readTask,
  taskMatchesSite,
  listReadyTasks = null,
  siteArg,
  taskIdArg,
}) {
  const isManaged = principal?.permission === 'custom' && Boolean(principal?.policy);
  const policy = isManaged ? principal.policy : null;
  if (!isManaged || !policy || !isPeerAgentKey(policy.agentKey)) {
    return { registered: [] };
  }
  const capSet = new Set(policy.capabilities || []);
  if (!capSet.has('tasks.read')) {
    return { registered: [] };
  }
  const readEnv = () => (typeof getEnv === 'function' ? getEnv() : env);
  const requireLivePolicy = (write = false) => {
    const live = getActiveManagedPolicy(principal.id, policy.transport, readEnv());
    const liveMatch = live
      && live.revision === policy.revision
      && live.agentKey === policy.agentKey
      && isPeerAgentKey(live.agentKey);
    const liveSet = liveMatch ? new Set(live.capabilities || []) : null;
    if (!liveSet || !liveSet.has('tasks.read')) {
      throw new PeerHubError('unauthorized', 'Permission denied or token policy revoked/updated.');
    }
    if (write && !(liveSet.has('tasks.propose') || liveSet.has('tasks.report'))) {
      throw new PeerHubError('unauthorized', 'Permission denied: peer-hub write requires live tasks.read and tasks.propose/tasks.report.');
    }
    return live;
  };
  const verifyScope = (domain, tid = null) => {
    let resolved;
    try {
      resolved = resolveSite(domain);
    } catch {
      throw new PeerHubError('invalid_scope', 'Site is outside the authorized ops allowlist.');
    }
    if (tid) {
      let task;
      try {
        task = readTask(tid);
      } catch {
        throw new PeerHubError('invalid_scope', 'Linked task not found or outside the specified authorized site.');
      }
      if (!task || !taskMatchesSite(task, resolved)) {
        throw new PeerHubError('invalid_scope', 'Linked task is outside the specified authorized site.');
      }
    }
  };

  const registered = [];
  const add = (name, toolSpec, fn) => {
    if (registerTool(name, toolSpec, wrapPeerCall(fn)) !== false) {
      registered.push(name);
    }
  };

  add('agent_list', peerSpec('List peer collaboration agents',
    'List the four builtin peer agents (huangdou, landun, antigravity, dun), your authenticated self key, and whether peer-hub storage is ready.',
    z.object({}).strict(), true), () => {
    const live = requireLivePolicy(false);
    return {
      self: live.agentKey,
      ...listPeerAgents(readEnv()),
    };
  });

  add('agent_inbox', peerSpec('Read peer messages addressed to you',
    'Read only messages addressed to your authenticated builtin agent identity. Supports unread_only filter, cursor (after_seq), limit, and optional include_ready_tasks (default false) to include authorized actionable task summaries without raw bodies.',
    z.object({
      unread_only: z.boolean().optional(),
      after_seq: z.number().int().min(0).optional(),
      limit: z.number().int().min(1).max(50).optional(),
      include_ready_tasks: z.boolean().optional(),
    }).strict(), true), v => {
    const live = requireLivePolicy(false);
    const inbox = getPeerInbox({
      recipient: live.agentKey,
      unreadOnly: v.unread_only ?? true,
      afterSeq: v.after_seq ?? 0,
      limit: v.limit ?? 20,
      verifyScope,
    }, readEnv());
    if (v.include_ready_tasks !== true) {
      return inbox;
    }
    const readyPayload = typeof listReadyTasks === 'function'
      ? listReadyTasks({ agentKey: live.agentKey, limit: v.limit ?? 20, env: readEnv() })
      : { ready_tasks: [], ready_tasks_total: 0, dependency_notices: [] };
    return {
      ...inbox,
      ready_tasks: readyPayload?.ready_tasks || [],
      ready_tasks_total: readyPayload?.ready_tasks_total ?? (readyPayload?.ready_tasks?.length || 0),
      ...(readyPayload?.dependency_notices?.length ? { dependency_notices: readyPayload.dependency_notices } : {}),
    };
  });

  add('agent_thread', peerSpec('Read a peer message thread',
    'Read only messages you sent or received inside a thread. Non-participants receive not_found.',
    z.object({ thread_id: z.string().trim().min(4).max(80) }).strict(), true), v => {
    const live = requireLivePolicy(false);
    return getPeerThread({
      caller: live.agentKey,
      threadId: v.thread_id,
      verifyScope,
    }, readEnv());
  });

  add('agent_result', peerSpec('Read a peer message and its replies',
    'Read a single message and only direct replies where your authenticated agent identity is sender or recipient.',
    z.object({ message_id: z.string().trim().min(4).max(80) }).strict(), true), v => {
    const live = requireLivePolicy(false);
    return getPeerResult({
      caller: live.agentKey,
      messageId: v.message_id,
      verifyScope,
    }, readEnv());
  });

  const canPeerWrite = capSet.has('tasks.propose') || capSet.has('tasks.report');
  if (canPeerWrite) {
    const peerOpKey = z.string().regex(/^[a-zA-Z0-9._:-]{4,80}$/);
    const peerSiteSchema = siteArg || z.string().regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/i);
    const peerTaskIdSchema = taskIdArg || z.string().regex(/^T-\d{4,}$/);

    add('agent_send', peerSpec('Send a peer message or task request',
      'Send a non-secret message, question, or task_request to 1-3 explicit non-self builtin peer agents. Does not bypass task approval or publish gates; task_id requires matching authorized site.',
      z.object({
        to: z.union([z.string().trim().min(1).max(40), z.array(z.string().trim().min(1).max(40)).min(1).max(MAX_RECIPIENTS)]),
        kind: z.enum(['message', 'question', 'task_request']).optional(),
        body: z.string().trim().min(1).max(MAX_BODY_CHARS),
        op_key: peerOpKey,
        site: peerSiteSchema.optional(),
        task_id: peerTaskIdSchema.optional(),
      }).strict(), false), v => {
      const live = requireLivePolicy(true);
      return sendPeerMessage({
        sender: live.agentKey,
        to: v.to,
        kind: v.kind || 'message',
        body: v.body,
        opKey: v.op_key,
        site: v.site || null,
        taskId: v.task_id || null,
        verifyTaskLink: verifyScope,
      }, readEnv());
    });

    add('agent_reply', peerSpec('Reply inside a peer thread',
      'Reply to a message you sent or received. Cannot expand recipients outside that parent message sender/recipients.',
      z.object({
        message_id: z.string().trim().min(4).max(80),
        body: z.string().trim().min(1).max(MAX_BODY_CHARS),
        op_key: peerOpKey,
        to: z.array(z.string().trim().min(1).max(40)).min(1).max(MAX_RECIPIENTS).optional(),
      }).strict(), false), v => {
      const live = requireLivePolicy(true);
      return replyPeerMessage({
        sender: live.agentKey,
        parentId: v.message_id,
        to: v.to,
        body: v.body,
        opKey: v.op_key,
        verifyScope,
      }, readEnv());
    });

    add('agent_ack', peerSpec('Acknowledge a peer inbox message',
      'Mark a message in your inbox as acknowledged (idempotent).',
      z.object({ message_id: z.string().trim().min(4).max(80) }).strict(), false), v => {
      const live = requireLivePolicy(true);
      return ackPeerMessage({
        recipient: live.agentKey,
        messageId: v.message_id,
        verifyScope,
      }, readEnv());
    });

    add('agent_claim', peerSpec('Acknowledge receipt of a peer task_request',
      'Mark a task_request addressed to you as received/claimed (idempotent). Receipt acknowledgement only; NOT equivalent to dispatch_followup task execution authorization.',
      z.object({ message_id: z.string().trim().min(4).max(80) }).strict(), false), v => {
      const live = requireLivePolicy(true);
      return claimPeerRequest({
        recipient: live.agentKey,
        messageId: v.message_id,
        tokenId: principal.id,
        verifyScope,
      }, readEnv());
    });
  }

  return { registered };
}
