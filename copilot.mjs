import { createHash } from 'node:crypto';
import { lstat, open, readFile, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { localDirectory } from './model.mjs';

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const allowedAgents = new Set(['github.copilot-chat', 'github.copilot']);
const maxSessionBytes = 8 * 1024 * 1024;
const agentTailBytes = 4 * 1024 * 1024;
const freshActivityMs = 120_000;
const recordedState = new Map([[1, 'completed'], [3, 'error']]);
const usageFields = new Set(['copilotCredits', 'sessionCopilotCredits', 'sessionCopilotCreditsStatus', 'promptTokens', 'completionTokens']);

function usageValue(field, value) {
  if (field === 'sessionCopilotCreditsStatus') return ['complete', 'partial', 'unavailable'].includes(value) ? value : null;
  return Number.isFinite(value) && value >= 0 ? value : null;
}

function usageMetadata(value) {
  return Object.fromEntries([...usageFields].map(field => [field, usageValue(field, value?.[field])]));
}

function resultOutcome(details) {
  if (details?.code === 'canceled') return 'interrupted';
  if (details?.isQuotaExceeded === true) return 'quota';
  return details ? 'error' : null;
}

function requestMetadata(value) {
  return {
    agent: value?.agent?.extensionId?.value,
    timestamp: value?.responseTimestamp ?? value?.timestamp,
    state: value?.modelState?.value,
    ended: value?.modelState?.completedAt,
    outcome: resultOutcome(value?.result?.errorDetails ?? value?.responseErrorDetails),
    cancelled: value?.isCanceled === true,
    usage: usageMetadata(value),
  };
}

function selectedCopilot(model) {
  return model?.metadata?.vendor === 'copilot' &&
    typeof model.identifier === 'string' && model.identifier.startsWith('copilot/');
}

// Project only current-turn metadata from the VS Code mutation journal.
// Requests, responses, tools, auth details and model input are never returned or cached.
export function copilotJournal(text, jsonl) {
  let base;
  let size = 0;
  let latest;
  function reset(value) {
    if (!uuid.test(value?.sessionId ?? '') || !Array.isArray(value.requests)) throw new Error('Unsupported chat session.');
    base = { id: value.sessionId, title: value.customTitle, copilot: selectedCopilot(value.inputState?.selectedModel) };
    size = value.requests.length;
    latest = requestMetadata(value.requests.at(-1));
  }
  try {
    if (!jsonl) reset(JSON.parse(text));
    else for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      const { kind, k, v } = JSON.parse(line);
      if (kind === 0) { reset(v); continue; }
      if (!base || !Array.isArray(k)) return null;
      if (kind === 1 && k.length === 1 && k[0] === 'customTitle') base.title = v;
      if (kind === 1 && k[0] === 'inputState') {
        if (k.length === 1) base.copilot = selectedCopilot(v?.selectedModel);
        if (k.length === 2 && k[1] === 'selectedModel') base.copilot = selectedCopilot(v);
      }
      if (k[0] !== 'requests') continue;
      if (k.length === 1 && Array.isArray(v) && [1, 2].includes(kind)) {
        size = kind === 2 ? size + v.length : v.length;
        if (v.length || kind === 1) latest = requestMetadata(v.at(-1));
      } else if (kind === 1 && k[1] === size - 1) {
        if (k.length === 2) latest = requestMetadata(v);
        else if (k.length === 3 && k[2] === 'agent') latest.agent = v?.extensionId?.value;
        else if (k.length === 3 && k[2] === 'modelState') { latest.state = v?.value; latest.ended = v?.completedAt; }
        else if (k.length === 4 && k[2] === 'modelState' && k[3] === 'value') latest.state = v;
        else if (k.length === 4 && k[2] === 'modelState' && k[3] === 'completedAt') latest.ended = v;
        else if (k.length === 3 && k[2] === 'result') latest.outcome = resultOutcome(v?.errorDetails);
        else if (k.length === 4 && k[2] === 'result' && k[3] === 'errorDetails') latest.outcome = resultOutcome(v);
        else if (k.length === 5 && k[2] === 'result' && k[3] === 'errorDetails' && k[4] === 'isQuotaExceeded' && v === true) latest.outcome = 'quota';
        else if (k.length === 3 && k[2] === 'responseErrorDetails') latest.outcome = resultOutcome(v);
        else if (k.length === 3 && k[2] === 'isCanceled') latest.cancelled = v === true;
        else if (k.length === 3 && ['timestamp', 'responseTimestamp'].includes(k[2])) latest.timestamp = v;
        else if (k.length === 3 && usageFields.has(k[2])) latest.usage[k[2]] = usageValue(k[2], v);
      } else if (k.length === 1 || typeof k[1] !== 'number' || k[1] >= size) return null;
    }
  } catch {
    return null;
  }
  const agentVerified = allowedAgents.has(String(latest?.agent).toLowerCase());
  if (!base || (!agentVerified && (latest?.agent || !base.copilot))) return null;
  const usage = agentVerified && Object.values(latest.usage).some(value => value != null) ? latest.usage : null;
  return {
    id: base.id,
    name: typeof base.title === 'string' && base.title.trim() ? base.title.trim().slice(0, 100) : 'Copilot conversation',
    status: !agentVerified ? 'unknown' : latest.cancelled ? 'interrupted' :
      latest.outcome ?? recordedState.get(latest.state) ?? 'unknown',
    at: Number.isFinite(latest.ended) ? latest.ended : Number.isFinite(latest.timestamp) ? latest.timestamp : null,
    ...(!size && base.copilot ? { draft: true } : {}),
    ...(usage ? { usage } : {}),
  };
}

