import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { createInterface } from 'node:readline';
import { accountBilling, availabilityFor, executionError, localDirectory, spendingRestriction } from './model.mjs';

const timeoutMs = 12_000;
const pageSize = 100;
const maxPages = 5;

export function defaultExecutable() {
  const home = process.env.CODEX_HOME || (process.env.USERPROFILE && join(process.env.USERPROFILE, '.codex'));
  const managed = home && join(home, 'packages', 'app-server-daemon', 'current', 'bin', 'codex.exe');
  return process.env.CONTROL_CENTER_CODEX || (managed && existsSync(managed) ? managed : 'codex.exe');
}

export function codexCommand(executable, path = process.env.PATH ?? '') {
  if (executable !== 'codex.exe') return [executable];
  for (const directory of path.split(delimiter).filter(Boolean)) {
    const native = join(directory, 'codex.exe');
    if (existsSync(native)) return [native];
    // npm on Windows installs a command shim. Run its official JS entry point without a shell.
    const launcher = join(directory, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
    if (existsSync(join(directory, 'codex.cmd')) && existsSync(launcher)) return [process.execPath, launcher];
  }
  return [executable];
}

export function connect(executable = defaultExecutable(), transport = ['--listen', 'stdio://']) {
  const [command, ...prefix] = codexCommand(executable);
  const child = spawn(command, [...prefix, 'app-server', ...transport], {
    windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
  });
  const lines = createInterface({ input: child.stdout });
  const pending = new Map();
  let nextId = 0;
  let stopped = false;

  function close() {
    if (stopped) return;
    stopped = true;
    lines.close();
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error('Native app-server disconnected.'));
    }
    pending.clear();
    child.stdin.destroy();
    child.kill();
  }

  child.on('error', close);
  child.on('exit', close);
  child.stdin.on('error', close);
  lines.on('line', line => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    const entry = pending.get(message?.id);
    if (!entry || message.method) return;
    pending.delete(message.id);
    clearTimeout(entry.timer);
    if (message.error || !Object.hasOwn(message, 'result')) {
      const error = new Error(entry.method + ' failed.');
      error.rpcCode = message.error?.code;
      entry.reject(error);
    }
    else entry.resolve(message.result);
  });

  function notify(method) {
    if (!stopped) child.stdin.write(JSON.stringify({ method }) + '\n');
  }

  function request(method, params = {}) {
    return new Promise((resolve, reject) => {
      if (stopped) return reject(new Error('Native app-server disconnected.'));
      const id = ++nextId;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(method + ' timed out.'));
      }, timeoutMs);
      pending.set(id, { method, timer, resolve, reject });
      child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
    });
  }

  return { request, notify, close };
}

async function collect(request, method, params) {
  const data = [];
  const cursors = new Set();
  let cursor = null;
  for (let i = 0; i < maxPages; i++) {
    const page = await request(method, { ...params, cursor, limit: pageSize });
    if (!Array.isArray(page?.data)) throw new Error(method + ' returned an invalid page.');
    data.push(...page.data);
    cursor = page.nextCursor;
    if (!cursor) return { data, complete: true };
    if (cursors.has(cursor)) throw new Error(method + ' repeated a page.');
    cursors.add(cursor);
  }
  return { data, complete: false };
}

function accountView(value) {
  const account = value?.account;
  return account ? { type: account.type, email: account.email ?? null, plan: account.planType ?? null,
    workspace: account.workspaceName ?? null } : null;
}

function sameAccount(before, after) {
  return Boolean(before && after && before.userId === after.userId &&
    before.workspaceRouting?.chatgptAccountId === after.workspaceRouting?.chatgptAccountId &&
    before.workspaceRouting?.backendOrigin === after.workspaceRouting?.backendOrigin &&
    JSON.stringify(accountView(before)) === JSON.stringify(accountView(after)));
}

function rateView(value) {
  const rate = value?.rateLimits;
  const periods = [rate?.primary, rate?.secondary];
  const windowFor = duration => {
    const period = periods.find(window => window?.windowDurationMins === duration);
    return Number.isFinite(period?.usedPercent) ? { used: period.usedPercent, resetsAt: period.resetsAt ?? null } : null;
  };
  return {
    fiveHours: windowFor(300), week: windowFor(10080),
    ordinary: typeof value?.ordinaryUsageAllowed === 'boolean' ? value.ordinaryUsageAllowed : null,
    spending: spendingRestriction(rate),
    billing: accountBilling(rate),
    additionalCredits: typeof rate?.credits?.hasCredits === 'boolean' ? rate.credits.hasCredits : null,
  };
}

