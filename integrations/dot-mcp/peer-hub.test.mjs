import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  listPeerAgents,
  sendPeerMessage,
  replyPeerMessage,
  getPeerInbox,
  getPeerThread,
  getPeerResult,
  ackPeerMessage,
  claimPeerRequest,
  MAX_RECIPIENTS,
  MAX_THREAD_DEPTH,
  MAX_THREAD_MESSAGES,
  MAX_BODY_BYTES,
} from './peer-hub.mjs';
import { TOOL_CAPABILITY_RULES } from './mcp-policy.mjs';

const PEERS = ['huangdou', 'landun', 'antigravity', 'dun'];

function tempEnv(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inf-peer-hub-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { JOT_DATA: dir };
}

test('peer-hub policy rules require read for inbox and propose/report for writes', () => {
  for (const name of ['agent_list', 'agent_inbox', 'agent_thread', 'agent_result']) {
    assert.deepEqual(TOOL_CAPABILITY_RULES[name], ['tasks.read']);
  }
  for (const name of ['agent_send', 'agent_reply', 'agent_ack', 'agent_claim']) {
    assert.deepEqual(TOOL_CAPABILITY_RULES[name], ['tasks.propose', 'tasks.report']);
  }
});

test('strict whitelist rejects self-send, empty recipients, custom agent_<hex>, and >3 recipients', (t) => {
  const env = tempEnv(t);
  assert.equal(MAX_RECIPIENTS, 3);
  assert.throws(() => sendPeerMessage({
    sender: 'huangdou', to: 'huangdou', body: 'self', opKey: 'self-01',
  }, env), err => err.code === 'invalid_recipient');
  assert.throws(() => sendPeerMessage({
    sender: 'huangdou', to: [], body: 'empty', opKey: 'empty-01',
  }, env), err => err.code === 'invalid_recipient');
  assert.throws(() => sendPeerMessage({
    sender: 'huangdou', to: 'agent_0123456789ab', body: 'custom', opKey: 'custom-01',
  }, env), err => err.code === 'invalid_recipient');
  assert.throws(() => sendPeerMessage({
    sender: 'agent_0123456789ab', to: 'dun', body: 'custom sender', opKey: 'custom-02',
  }, env), err => err.code === 'invalid_sender');
  assert.throws(() => sendPeerMessage({
    sender: 'huangdou', to: 'unknown_role', body: 'unknown', opKey: 'unk-01',
  }, env), err => err.code === 'invalid_recipient');
  assert.throws(() => sendPeerMessage({
    sender: 'huangdou', to: ['landun', 'dun', 'antigravity', 'huangdou'], body: 'includes self', opKey: 'inc-self-01',
  }, env), err => err.code === 'invalid_recipient');
});