// An SDK model turn can end before the agent finishes the user's request.
export function copilotAgentEvents(text) {
  let latest = { status: 'unknown', at: null };
  const pending = new Map();
  for (const line of text.split('\n')) {
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    const at = Date.parse(event.timestamp);
    if (!Number.isFinite(at) || at < latest.at) continue;
    const { type, data } = event;
    const request = data?.requestId;
    if (type === 'user.message' && !event.agentId) {
      pending.clear();
      latest = { status: 'unknown', at, reason: 'A request was recorded. Execution has not been verified.' };
    } else if (['permission.requested', 'user_input.requested', 'elicitation.requested'].includes(type) &&
      typeof request === 'string' && (type !== 'permission.requested' || data.promptRequest)) {
      pending.set(request, { status: 'input', at,
        reason: type === 'permission.requested' ? 'The agent recorded an unresolved approval request.' : 'The agent recorded a request for user input.' });
    } else if (['permission.completed', 'user_input.completed', 'elicitation.completed'].includes(type) && pending.delete(request)) {
      // Resolving a request does not verify that work has begun again.
    } else if (['assistant.turn_start', 'assistant.message', 'tool.execution_start', 'tool.execution_complete'].includes(type)) {
      latest = { status: 'running', at, reason: 'The VS Code agent host recorded model or tool activity.' };
    } else if (!event.agentId && ['session.task_complete', 'session.idle', 'session.error', 'session.shutdown', 'abort'].includes(type)) {
      pending.clear();
      if (type === 'session.idle' && data?.aborted === true || type === 'abort') {
        latest = { status: 'interrupted', at, reason: 'The agent recorded an abort.' };
      } else if (['session.task_complete', 'session.idle'].includes(type)) {
        if (['running', 'unknown', 'completed'].includes(latest.status)) {
          latest = { status: 'completed', at, reason: 'The agent recorded task completion.' };
        }
      } else if (type === 'session.error') {
        const code = data?.errorType;
        const quota = code === 'quota' || code === 'rate_limit';
        const billing = ['billing', 'payment_required', 'spending_limit'].includes(code);
        latest = { status: quota ? 'quota' : billing ? 'billing' : 'error', at,
          reason: quota ? 'The SDK reported a quota or rate limit.' : billing ? 'The SDK reported an explicit billing or spending error.' : 'The SDK reported a session error.' };
      } else if (data?.shutdownType === 'error') latest = { status: 'error', at, reason: 'The agent recorded an error shutdown.' };
      else if (['running', 'unknown'].includes(latest.status)) {
        latest = { status: 'unknown', at, reason: 'The agent shut down without a verified task outcome.' };
      }
    }
  }
  return [...pending.values()].at(-1) ?? latest;
}

export function copilotAgentStatus(record, now = Date.now()) {
  const age = now - record.at;
  const fresh = Number.isFinite(record.at) && age >= -5000 && age <= freshActivityMs;
  const status = record.status === 'input' && !fresh ? 'unknown' : record.status;
  const staleRunning = status === 'running' && !fresh;
  return { status, stale: staleRunning, historical: !['running', 'input', 'unknown'].includes(status),
    statusEvidence: { source: 'Local VS Code Copilot agent-host journal', at: record.at,
      reason: staleRunning ? 'The journal has no fresh execution evidence. Current activity is unverified.' :
        record.status === 'input' && !fresh ? 'An approval or input request was recorded. It is no longer verifiable.' :
          record.reason ?? 'No supported execution or outcome event in the journal tail.' } };
}