function turnMetadata(turn) {
  return { id: turn.id, status: turn.status, startedAt: turn.startedAt, completedAt: turn.completedAt,
    error: executionError(turn.error) };
}

export async function readSnapshot({ connectNative = connect, trace } = {}) {
  const { request, notify, close } = connectNative();
  const deadline = setTimeout(close, 45_000);
  async function observe(stage, read) {
    const start = performance.now();
    let result = 'failed';
    try {
      const value = await read();
      result = 'ok';
      return value;
    } finally {
      trace?.({ stage, ms: Math.round(performance.now() - start), result });
    }
  }
  try {
    await observe('initialize', () => request('initialize', { clientInfo: { name: 'codex_control_center', title: 'Codex Control Center', version: '1.0.0-rc.2' } }));
    notify('initialized');
    const accountRead = () => request('account/read', { refreshToken: false });
    const accountBefore = await observe('account-before', accountRead).catch(() => null);
    const query = { sortKey: 'updated_at', sortDirection: 'desc', archived: false };
    const [all, scoped, loaded, rates] = await Promise.all([
      observe('list-all', () => collect(request, 'thread/list', { ...query, currentAccountOnly: false })).catch(() => null),
      observe('list-scoped', () => collect(request, 'thread/list', { ...query, currentAccountOnly: true })).catch(() => null),
      observe('loaded', () => collect(request, 'thread/loaded/list', {})).catch(() => null),
      observe('quota', () => request('account/rateLimits/read')).then(value => ({ value, at: new Date().toISOString() })).catch(() => null),
    ]);
    const accountAfter = await observe('account-after', accountRead).catch(() => null);
    const stableAccount = sameAccount(accountBefore, accountAfter);
    const routing = accountAfter?.workspaceRouting;
    const scopeIdentity = stableAccount && accountAfter.account?.type === 'chatgpt' && accountAfter.userId && routing?.chatgptAccountId
      ? JSON.stringify([accountAfter.userId, routing.chatgptAccountId, routing.backendOrigin ?? null]) : null;
    const rate = rates?.value?.rateLimits && scopeIdentity &&
      (!rates.value.accountId || rates.value.accountId === routing?.chatgptAccountId) ? rateView(rates.value) : null;
    const base = {
      account: stableAccount ? accountView(accountAfter) : null, scopeIdentity,
      accountAt: stableAccount ? new Date().toISOString() : null,
      scopeChanged: Boolean(accountBefore && accountAfter && !stableAccount),
      rate, quotaAt: rate ? rates.at : null,
    };
    if (!all || !scoped) return { ...base, activityProblem: 'Native conversation listing is temporarily unavailable.' };
    const scopedView = stableAccount && accountAfter.account?.type === 'chatgpt' && Boolean(accountAfter.account.email) && Boolean(scoped);
    const currentIds = new Set(scoped?.data.map(thread => thread.id));
    const loadedIds = new Set(loaded?.data);
    const threads = [...new Map([...all.data, ...(scoped?.data ?? [])].map(thread => [thread.id, thread])).values()]
      .filter(thread => typeof thread.id === 'string' && !thread.ephemeral)
      .map(thread => ({
        id: thread.id, cwd: localDirectory(thread.cwd),
        rollout: thread.path,
        name: (thread.name || 'Untitled conversation').slice(0, 300),
        updatedAt: Number.isFinite(thread.updatedAt) ? thread.updatedAt : null,
        availability: availabilityFor(thread.id, currentIds, scopedView, scoped?.complete),
        locallyLoaded: loadedIds.has(thread.id), threadStatus: thread.status, turn: null,
      }))
      .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0) || a.id.localeCompare(b.id));
    // The list never includes turns. Only request history for threads in the current-account view.
    const history = threads.filter(thread => thread.availability === 'current');
    let turnFailures = 0;
    let next = 0;
    await observe('turn-history', () => Promise.all(Array.from({ length: Math.min(8, history.length) }, async () => {
      while (next < history.length) {
        const thread = history[next++];
        try {
          const response = await request('thread/turns/list', { threadId: thread.id, limit: 1, sortDirection: 'desc', itemsView: 'notLoaded' });
          if (!Array.isArray(response?.data)) throw new Error('Invalid turn page.');
          const turn = response.data[0];
          thread.turn = turn ? turnMetadata(turn) : null;
        } catch {
          thread.turnReadFailed = true;
          turnFailures++;
        }
      }
    })));
    return {
      ...base, refreshedAt: new Date().toISOString(), threads, scoped: scopedView,
      partial: !all.complete || (scoped && !scoped.complete) || false, turnFailures,
    };
  } finally {
    clearTimeout(deadline);
    close();
  }
}