test('all 12 directed peer pairs can send, read inbox, and reply with strict isolation', (t) => {
  const env = tempEnv(t);
  const initial = listPeerAgents(env);
  assert.equal(initial.storage_ready, false);
  assert.equal(initial.agents.length, 4);

  let idx = 0;
  for (const sender of PEERS) {
    for (const recipient of PEERS) {
      if (sender === recipient) continue;
      idx += 1;
      const opKey = `pair-${idx}-${sender}-to-${recipient}`;
      const sent = sendPeerMessage({
        sender,
        to: recipient,
        kind: 'question',
        body: `Hello from ${sender} to ${recipient} #${idx}`,
        opKey,
      }, env);
      assert.equal(sent.duplicate, false);
      assert.equal(sent.message.sender, sender);
      assert.deepEqual(sent.message.recipients, [recipient]);
      assert.equal(sent.message.op_key, undefined);
      assert.equal(sent.message.payload_hash, undefined);

      // Recipient sees it in inbox; unrelated peers do not
      const inbox = getPeerInbox({ recipient, unreadOnly: true }, env);
      assert.ok(inbox.items.some(m => m.id === sent.message.id));

      const others = PEERS.filter(p => p !== sender && p !== recipient);
      for (const outsider of others) {
        const outInbox = getPeerInbox({ recipient: outsider, unreadOnly: true }, env);
        assert.ok(!outInbox.items.some(m => m.id === sent.message.id));
        assert.throws(() => getPeerThread({ caller: outsider, threadId: sent.message.thread_id }, env), err => err.code === 'not_found');
        assert.throws(() => getPeerResult({ caller: outsider, messageId: sent.message.id }, env), err => err.code === 'not_found');
        assert.throws(() => replyPeerMessage({
          sender: outsider,
          parentId: sent.message.id,
          body: 'I should not be allowed here',
          opKey: `bad-reply-${idx}-${outsider}`,
        }, env), err => err.code === 'not_found');
        assert.throws(() => ackPeerMessage({
          recipient: outsider,
          messageId: sent.message.id,
        }, env), err => err.code === 'not_found');
      }

      // Cannot expand recipients outside parent message participants
      assert.throws(() => replyPeerMessage({
        sender: recipient,
        parentId: sent.message.id,
        to: [sender, others[0]],
        body: 'Attempting audience expansion',
        opKey: `expand-${idx}`,
      }, env), err => err.code === 'audience_expansion');

      // Recipient replies normally
      const rep = replyPeerMessage({
        sender: recipient,
        parentId: sent.message.id,
        body: `Reply from ${recipient} to ${sender} #${idx}`,
        opKey: `reply-${idx}-${recipient}`,
      }, env);
      assert.equal(rep.duplicate, false);
      assert.equal(rep.message.kind, 'reply');
      assert.deepEqual(rep.message.recipients, [sender]);

      // Result view shows original + reply for sender
      const res = getPeerResult({ caller: sender, messageId: sent.message.id }, env);
      assert.equal(res.replies.length, 1);
      assert.equal(res.replies[0].id, rep.message.id);
    }
  }
  assert.equal(idx, 12);
  assert.equal(listPeerAgents(env).storage_ready, true);
});

test('broadcast then private reply hides reply and reply_message_id from unauthorized peers', (t) => {
  const env = tempEnv(t);
  const bcast = sendPeerMessage({
    sender: 'huangdou',
    to: ['antigravity', 'dun', 'landun'],
    kind: 'question',
    body: 'Broadcast to all three peers',
    opKey: 'bcast-priv-01',
  }, env);

  // B (antigravity) privately replies to A (huangdou) only
  const privReply = replyPeerMessage({
    sender: 'antigravity',
    parentId: bcast.message.id,
    to: ['huangdou'],
    body: 'Private answer just for huangdou',
    opKey: 'bcast-priv-reply-1',
  }, env);

  // C (dun) sees the broadcast message, NOT B's private reply or B's delivery row
  const dunThread = getPeerThread({ caller: 'dun', threadId: bcast.message.thread_id }, env);
  assert.equal(dunThread.messages.length, 1);
  assert.equal(dunThread.messages[0].id, bcast.message.id);
  assert.equal(dunThread.messages[0].deliveries.length, 1);
  assert.equal(dunThread.messages[0].deliveries[0].recipient, 'dun');
  assert.equal(dunThread.messages[0].deliveries[0].reply_message_id, null);

  const dunResult = getPeerResult({ caller: 'dun', messageId: bcast.message.id }, env);
  assert.equal(dunResult.replies.length, 0);

  // C cannot guess private reply ID to read or reply
  assert.throws(() => getPeerResult({ caller: 'dun', messageId: privReply.message.id }, env), err => err.code === 'not_found');
  assert.throws(() => replyPeerMessage({
    sender: 'dun',
    parentId: privReply.message.id,
    body: 'Trying to hijack private branch',
    opKey: 'bcast-priv-hijack-1',
  }, env), err => err.code === 'not_found');

  // If D (landun) privately replies to C (dun), even original sender A (huangdou) must NOT see reply_message_id
  const sideReply = replyPeerMessage({
    sender: 'landun',
    parentId: bcast.message.id,
    to: ['dun'],
    body: 'Private side note to dun only',
    opKey: 'bcast-side-reply-1',
  }, env);
  const hdResult = getPeerResult({ caller: 'huangdou', messageId: bcast.message.id }, env);
  assert.ok(!hdResult.replies.some(r => r.id === sideReply.message.id));
  const landunDelivForHd = hdResult.message.deliveries.find(d => d.recipient === 'landun');
  assert.equal(landunDelivForHd.reply_message_id, null);
  assert.equal(landunDelivForHd.replied_at, null);
});