// Only single-line identity fields emitted by the SDK workspace metadata are needed.
function agentWorkspace(text, directoryName) {
  const value = key => {
    const match = text.match(new RegExp('^' + key + ':[ \\t]*(.+)$', 'm'));
    if (!match) return null;
    const raw = match[1].trim();
    if (raw.startsWith("'") && raw.endsWith("'")) return raw.slice(1, -1).replaceAll("''", "'");
    if (raw.startsWith('"')) { try { return JSON.parse(raw); } catch { return null; } }
    return raw;
  };
  const id = value('id');
  const cwd = localDirectory(value('cwd'));
  if (!uuid.test(id ?? '') || id !== directoryName || !cwd || value('host_type') !== 'github' ||
      value('client_name') !== 'vscode-agent-host' || (value('last_client_name') ?? 'vscode-agent-host') !== 'vscode-agent-host') return null;
  return { id, cwd, name: String(value('name') ?? 'Copilot agent conversation').slice(0, 100) };
}

async function agentRecord(file, size, identity) {
  const handle = await open(file, 'r');
  try {
    const head = Buffer.alloc(Math.min(size, 64 * 1024));
    const { bytesRead } = await handle.read(head, 0, head.length, 0);
    const first = head.subarray(0, bytesRead).indexOf(10);
    if (first < 0) return null;
    let header;
    try { header = JSON.parse(head.subarray(0, first)); } catch { return null; }
    if (header.type !== 'session.start' || header.data?.sessionId !== identity.id ||
        localDirectory(header.data?.context?.cwd)?.toLowerCase() !== identity.cwd.toLowerCase()) return null;
    const buffer = Buffer.alloc(Math.min(size, agentTailBytes));
    const start = size - buffer.length;
    const tail = await handle.read(buffer, 0, buffer.length, start);
    const read = buffer.subarray(0, tail.bytesRead);
    const begin = start ? read.indexOf(10) + 1 : 0;
    const end = read.lastIndexOf(10);
    if (end < begin || start && begin === 0) return null;
    return copilotAgentEvents(read.subarray(begin, end).toString('utf8'));
  } finally { await handle.close(); }
}

async function scanAgentHost(root, cache, seen) {
  if (!root) return [];
  const rows = [];
  for (const folder of await directories(root)) {
    const id = folder.split(/[\\/]/).at(-1);
    if (!uuid.test(id)) continue;
    try {
      const workspace = join(folder, 'workspace.yaml');
      if (!await boundedFile(workspace, 64 * 1024)) continue;
      const identity = agentWorkspace(await readFile(workspace, 'utf8'), id);
      if (!identity) continue;
      const file = join(folder, 'events.jsonl');
      const info = await boundedFile(file, Infinity);
      if (!info) continue;
      seen.add(file);
      let cached = cache.get(file);
      if (cached?.mtime !== info.mtimeMs || cached.size !== info.size || cached.cwd !== identity.cwd) {
        const value = await agentRecord(file, info.size, identity);
        cached = { mtime: info.mtimeMs, size: info.size, cwd: identity.cwd, value };
        cache.set(file, cached);
      }
      if (!cached.value) continue;
      rows.push({ id: 'copilot:agent:' + id, nativeId: id, provider: 'copilot', cwd: identity.cwd,
        name: identity.name, agentRecord: cached.value, recordedAt: cached.value.at,
        updatedAt: (cached.value.at ?? 0) / 1000, availability: 'unknown' });
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error;
    }
  }
  return rows;
}

