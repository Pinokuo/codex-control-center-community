import assert from 'node:assert/strict';
import { appendFile, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { activityMonitor, completionSettleMs, mergeActivity, reduceActivity } from '../src/activity.mjs';
import { accountBilling, classify, executionError, quotaInterrupted, spendingRestriction, statusEvidence } from '../src/model.mjs';

const now = Date.now();
const event = (type, fields = {}, offset = 0) => ({
  timestamp: new Date(now + offset).toISOString(), type: 'event_msg', payload: { type, turn_id: 'new', ...fields },
});
const start = event('task_started', {}, -10);
const thread = { id: 'conversation', cwd: 'C:\\Fixture\\Dashboard', availability: 'current',
  turn: { id: 'new', status: 'interrupted', startedAt: now / 1000 - 1, completedAt: null }, threadStatus: { type: 'notLoaded' } };

test('a real start supersedes a provisional native interruption, then goes unknown if activity stops', () => {
  assert.equal(reduceActivity(null, event('agent_message')), null);
  const local = reduceActivity(null, start);
  assert.equal(classify(mergeActivity(thread, local, now)), 'running');
  assert.equal(classify(mergeActivity(thread, local, now + 121_000)), 'unknown');
  assert.equal(mergeActivity(thread, local, now + 121_000).staleRunningAt, local.at);
  assert.equal(classify(mergeActivity({ ...thread, turn: null, availability: 'other' }, local, now)), 'running');
  assert.equal(classify(mergeActivity({ ...thread, turn: null, availability: 'unknown' }, local, now)), 'unknown');
  assert.equal(classify(mergeActivity({ ...thread, turn: { ...thread.turn, status: 'completed', completedAt: now / 1000 } }, local, now)), 'running');
  assert.equal(classify(mergeActivity({ ...thread, turn: { id: 'newer', status: 'completed', startedAt: now / 1000 + 1 } }, local, now)), 'completed');
});

test('a quiet running turn retains its last evidence through a hibernation gap and then completes', () => {
  const local = reduceActivity(null, start);
  const wake = now + 30 * 60_000;
  assert.equal(classify(mergeActivity(thread, local, now)), 'running');
  const stale = mergeActivity(thread, local, wake);
  assert.equal(classify(stale), 'unknown');
  assert.equal(stale.staleRunningAt, local.at);
  assert.equal(quotaInterrupted(stale.turn), false);
  assert.equal(mergeActivity({ ...thread, turn: null, availability: 'other' }, local, wake).staleRunningAt, local.at);
  const completed = reduceActivity(local, event('task_complete', { last_agent_message: 'Done.' }, wake - now));
  const verified = mergeActivity(thread, completed, wake + completionSettleMs);
  assert.equal(classify(verified), 'completed');
  assert.equal(verified.staleRunningAt, null);
});

test('a bounded rollout tail can recover the verified turn from a matching item', () => {
  const hint = { id: 'new', status: 'interrupted', startedAt: (now - 1000) / 1000 };
  const item = event('item_completed', { thread_id: 'thread', turn_id: hint.id });
  assert.equal(reduceActivity(null, item, 'different', hint), null);
  assert.equal(reduceActivity(null, item, 'thread', { ...hint, completedAt: now / 1000 }), null);
  const local = reduceActivity(null, item, 'thread', hint);
  assert.equal(classify(mergeActivity(thread, local, now + 100)), 'running');
  assert.equal(mergeActivity(thread, local, now + 180_000).staleRunningAt, now);
});

test('a rollout cannot start or end another thread', () => {
  assert.equal(reduceActivity(null, event('task_started', { thread_id: 'different' }), thread.id), null);
  assert.equal(reduceActivity(null, event('task_complete', { thread_id: 'different' }), thread.id), null);
});

test('actual item progress extends freshness only for the verified thread and active turn', () => {
  const original = reduceActivity(null, start);
  const other = event('item_completed', { thread_id: 'other' }, 119_000);
  const wrongTurn = event('item_completed', { thread_id: thread.id, turn_id: 'old' }, 119_000);
  const correct = event('item_completed', { thread_id: thread.id }, 119_000);
  for (const row of [other, wrongTurn, event('token_count', {}, 119_000)]) {
    assert.equal(reduceActivity(original, row, thread.id), original);
  }
  const local = reduceActivity(original, correct, thread.id);
  assert.equal(classify(mergeActivity(thread, local, now + 121_000)), 'running');
  assert.equal(classify(mergeActivity(thread, local, now + 240_000)), 'unknown');
});

test('same-turn native completion cannot supersede failure; a successful new turn can', () => {
  const started = reduceActivity(null, start);
  const failed = reduceActivity(started, event('error', { codex_error_info: 'usage_limit_exceeded', message: 'Usage limit reached.' }));
  assert.equal(classify(mergeActivity(thread, failed, now)), 'quota');
  const completed = { ...thread, turn: { ...thread.turn, status: 'completed', completedAt: now / 1000 + 1 } };
  assert.equal(classify(mergeActivity(completed, failed, now)), 'quota');
  const newer = { ...completed, turn: { ...completed.turn, id: 'later', startedAt: now / 1000 + 5 } };
  assert.equal(classify(mergeActivity(newer, failed, now)), 'completed');
  const prior = { ...thread, turn: { ...thread.turn, status: 'failed', error: { codexErrorInfo: 'usageLimitExceeded' } } };
  const next = reduceActivity(failed, event('task_started', { turn_id: 'continued' }, 2));
  const done = reduceActivity(next, event('task_complete', { turn_id: 'continued', last_agent_message: 'Done.' }, 3));
  assert.equal(classify(mergeActivity(prior, done, now + completionSettleMs + 3)), 'completed');
});

test('completion, interruption and structured quota errors use the same turn identity', () => {
  const local = reduceActivity(null, start);
  assert.equal(reduceActivity(local, event('task_complete', { turn_id: 'old' })), local);
  const done = reduceActivity(local, event('task_complete', { last_agent_message: 'Done.' }));
  assert.equal(classify(mergeActivity(thread, done, now)), 'running');
  assert.equal(classify(mergeActivity(thread, done, now + completionSettleMs)), 'completed');
  assert.equal(classify(mergeActivity(thread, reduceActivity(local, event('turn_aborted')), now)), 'interrupted');
  const failed = reduceActivity(local, event('error', { codex_error_info: 'usage_limit_exceeded', message: 'Usage limit reached.' }));
  assert.equal(classify(mergeActivity(thread, reduceActivity(failed, event('task_complete', {}, 1)), now)), 'quota');
});

test('late quota errors attach to a provisional turn but never to a different turn', () => {
  const ended = reduceActivity(reduceActivity(null, start), event('task_complete'));
  const incomplete = { ...thread, turn: { ...thread.turn, status: 'completed', completedAt: now / 1000 } };
  assert.equal(classify(mergeActivity(incomplete, ended, now)), 'running');
  assert.equal(classify(mergeActivity(incomplete, ended, now + 20_000)), 'running');
  assert.equal(classify(mergeActivity(incomplete, ended, now + 121_000)), 'unknown');
  assert.equal(classify(mergeActivity(incomplete, reduceActivity(null, event('task_complete')), now)), 'unknown');
  const late = event('error', { turn_id: undefined, codex_error_info: 'usage_limit_exceeded', message: 'Usage limit reached.' }, 20_000);
  const failed = reduceActivity(ended, late);
  assert.equal(classify(mergeActivity(incomplete, failed, now + 20_000)), 'quota');
  assert.equal(quotaInterrupted(failed), true);
  const next = reduceActivity(ended, event('task_started', { turn_id: 'next' }, 1));
  assert.equal(reduceActivity(next, { ...late, payload: { ...late.payload, turn_id: 'new' } }), next);
  const manual = reduceActivity(reduceActivity(null, start), event('turn_aborted'));
  assert.equal(quotaInterrupted(reduceActivity(manual, late)), false);
});

test('historical terminal shape replays quota and workspace-credit failures, including tail-only startup', () => {
  const terminal = error => event('task_complete', { last_agent_message: null, error });
  const input = { codex_error_info: 'usage_limit_exceeded', message: 'Usage limit reached. Try again later.' };
  for (const initial of [null, reduceActivity(null, start)]) {
    const limited = mergeActivity(thread, reduceActivity(initial, terminal(input)), now);
    const uncertain = mergeActivity(thread, reduceActivity(initial, terminal({
      ...input, message: 'Your workspace is out of credits. Add more credits.',
    })), now);
    assert.equal(classify(limited), 'quota');
    assert.equal(quotaInterrupted(limited.turn), true);
    assert.equal(classify(uncertain), 'interrupted');
    assert.equal(quotaInterrupted(uncertain.turn), false);
  }
  assert.equal(classify({ ...thread, turn: { status: 'completed', error: { codexErrorInfo: 'usageLimitExceeded' } } }), 'quota');
});

test('workspace billing, ordinary quota and ambiguous errors have sanitized evidence and cannot recolor newer work', () => {
  const recorded = reduceActivity(null, event('task_complete', {
    error: { codex_error_info: 'usage_limit_exceeded', message: 'Your workspace is out of credits. Private ID secret-marker.' },
  }));
  const billing = mergeActivity(thread, recorded, now);
  const detail = statusEvidence(billing, 'interrupted', new Date(now).toISOString()).reason;
  assert.match(detail, /was out of credits/);
  assert.match(detail, /cause is uncertain/);
  assert.doesNotMatch(detail, /secret-marker/);
  const next = reduceActivity(recorded, event('task_started', { turn_id: 'newer' }, 100));
  assert.equal(classify(mergeActivity(billing, next, now + 100)), 'running');
  const completed = reduceActivity(next, event('task_complete', { turn_id: 'newer', last_agent_message: 'Done.' }, 110));
  assert.equal(classify(mergeActivity(billing, completed, now + 110 + completionSettleMs)), 'completed');
  for (const [message, status] of [['Your workspace credit balance could not be inspected.', 'interrupted'], ['', 'interrupted'],
    ['Usage limit reached. Try again later.', 'quota']]) {
    const turn = { status: 'failed', error: executionError({ codexErrorInfo: 'usageLimitExceeded', message }) };
    assert.equal(classify({ ...thread, turn }), status);
    assert.equal(quotaInterrupted(turn), message.startsWith('Usage limit'));
  }
});

test('workspace-credit depletion requires contemporaneous exact-turn quota evidence', () => {
  const terminal = event('task_complete', { error: { codex_error_info: 'usage_limit_exceeded',
    message: 'Your workspace is out of credits. Private error body.' } }, 3);
  const credits = { limit_id: 'premium', credits: { has_credits: false }, rate_limit_reached_type: 'workspace_owner_credits_depleted' };
  const tick = (rate_limits, offset = 0, fields = {}) => event('token_count', { rate_limits, ...fields }, offset);
  const replay = (...rows) => rows.reduce((local, row) => reduceActivity(local, row, thread.id, thread.turn), null);
  const windows = (short, week = 20) => ({ primary: { window_minutes: 300, used_percent: short },
    secondary: { window_minutes: 10080, used_percent: week } });
  const native = { ...thread, turn: { ...thread.turn, status: 'failed', error: executionError(terminal.payload.error) } };
  for (const [snapshot, status, eligible] of [
    [windows(100), 'quota', true], [windows(99, 100), 'quota', true], [windows(99), 'interrupted', false],
    [{ ...windows(100), spend_control_reached: true }, 'billing', false],
    [{ ...windows(100), ordinary_usage_allowed: true }, 'interrupted', false],
  ]) {
    const local = replay(start, tick(snapshot), tick(credits, 1), terminal);
    const merged = mergeActivity(native, local, now + 3);
    assert.equal(classify(merged), status);
    assert.equal(quotaInterrupted(merged.turn), eligible);
    assert.doesNotMatch(statusEvidence(merged, status).reason, /Private error body/);
    assert.equal(local.error.evidenceAt, now + 1);
    if (eligible) assert.match(statusEvidence(merged, status).reason, /workspace_owner_credits_depleted/);
  }
  const old = replay(start, tick(windows(100), -1), tick(credits, 1),
    { ...terminal, timestamp: new Date(now + 61_000).toISOString() });
  assert.equal(classify(mergeActivity(thread, old, now + 61_000)), 'interrupted');
  const wrongTurn = replay(start, tick(windows(100), 0, { turn_id: 'different' }), tick(credits, 1), terminal);
  assert.equal(classify(mergeActivity(thread, wrongTurn, now + 3)), 'interrupted');
  const wrongWindow = replay(start, tick({ ...windows(100), limit_id: 'premium' }), tick(credits, 1), terminal);
  assert.equal(classify(mergeActivity(thread, wrongWindow, now + 3)), 'interrupted');
  assert.equal(classify(mergeActivity(thread, replay(terminal), now + 3)), 'interrupted');
  assert.equal(accountBilling({ spendControlReached: false, rateLimitReachedType: credits.rate_limit_reached_type }), false);
  assert.equal(spendingRestriction({ spendControlReached: false, rateLimitReachedType: credits.rate_limit_reached_type }), true);
  assert.equal(accountBilling({ rateLimitReachedType: 'workspace_owner_usage_limit_reached' }), true);
  assert.equal(classify({ ...thread, turn: { error: executionError({ codex_error_info: 'payment_required' }) } }), 'billing');
});

test('verified rollouts follow appended complete records and stop tracking after account scope changes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codex-activity-test-'));
  const rollout = join(root, 'rollout-conversation.jsonl');
  const monitor = activityMonitor(root);
  const tracked = { ...thread, rollout };
  try {
    await writeFile(rollout, JSON.stringify({ type: 'session_meta', payload: { id: thread.id, cwd: thread.cwd } }) + '\n' +
      JSON.stringify(start) + '\n');
    await monitor.update([tracked]);
    assert.equal(classify(monitor.apply([tracked])[0]), 'running');
    const terminal = event('task_complete', { error: { codex_error_info: 'usage_limit_exceeded', message: 'Usage limit reached.' } });
    await appendFile(rollout, JSON.stringify(terminal).slice(0, -1));
    await monitor.poll();
    assert.equal(classify(monitor.apply([tracked])[0]), 'running');
    await appendFile(rollout, '}\n');
    await monitor.poll();
    assert.equal(classify(monitor.apply([tracked])[0]), 'quota');
    const restarted = activityMonitor(root);
    await restarted.update([tracked]);
    assert.equal(classify(restarted.apply([tracked])[0]), 'quota');
    await restarted.update([]);
    await monitor.update([{ ...tracked, availability: 'unknown' }]);
    assert.equal(classify(monitor.apply([tracked])[0]), 'unknown');
  } finally {
    await monitor.update([]);
    await rm(root, { recursive: true, force: true });
  }
});

