import { watch } from 'node:fs';
import { open, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { canObserveLocalActivity, classify, executionError, limitErrorStatus, projectKey, statusEvidence } from './model.mjs';

const limit = 1024 * 1024;
// Other-account threads have no native turn hint to anchor a scan mid-turn.
const otherAccountTailLimit = 4 * limit;
const recentMs = 120_000;
const progress = new Set(['agent_message', 'agent_reasoning', 'exec_command_begin', 'exec_command_end',
  'mcp_tool_call_begin', 'mcp_tool_call_end', 'patch_apply_begin', 'patch_apply_end']);
export const completionSettleMs = 12_000;
const limitEvidenceMs = 60_000;

function captureQuota(previous, rate, at) {
  const isCodex = !rate.limit_id || rate.limit_id === 'codex';
  const window = minutes => [rate.primary, rate.secondary].find(item =>
    (item?.window_minutes ?? item?.window_duration_mins) === minutes)?.used_percent;
  const reason = rate.rate_limit_reached_type;
  const creditReason = /^workspace_(owner|member)_credits_depleted$/.test(reason);
  const spendReason = /^workspace_(owner|member)_usage_limit_reached$/.test(reason);
  const sample = (value, before) => value === undefined ? before : { at, value };
  return {
    at,
    fiveHours: sample(isCodex ? window(300) : undefined, previous?.fiveHours),
    week: sample(isCodex ? window(10080) : undefined, previous?.week),
    ordinary: sample(rate.ordinary_usage_allowed ?? undefined, previous?.ordinary),
    hasCredits: sample(rate.credits?.has_credits ?? undefined, previous?.hasCredits),
    creditReason: sample(creditReason ? reason : undefined, previous?.creditReason),
    spendReason: sample(spendReason ? reason : undefined, previous?.spendReason),
    restriction: sample(rate.spend_control_reached === true || rate.individual_limit?.remaining_percent === 0 ||
      spendReason ? true : undefined, previous?.restriction),
  };
}

function quotaAt(evidence, at) {
  if (!evidence || at < evidence.at || at - evidence.at > limitEvidenceMs) return null;
  const result = { at: evidence.at };
  for (const [key, sample] of Object.entries(evidence)) {
    if (sample?.at <= at && at - sample.at <= limitEvidenceMs) result[key] = sample.value;
  }
  return result;
}

function strongerError(previous, next) {
  if (!next) return previous;
  if (limitErrorStatus(previous) === 'billing') return previous;
  if (limitErrorStatus(next) === 'billing' || !limitErrorStatus(previous)) return next;
  if (previous.detail === 'includedWithoutCredits') return previous;
  if (next.detail === 'includedWithoutCredits') return next;
  if (next.detail === 'unspecifiedUsageLimit') return previous;
  if (previous.detail === 'unspecifiedUsageLimit') return next;
  if (next.codexErrorInfo === 'ambiguousUsageLimit' || previous.codexErrorInfo === 'ambiguousUsageLimit') {
    return next.codexErrorInfo === 'ambiguousUsageLimit' ? next : previous;
  }
  if (next.codexErrorInfo === 'usageLimitExceeded') return next;
  return previous;
}

export function reduceActivity(previous, row, threadId, nativeHint) {
  const at = Date.parse(row?.timestamp);
  if (!Number.isFinite(at)) return previous;
  const payload = row.payload;
  const type = payload?.type;
  const event = row.type === 'event_msg';
  if (threadId && payload?.thread_id && payload.thread_id !== threadId) return previous;
  // On restart the bounded tail may contain the live turn's items but not its opening row.
  if (event && ['item_started', 'item_completed'].includes(type) && threadId &&
      payload.thread_id === threadId && nativeHint?.id && nativeHint.id === payload.turn_id &&
      ['inProgress', 'interrupted'].includes(nativeHint.status) && !nativeHint.error &&
      !Number.isFinite(nativeHint.completedAt) && Number.isFinite(nativeHint.startedAt) &&
      at >= nativeHint.startedAt * 1000 && (!previous || previous.id !== nativeHint.id && previous.startedAt < nativeHint.startedAt)) {
    return { id: nativeHint.id, status: 'inProgress', startedAt: nativeHint.startedAt, at, error: null, sawStart: true };
  }
  if (event && type === 'task_started' && typeof payload.turn_id === 'string') {
    if (previous && (payload.turn_id === previous.id || at < previous.startedAt * 1000)) return previous;
    return { id: payload.turn_id, status: 'inProgress', startedAt: at / 1000, at, error: null, sawStart: true };
  }
  const terminal = event && (type === 'task_complete' || type === 'turn_aborted');
  if (!previous && terminal && typeof payload.turn_id === 'string') {
    previous = { id: payload.turn_id, startedAt: Number.isFinite(payload.started_at) ? payload.started_at : at / 1000, at, error: null };
  }
  if (!previous || at < previous.startedAt * 1000) return previous;
  if (payload?.turn_id && payload.turn_id !== previous.id) return previous;
  if (event && type === 'token_count' && payload.rate_limits && previous.sawStart && !previous.endedAt &&
      (!previous.quotaEvidence || at >= previous.quotaEvidence.at)) {
    return { ...previous, quotaEvidence: captureQuota(previous.quotaEvidence, payload.rate_limits, at) };
  }
  const evidence = quotaAt(previous.quotaEvidence, at);
  if (event && type === 'error' && (payload.codex_error_info != null || payload.error) && payload.will_retry !== true) {
    // Untagged errors can follow the end event in the same rollout. A new start ends that association.
    const error = strongerError(previous.error, executionError(payload.error ?? payload, evidence));
    return { ...previous, at: Math.max(at, previous.at), error,
      status: limitErrorStatus(error) || previous.endedAt != null ? 'failed' : previous.status };
  }
  if (terminal) {
    const error = strongerError(previous.error, executionError(payload.error, evidence));
    const manualAbort = previous.manualAbort || type === 'turn_aborted' && !error;
    const finalAnswer = typeof payload.last_agent_message === 'string' && Boolean(payload.last_agent_message.trim());
    return { ...previous, at: Math.max(at, previous.at), endedAt: previous.endedAt ?? at, error, manualAbort,
      finalAnswer: previous.finalAnswer || finalAnswer,
      status: error ? 'failed' : manualAbort ? 'interrupted' : 'pendingOutcome' };
  }
  if (previous.status !== 'inProgress' || at < previous.at) return previous;
  if (event && ['item_started', 'item_completed'].includes(type) && threadId &&
      payload.thread_id === threadId && payload.turn_id === previous.id) return { ...previous, at };
  if (event && progress.has(type) || row.type === 'response_item' && typeof type === 'string') return { ...previous, at };
  return previous;
}

export function mergeActivity(thread, local, now = Date.now()) {
  if (!local || !canObserveLocalActivity(thread)) return thread;
  const native = thread.turn;
  const nativeAt = native?.startedAt ?? native?.completedAt;
  if (native?.id !== local.id && Number.isFinite(nativeAt) && nativeAt > local.startedAt) return thread;
  if (native?.id !== local.id && local.startedAt <= (thread.updatedAt ?? 0) &&
      native && !Number.isFinite(nativeAt) && local.at / 1000 < thread.updatedAt) return thread;
  const sameTurn = native?.id === local.id;
  const provisional = !thread.locallyLoaded && native?.status === 'interrupted' && !native.error &&
    !Number.isFinite(native.completedAt);
  const error = strongerError(local.error, sameTurn ? native.error : null);
  const fresh = local.at <= now + 5000 && now - local.at <= recentMs;
  let status = local.status;
  if (limitErrorStatus(error) || error && (status !== 'inProgress' || sameTurn && native.status === 'failed')) status = 'failed';
  else if (status === 'pendingOutcome' && local.finalAnswer && now - local.endedAt >= completionSettleMs) status = 'completed';
  else if (status === 'inProgress' && !fresh && sameTurn && !provisional) return thread;
  const activeEvidence = status === 'inProgress' || status === 'pendingOutcome' && local.sawStart;
  const active = fresh && activeEvidence;
  const turn = { ...local, status, error };
  return { ...thread, turn, sessionActive: active,
    staleRunningAt: !active && activeEvidence && local.sawStart && local.at <= now ? local.at : null,
    updatedAt: Math.max(thread.updatedAt ?? 0, local.at / 1000) };
}

export function activityMonitor(root = join(process.env.CODEX_HOME || join(process.env.USERPROFILE || homedir(), '.codex'), 'sessions')) {
  const entries = new Map();

  async function scan(entry) {
    if (entry.pending) return entry.pending;
    entry.pending = (async () => {
      const base = await realpath(root);
      const file = await realpath(entry.path);
      const subpath = relative(base, file);
      if (!subpath || subpath.startsWith('..') || isAbsolute(subpath) || !/^rollout-.*\.jsonl$/i.test(file.split(/[\\/]/).at(-1))) {
        throw new Error('Rollout is outside the active sessions directory.');
      }
      const metadata = await stat(file);
      if (!metadata.isFile()) throw new Error('Rollout is unavailable.');
      if (entry.size === metadata.size && entry.mtime === metadata.mtimeMs) return;
      const handle = await open(file, 'r');
      try {
        const header = Buffer.alloc(64 * 1024);
        const { bytesRead } = await handle.read(header, 0, header.length, 0);
        const first = header.subarray(0, bytesRead).toString('utf8').split('\n', 1)[0];
        const { type, payload } = JSON.parse(first);
        if (type !== 'session_meta' || payload.id !== entry.id || projectKey(payload.cwd) !== projectKey(entry.cwd)) {
          throw new Error('Rollout identity does not match the conversation.');
        }
        const append = entry.size != null && metadata.size > entry.size && metadata.size - entry.offset <= limit;
        const tailLimit = entry.availability === 'other' ? otherAccountTailLimit : limit;
        const start = append ? entry.offset : Math.max(0, metadata.size - tailLimit);
        const buffer = Buffer.alloc(metadata.size - start);
        const tail = await handle.read(buffer, 0, buffer.length, start);
        const data = buffer.subarray(0, tail.bytesRead);
        const newline = data.lastIndexOf(10);
        if (newline < 0) return;
        const rows = data.subarray(0, newline).toString('utf8').split('\n');
        if (!append && start) rows.shift();
        let local = append ? entry.local : null;
        for (const line of rows) {
          try { local = reduceActivity(local, JSON.parse(line), entry.id, entry.nativeHint); } catch {}
        }
        entry.local = local;
        entry.offset = start + newline + 1;
        entry.size = metadata.size;
        entry.mtime = metadata.mtimeMs;
      } finally {
        await handle.close();
      }
      if (!entry.watcher && entries.get(entry.id) === entry) {
        try {
          entry.watcher = watch(file, { persistent: false }, () => {
            if (entries.get(entry.id) === entry) void scan(entry);
          });
          entry.watcher.on('error', () => { entry.watcher?.close(); entry.watcher = null; });
        } catch {}
      }
    })().catch(() => {
      entry.unreadable = true;
      entry.size = null;
      entry.watcher?.close();
      entry.watcher = null;
    }).then(() => { if (entry.size != null) entry.unreadable = false; }).finally(() => { entry.pending = null; });
    return entry.pending;
  }

  async function update(threads) {
    const observable = new Map(threads.filter(thread => canObserveLocalActivity(thread) &&
      typeof thread.rollout === 'string' && thread.cwd).map(thread => [thread.id, thread]));
    for (const [id, entry] of entries) {
      const thread = observable.get(id);
      if (thread?.rollout === entry.path && thread.cwd === entry.cwd && thread.availability === entry.availability) continue;
      entry.watcher?.close();
      entries.delete(id);
    }
    for (const [id, thread] of observable) {
      if (!entries.has(id)) entries.set(id, { id, path: thread.rollout, cwd: thread.cwd, availability: thread.availability });
      const entry = entries.get(id);
      const nativeHint = thread.availability === 'current' ? thread.turn : null;
      if (nativeHint?.id !== entry.nativeHint?.id && nativeHint?.id !== entry.local?.id) entry.size = null;
      entry.nativeHint = nativeHint;
    }
    await Promise.all([...entries.values()].map(scan));
  }

  return {
    update,
    poll: () => Promise.all([...entries.values()].map(scan)),
    apply: threads => threads.map(thread => {
      const entry = entries.get(thread.id);
      if (!entry || thread.availability !== entry.availability) return thread;
      if (thread.availability === 'other') {
        const merged = entry.unreadable ? thread : mergeActivity(thread, entry.local);
        const status = merged.staleRunningAt != null ? 'running' : classify(merged);
        if (status !== 'unknown') {
          entry.lastVerified = { status, evidence: statusEvidence(merged, status) };
        } else if (entry.lastVerified) {
          const { evidence } = entry.lastVerified;
          return { ...merged, staleLocalStatus: entry.lastVerified,
            updatedAt: Math.max(merged.updatedAt ?? 0, evidence.at / 1000) };
        }
        return merged;
      }
      if (!entry.unreadable) return mergeActivity(thread, entry.local);
      const last = entry.local;
      return thread.availability === 'current' && last?.sawStart && last.status === 'inProgress' &&
        (!thread.turn || thread.turn.id === last.id && !Number.isFinite(thread.turn.completedAt) &&
          ['inProgress', 'interrupted'].includes(thread.turn.status) && !thread.turn.error)
        ? { ...thread, staleRunningAt: last.at } : thread;
    }),
  };
}