test('idempotency, conflict rejection, claim semantics, depth limit, and thread message cap', (t) => {
  const env = tempEnv(t);
  const plain = sendPeerMessage({
    sender: 'huangdou',
    to: 'antigravity',
    kind: 'message',
    body: 'FYI only',
    opKey: 'plain-msg-01',
  }, env);
  assert.throws(() => claimPeerRequest({ recipient: 'antigravity', messageId: plain.message.id }, env), err => err.code === 'not_claimable');

  // Duplicate same op_key + payload returns original
  const dup = sendPeerMessage({
    sender: 'huangdou',
    to: 'antigravity',
    kind: 'message',
    body: 'FYI only',
    opKey: 'plain-msg-01',
  }, env);
  assert.equal(dup.duplicate, true);
  assert.equal(dup.message.id, plain.message.id);

  // Conflict same op_key + different payload throws
  assert.throws(() => sendPeerMessage({
    sender: 'huangdou',
    to: 'antigravity',
    kind: 'message',
    body: 'Changed text',
    opKey: 'plain-msg-01',
  }, env), err => err.code === 'op_key_conflict');

  // task_id without site rejected
  assert.throws(() => sendPeerMessage({
    sender: 'huangdou',
    to: 'dun',
    kind: 'task_request',
    body: 'Check T-1001',
    taskId: 'T-1001',
    opKey: 'missing-site-01',
  }, env), err => err.code === 'missing_site');

  // Sensitive text rejected
  assert.throws(() => sendPeerMessage({
    sender: 'huangdou',
    to: 'dun',
    kind: 'message',
    body: 'Here is -----BEGIN PRIVATE KEY----- secret',
    opKey: 'secret-block-01',
  }, env), err => err.code === 'sensitive_text');

  // Oversized body rejected
  assert.throws(() => sendPeerMessage({
    sender: 'huangdou',
    to: 'dun',
    kind: 'message',
    body: 'x'.repeat(MAX_BODY_BYTES + 1),
    opKey: 'big-body-01',
  }, env), err => err.code === 'invalid_body');

  // Claim idempotency and explicit non-execution semantics
  const req = sendPeerMessage({
    sender: 'huangdou',
    to: 'dun',
    kind: 'task_request',
    body: 'Please independently verify site-a.example T-1001.',
    opKey: 'task-req-01',
  }, env);
  const c1 = claimPeerRequest({ recipient: 'dun', messageId: req.message.id, tokenId: 'tok_dun' }, env);
  assert.equal(c1.state, 'claimed');
  assert.equal(c1.duplicate, false);
  assert.equal(c1.ack_only, true);
  assert.equal(c1.grants_task_execution, false);
  const c2 = claimPeerRequest({ recipient: 'dun', messageId: req.message.id, tokenId: 'tok_dun' }, env);
  assert.equal(c2.duplicate, true);

  // Depth limit blocks infinite loops
  let lastId = req.message.id;
  for (let d = 1; d <= MAX_THREAD_DEPTH; d++) {
    const sender = d % 2 === 1 ? 'dun' : 'huangdou';
    const next = replyPeerMessage({
      sender,
      parentId: lastId,
      body: `hop ${d}`,
      opKey: `hop-test-${d}`,
    }, env);
    lastId = next.message.id;
  }
  assert.throws(() => replyPeerMessage({
    sender: 'dun',
    parentId: lastId,
    body: 'one hop too many',
    opKey: 'hop-test-overflow',
  }, env), err => err.code === 'depth_limit');

  // Thread total message limit blocks flooding at shallow depth
  const floodRoot = sendPeerMessage({
    sender: 'huangdou',
    to: 'antigravity',
    kind: 'question',
    body: 'Root for flood cap test',
    opKey: 'flood-root-01',
  }, env);
  for (let i = 1; i < MAX_THREAD_MESSAGES; i++) {
    replyPeerMessage({
      sender: 'antigravity',
      parentId: floodRoot.message.id,
      body: `reply ${i}`,
      opKey: `flood-rep-${i}`,
    }, env);
  }
  assert.throws(() => replyPeerMessage({
    sender: 'antigravity',
    parentId: floodRoot.message.id,
    body: 'overflow',
    opKey: 'flood-rep-overflow',
  }, env), err => err.code === 'thread_limit');
});