test('other-account rollouts refresh exact status and keep last verified evidence during read failures', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codex-other-activity-test-'));
  const rollout = join(root, 'rollout-conversation.jsonl');
  const unavailable = join(root, 'unavailable.jsonl');
  const monitor = activityMonitor(root);
  const tracked = { ...thread, rollout, turn: null, availability: 'other' };
  const read = () => monitor.apply([tracked])[0];
  try {
    await writeFile(rollout, [
      { type: 'session_meta', payload: { id: tracked.id, cwd: tracked.cwd } },
      start,
      event('agent_message', { message: 'x'.repeat(2 * 1024 * 1024) }),
    ].map(row => JSON.stringify(row) + '\n').join(''));
    await monitor.update([tracked]);
    assert.equal(classify(read()), 'running');
    assert.equal(statusEvidence(read(), 'running').at, now);
    const outcomeAt = new Date().toISOString();
    await appendFile(rollout, JSON.stringify({ ...event('task_complete', {
      error: { codex_error_info: 'usage_limit_exceeded', message: 'Usage limit reached.' },
    }), timestamp: outcomeAt }) + '\n');
    await monitor.poll();
    assert.equal(classify(read()), 'quota');
    assert.equal(read().availability, 'other');
    await rename(rollout, unavailable);
    await monitor.poll();
    assert.equal(read().staleLocalStatus.status, 'quota');
    assert.equal(read().staleLocalStatus.evidence.at, Date.parse(outcomeAt));
    await rename(unavailable, rollout);
    await monitor.poll();
    assert.equal(read().staleLocalStatus, undefined);
    assert.equal(classify(read()), 'quota');
    await monitor.update([{ ...tracked, availability: 'unknown' }]);
    assert.equal(classify(read()), 'unknown');
  } finally {
    await monitor.update([]);
    await rm(root, { recursive: true, force: true });
  }
});