async function directories(root) {
  try { return (await readdir(root, { withFileTypes: true })).filter(item => item.isDirectory()).map(item => join(root, item.name)); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}

async function boundedFile(file, limit) {
  const metadata = await lstat(file);
  if (!metadata.isFile() || metadata.size > limit) return null;
  return metadata;
}

function folderUri(uri) {
  try { return localDirectory(fileURLToPath(uri)); } catch { return null; }
}

async function workspaceDirectory(root) {
  const file = join(root, 'workspace.json');
  if (!await boundedFile(file, 64 * 1024)) return null;
  const info = JSON.parse(await readFile(file, 'utf8'));
  if (info.folder) return folderUri(info.folder);
  const workspace = folderUri(info.workspace);
  if (!workspace || !workspace.endsWith('.code-workspace') || !await boundedFile(workspace, 64 * 1024)) return null;
  const data = JSON.parse(await readFile(workspace, 'utf8'));
  const folder = Array.isArray(data.folders) && data.folders.length === 1 && data.folders[0];
  if (typeof folder?.path === 'string') return localDirectory(resolve(dirname(workspace), folder.path));
  return folder?.uri ? folderUri(folder.uri) : null;
}

export function copilotMonitor(roots = process.env.CONTROL_CENTER_COPILOT_USER_ROOT ? [process.env.CONTROL_CENTER_COPILOT_USER_ROOT] :
  process.env.APPDATA ? ['Code', 'Code - Insiders'].map(name => join(process.env.APPDATA, name, 'User')) : [],
  agentRoot = process.env.CONTROL_CENTER_COPILOT_USER_ROOT ? null :
    join(process.env.XDG_STATE_HOME || process.env.USERPROFILE || homedir(), '.copilot', 'session-state')) {
  const cache = new Map();
  const seenAgent = new Set();
  let latest = { status: 'unchecked', threads: [] };
  let agent = { threads: [] };
  let chat = { threads: [] };
  let pending;
  let pendingAgent;
  let attempted = 0;
  function publish() {
    const threads = agent.threads.map(thread => ({ ...thread }));
    const agentIds = new Map(threads.map(thread => [thread.nativeId, thread]));
    for (const thread of chat.threads) {
      const owner = agentIds.get(thread.nativeId);
      if (owner?.cwd.toLowerCase() === thread.cwd.toLowerCase()) {
        Object.assign(owner, { id: thread.id, usage: thread.usage });
      } else threads.push(thread);
    }
    threads.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
    latest = { status: agent.failed || chat.failed ? 'stale' : threads.length ? 'available' : 'empty',
      at: agent.at ?? chat.at ?? null, threads };
  }
  async function scanHistory() {
    const seen = new Set();
    const threads = [];
    for (const root of roots) {
      for (const profile of [root, ...await directories(join(root, 'profiles'))]) {
        for (const workspace of await directories(join(profile, 'workspaceStorage'))) {
          const sessions = join(workspace, 'chatSessions');
          const entries = await readdir(sessions, { withFileTypes: true }).catch(error => {
            if (error.code === 'ENOENT') return [];
            throw error;
          });
          if (!entries.length) continue;
          const cwd = await workspaceDirectory(workspace).catch(() => null);
          if (!cwd) continue;
          for (const entry of entries) {
            if (!entry.isFile() || !/^[0-9a-f-]{36}\.jsonl?$/i.test(entry.name)) continue;
            const file = join(sessions, entry.name);
            try {
              const info = await boundedFile(file, maxSessionBytes);
              if (!info) continue;
              seen.add(file);
              let record = cache.get(file);
              if (record?.mtime !== info.mtimeMs || record?.size !== info.size) {
                const value = copilotJournal(await readFile(file, 'utf8'), entry.name.endsWith('.jsonl'));
                record = { mtime: info.mtimeMs, size: info.size, value };
                cache.set(file, record);
              }
              const row = record.value;
              if (!row || row.id.toLowerCase() !== entry.name.split('.')[0].toLowerCase()) continue;
              const key = createHash('sha256').update(file.toLowerCase()).digest('hex');
              threads.push({ id: 'copilot:' + key, nativeId: row.id, provider: 'copilot',
                cwd, name: row.name, recordedStatus: row.status, recordedAt: row.at, draft: row.draft === true, usage: row.usage ?? null,
                updatedAt: (row.at ?? info.mtimeMs) / 1000, availability: 'unknown' });
            } catch (error) {
              if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error;
            }
          }
        }
      }
    }
    for (const file of cache.keys()) if (!seen.has(file) && !seenAgent.has(file)) cache.delete(file);
    return threads;
  }

  function refreshAgent() {
    if (!agentRoot) return Promise.resolve();
    if (pendingAgent) return pendingAgent;
    const seen = new Set();
    pendingAgent = scanAgentHost(agentRoot, cache, seen).then(threads => {
      for (const file of seenAgent) if (!seen.has(file)) cache.delete(file);
      seenAgent.clear();
      for (const file of seen) seenAgent.add(file);
      agent = { threads, at: new Date().toISOString() };
    }).catch(() => { agent = { ...agent, failed: true }; })
      .finally(() => { pendingAgent = null; publish(); });
    return pendingAgent;
  }

  return {
    view: () => latest,
    refreshAgent,
    refresh(force = false) {
      if (pending) return pending;
      if (!force && Date.now() - attempted < 60_000) return Promise.resolve(latest);
      attempted = Date.now();
      pending = refreshAgent().then(scanHistory).then(threads => { chat = { threads, at: new Date().toISOString() }; })
        .catch(() => { chat = { ...chat, failed: true }; })
        .finally(() => { pending = null; publish(); });
      return pending;
    },
  };
}
