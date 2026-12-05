import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, realpath, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { readSnapshot } from './native.mjs';
import { canUseLocalDuringOutage, classify, groupThreads, localDirectory, projectKey, threadProjectKey, reviewRecovery, selectProjectTask, statusEvidence } from './model.mjs';
import { displayName, projectPreferences, settingsStore, validLayoutPatch, validPreferences } from './settings.mjs';
import { activateProject, editorUri } from './vscode.mjs';
import { appendProjects, defaults as layoutDefaults, moveProject } from './public/layout.mjs';
import { activityMonitor } from './activity.mjs';
import { acknowledgeReviews, displayedReview, needsReviewObservation, recordReviewObservations, resetReviewBaselines, reviewObservation } from './reviews.mjs';
import { confirmManualRecovery, digest, manualRecoveryState, recoveryScheduler, recoveryState } from './recovery.mjs';
import { copilotAgentStatus, copilotMonitor } from './copilot.mjs';
import { copilotQuotaMonitor } from './copilot-quota.mjs';
import { chatgptLink, validDisplay, validWorkspaceLayout, workspaceDefaults } from './browser-companion/protocol.mjs';
import { arrangeWorkspace, focusWorkspace } from './workspace.mjs';

const port = Number(process.env.CONTROL_CENTER_PORT || 4178);
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid CONTROL_CENTER_PORT');
const host = '127.0.0.1:' + port;
const origin = 'http://' + host;
const settings = settingsStore(join(import.meta.dirname, '..', 'data', 'settings.json'));
const assets = new Map([
  ['/', ['index.html', 'text/html']],
  ['/styles.css', ['styles.css', 'text/css']],
  ['/app.js', ['app.js', 'text/javascript']],
  ['/layout.mjs', ['layout.mjs', 'text/javascript']],
  ['/workspace-protocol.mjs', ['../browser-companion/protocol.mjs', 'text/javascript']],
]);
let snapshot;
let inFlight;
let nextRefreshAt = 0;
let refreshFailures = 0;
let problem = null;
let outageScope;
let accountAt = null;
let quotaAt = null;
let accountProblem = null;
let quotaProblem = null;
const instance = randomUUID();
let revision = 0;
const diagnostic = process.env.CONTROL_CENTER_REFRESH_DIAGNOSTICS === '1' ? event =>
  console.log(JSON.stringify({ diagnostic: 'refresh', at: new Date().toISOString(), ...event })) : undefined;
const activity = activityMonitor();
const copilot = copilotMonitor();
const copilotQuota = copilotQuotaMonitor();
const scheduler = recoveryScheduler({ store: settings, readEvidence: recoveryCandidates, readConfirmations });
setInterval(() => {
  void activity.poll().catch(error => console.error(error.message));
  void copilot.refreshAgent();
  if (snapshot && !inFlight && !problem) void scheduler.tick().catch(error => console.error(error.message));
}, 8000).unref();

function rememberOrder(value, threads) {
  const order = appendProjects(value.layout.order, groupThreads([...threads, ...copilot.view().threads], value).map(project => project.id));
  value.layout.order = order;
}

function refresh(force) {
  if (inFlight || !force && Date.now() < nextRefreshAt) return;
  const started = Date.now();
  inFlight = readSnapshot({ trace: diagnostic }).then(async result => {
    const changed = result.scopeChanged || snapshot?.scopeIdentity && result.scopeIdentity && result.scopeIdentity !== snapshot.scopeIdentity;
    if (changed) {
      snapshot = undefined;
      accountAt = quotaAt = null;
      await activity.update([]);
    }
    const previous = snapshot;
    const next = { ...previous, scopeIdentity: result.scopeIdentity ?? previous?.scopeIdentity };
    if (result.account && !result.scopeChanged) {
      next.account = result.account;
      accountAt = result.accountAt ?? result.refreshedAt;
      accountProblem = null;
    } else accountProblem = 'Codex account could not be verified.';
    if (result.rate && result.scopeIdentity && !result.scopeChanged) {
      const missing = ['fiveHours', 'week', 'ordinary', 'spending'].filter(key => result.rate[key] == null);
      next.rate = { ...result.rate };
      for (const key of missing) if (previous?.rate?.[key] != null) next.rate[key] = previous.rate[key];
      if (!missing.length) {
        quotaAt = result.quotaAt ?? result.refreshedAt;
        quotaProblem = null;
      } else quotaProblem = 'Some Codex quota or spending fields are unavailable. Showing last-known values where available.';
    } else quotaProblem = 'Codex quota could not be refreshed.';
    snapshot = next;
    if (result.threads && !result.scopeChanged && (result.scoped || !previous?.scoped)) {
      const saved = new Map((previous?.threads ?? []).map(thread => [thread.id, thread]));
      const threads = result.threads.map(thread => {
        const old = saved.get(thread.id);
        return thread.turnReadFailed && result.scopeIdentity && result.scopeIdentity === previous?.scopeIdentity &&
          old?.availability === 'current' && thread.availability === 'current' && thread.cwd === old.cwd &&
          thread.updatedAt === old.updatedAt ? { ...thread, turn: old.turn, locallyLoaded: false } : thread;
      });
      const localStarted = Date.now();
      await activity.update(threads);
      diagnostic?.({ stage: 'rollouts', ms: Date.now() - localStarted });
      snapshot = { ...next, threads, scoped: result.scoped, partial: result.partial,
        refreshedAt: result.refreshedAt, turnFailures: result.turnFailures };
    } else if (accountProblem) await activity.update([]);
    problem = result.activityProblem ?? (result.scopeChanged ? 'The Codex account changed during refresh.' :
      result.threads && !result.scoped && previous?.scoped ? 'Codex activity scope could not be refreshed.' : null);
    outageScope = result.scopeIdentity;
  }).catch(async error => {
    problem = error.message;
    outageScope = error.scopeIdentity;
    accountProblem = 'Codex account could not be verified.';
    quotaProblem = 'Codex quota could not be refreshed.';
    if (!canUseLocalDuringOutage(snapshot, outageScope)) await activity.update([]);
  }).finally(() => {
    const retry = Boolean(problem || accountProblem || quotaProblem);
    refreshFailures = retry ? Math.min(refreshFailures + 1, 4) : 0;
    nextRefreshAt = retry ? Date.now() + Math.min(60_000, 5000 * 2 ** (refreshFailures - 1)) : started + 59_000;
    inFlight = null;
    diagnostic?.({ stage: 'native-total', ms: Date.now() - started, result: retry ? 'degraded' : 'ok' });
    void rememberDiscoveredOrder().catch(error => console.error(error.message));
    void scheduler.tick().catch(error => console.error(error.message));
  });
}

async function rememberDiscoveredOrder() {
  if (!snapshot?.threads || copilot.view().status === 'unchecked') return;
  const current = await settings.read().catch(() => null);
  if (!current) return;
  const previousCount = current.layout.order.length;
  rememberOrder(current, snapshot?.threads ?? []);
  if (current.layout.order.length !== previousCount) {
    await settings.update(value => rememberOrder(value, snapshot?.threads ?? [])).catch(error => console.error(error.message));
  }
}

function refreshProviders(force = false) {
  refresh(force);
  void copilotQuota.refresh(force);
  const previous = copilot.view();
  void copilot.refresh(force).then(() => {
    if (copilot.view() !== previous) return rememberDiscoveredOrder();
  }).catch(error => console.error(error.message));
}

async function existingDirectory(directory) {
  if (!directory) return null;
  try {
    const resolved = localDirectory(await realpath(directory));
    return resolved && (await stat(resolved)).isDirectory() ? resolved : null;
  } catch {
    return null;
  }
}

function reviewScope() {
  const account = snapshot?.account;
  return snapshot?.scoped && account?.email
    ? createHash('sha256').update(JSON.stringify([account.email, account.workspace])).digest('hex') : null;
}

function task(thread) {
  if (thread.provider === 'copilot') {
    if (thread.agentRecord) return copilotAgentStatus(thread.agentRecord);
    const status = thread.recordedStatus;
    return { status, stale: false, historical: status !== 'unknown', draft: thread.draft, statusEvidence: {
      source: 'Local VS Code chat history', at: thread.recordedAt ?? thread.updatedAt * 1000,
      reason: thread.draft ? 'Saved Copilot draft. Date is the last saved chat metadata.' :
        status === 'unknown' ? 'No supported execution or outcome record. Date is the last saved chat metadata.' :
        'Last recorded Copilot outcome. Current execution and account are unverified.',
    } };
  }
  if (thread.staleLocalStatus) {
    const { status, evidence } = thread.staleLocalStatus;
    return { status, stale: true, historical: status !== 'running', statusEvidence: {
      ...evidence, reason: 'Current local lifecycle evidence could not be verified. ' + evidence.reason,
    } };
  }
  const status = classify(thread);
  if (status === 'unknown' && thread.staleRunningAt != null) {
    return { status: 'running', stale: true, historical: false, statusEvidence: {
      source: 'Last verified local activity', at: thread.staleRunningAt,
      reason: 'No fresh progress or terminal outcome for this exact turn. The independent app-server cannot verify its owning client.',
    } };
  }
  const recordedFailure = ['quota', 'billing', 'interrupted', 'error'].includes(status) &&
    (Number.isFinite(thread.turn?.endedAt) || Number.isFinite(thread.turn?.completedAt));
  const historical = status !== 'unknown' && (recordedFailure || thread.availability !== 'current' && status !== 'running' ||
    Boolean(problem && !Number.isFinite(thread.turn?.at)));
  return { status, historical, statusEvidence: statusEvidence(thread, status, snapshot?.refreshedAt) };
}

function projectTasks(preferences, includeCopilot = true) {
  const raw = snapshot?.threads ?? [];
  const reuseLocal = Boolean(problem && canUseLocalDuringOutage(snapshot, outageScope));
  const scoped = problem || accountProblem ? raw.map(thread => ({
    ...thread, locallyLoaded: false, availability: reuseLocal && !accountProblem ? thread.availability : 'unknown',
  })) : raw;
  const threads = !problem || reuseLocal ? activity.apply(scoped) : scoped;
  if (includeCopilot) threads.push(...copilot.view().threads);
  threads.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0) || a.id.localeCompare(b.id));
  return groupThreads(threads, preferences).map(project => {
    if (project.provider !== 'copilot') return { project, ...selectProjectTask(project.conversations) };
    const active = project.conversations.find(thread => {
      const state = task(thread);
      return !state.stale && ['running', 'input'].includes(state.status);
    });
    return { project, active, latest: active ?? project.conversations[0] };
  });
}

function recoveryCandidate(preferences, project, active, latest, directory) {
  const trustworthy = !problem && !accountProblem && !inFlight &&
    Date.now() - Date.parse(accountAt) <= 65_000 && snapshot?.scoped && !snapshot.partial &&
    latest.availability === 'current' && !latest.turnReadFailed && !latest.staleRunningAt;
  return {
    project: project.id, prefs: projectPreferences(preferences, project.id),
    hidden: preferences.hidden?.[project.id] === true, thread: latest.id,
    scope: trustworthy && snapshot.scopeIdentity ? digest(snapshot.scopeIdentity) : null,
    turn: trustworthy ? latest.turn : null, status: classify(latest), rate: trustworthy && !quotaProblem ? snapshot.rate : null,
    refreshedAt: quotaAt, availability: trustworthy ? latest.availability : 'unknown',
    directory: directory && projectKey(directory) === project.id && projectKey(latest.cwd) === project.id
      ? project.id : null,
    // The independent server establishes listing scope, but cannot confirm the owning client's state.
    identityVerified: false, duplicate: active || latest.locallyLoaded && latest.threadStatus?.type === 'active' ? true : null,
    pendingInput: latest.locallyLoaded && latest.threadStatus?.activeFlags?.some(
      flag => flag === 'waitingOnUserInput' || flag === 'waitingOnApproval') ? true : null,
  };
}

async function recoveryCandidates(preferences) {
  return Promise.all(projectTasks(preferences, false).filter(({ project }) => projectPreferences(preferences, project.id).autoResume)
    .map(async ({ project, active, latest }) => recoveryCandidate(preferences, project, active, latest,
      await existingDirectory(project.cwd))));
}

async function readConfirmations(preferences) {
  const pending = new Set(Object.values(preferences.recoveryConfirmations).filter(entry => !entry.observedTurn)
    .map(entry => entry.target.thread));
  return (await Promise.all(projectTasks(preferences, false).map(async ({ project, active }) => {
    const threads = project.conversations.filter(thread => pending.has(thread.id));
    if (!threads.length) return [];
    const directory = await existingDirectory(project.cwd);
    return threads.map(thread => recoveryCandidate(preferences, project, active, thread, directory));
  }))).flat();
}

function reviewObservations(preferences) {
  if (problem || accountProblem || inFlight) return [];
  return projectTasks(preferences, false).map(({ project, latest }) => {
    const { status, stale } = task(latest);
    const incomplete = snapshot?.partial || project.conversations.some(thread => thread.turnReadFailed);
    return { id: project.id, observed: stale || status !== 'running' && incomplete ? null : reviewObservation(latest, status) };
  });
}

async function readReviewSettings() {
  const preferences = await settings.read();
  const scope = reviewScope();
  if (!scope || !needsReviewObservation(preferences.reviews[scope], reviewObservations(preferences))) return preferences;
  return settings.update(value => {
    const current = reviewScope();
    if (!current) return;
    const reviews = value.reviews[current] ??= Object.create(null);
    recordReviewObservations(reviews, reviewObservations(value));
  }).catch(error => {
    console.error(error.message);
    return preferences;
  });
}

async function dashboard() {
  let preferences;
  let settingsError = false;
  try { preferences = await readReviewSettings(); } catch {
    settingsError = true;
    preferences = { projects: Object.create(null), groups: Object.create(null), recoveryPaused: true,
      recoveryExperiment: false, recoveryTargets: {}, recoveryAttempts: {}, recoveryConfirmations: {}, layout: layoutDefaults };
  }
  const viewPoint = ++revision;
  const rate = snapshot?.rate;
  const hasScope = !problem && !accountProblem && snapshot?.scoped;
  const quotaFresh = !quotaProblem && Date.now() - Date.parse(quotaAt) <= 65_000;
  const providers = copilot.view();
  const base = {
    instance, revision: viewPoint, account: snapshot?.account ?? null, rate: rate ?? null,
    refreshedAt: snapshot?.refreshedAt ?? null, connection: 'Connected', problem,
    refreshing: Boolean(inFlight), nextRefreshAt,
    sources: { account: { at: accountAt, problem: accountProblem }, quota: { at: quotaAt, problem: quotaProblem },
      activity: { at: snapshot?.refreshedAt ?? null, problem }, copilot: { at: providers.at ?? null, status: providers.status } },
    scoped: Boolean(hasScope), partial: snapshot?.partial ?? false, turnFailures: snapshot?.turnFailures ?? 0,
    settingsError, recoveryPaused: preferences.recoveryPaused, recoveryExperiment: preferences.recoveryExperiment,
    layout: preferences.layout, copilot: { status: providers.status, monthly: copilotQuota.view() },
    workspaceLayout: preferences.workspaceLayout ?? workspaceDefaults,
  };
  const reviews = preferences.reviews?.[reviewScope()];
  const projects = await Promise.all(projectTasks(preferences).map(async ({ project, active, latest }) => {
    const prefs = projectPreferences(preferences, project.id);
    const hidden = preferences.hidden?.[project.id] === true;
    const execution = task(latest);
    const isCodex = project.provider === 'codex';
    const candidate = isCodex ? recoveryCandidate(preferences, project, active, latest, project.cwd) : null;
    const card = {
      id: project.id, provider: project.provider, name: project.name, folderName: project.folderName, cwd: project.cwd, prefs, hidden,
      chatgptUrl: chatgptLink(preferences.chatgptLinks?.[project.id])?.url ?? null,
      reviewUpdate: displayedReview(execution.status, reviews?.[project.id]?.update),
      ...execution, updatedAt: latest.updatedAt, latestId: latest.id,
      availability: latest.availability,
      recovery: isCodex ? reviewRecovery({
        prefs, hidden, turn: hasScope && !latest.staleRunningAt && latest.availability === 'current' ? latest.turn : null,
        availability: latest.availability, paused: preferences.recoveryPaused, identityVerified: false,
        ordinaryUsageAllowed: quotaFresh ? rate?.ordinary : null, spendingRestricted: quotaFresh ? rate?.spending : null,
        targetVerified: Boolean(project.cwd && latest.turn?.id && projectKey(latest.cwd) === project.id),
        duplicate: active ? true : null,
        pendingInput: !problem && latest.locallyLoaded && latest.threadStatus?.activeFlags?.some(
          flag => flag === 'waitingOnUserInput' || flag === 'waitingOnApproval') ? true : null,
      }) : null,
      conversations: project.conversations.map(thread => ({
        id: thread.id, name: thread.name, cwd: thread.cwd, updatedAt: thread.updatedAt,
        availability: thread.availability,
        ...task(thread), usage: thread.provider === 'copilot' ? thread.usage : null, defaultProject: threadProjectKey(thread),
      })),
    };
    const directory = await existingDirectory(project.cwd);
    if (!directory && card.recovery) card.recovery.readyForReview = false;
    const verifiedCandidate = candidate && { ...candidate, directory: directory ? candidate.directory : null };
    return { ...card, canOpen: Boolean(directory), editorUri: directory ? editorUri(project.cwd) : null,
      experiment: verifiedCandidate ? recoveryState(verifiedCandidate, preferences) : null,
      manualRecovery: verifiedCandidate ? manualRecoveryState(verifiedCandidate, preferences) : null };
  }));
  return { ...base, projects };
}

function startProcess(executable, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { detached: true, stdio: 'ignore', windowsHide: true });
    child.once('error', reject);
    child.once('spawn', () => { child.unref(); resolve(); });
  });
}

async function bodyOf(request) {
  let content = '';
  for await (const chunk of request) {
    content += chunk;
    if (content.length > 8192) throw new Error('Request too large');
  }
  return JSON.parse(content);
}

const server = createServer(async (request, response) => {
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Referrer-Policy', 'no-referrer');
  response.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
  const json = (code, data) => response.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(data));
  if (request.headers.host !== host || (request.headers.origin && request.headers.origin !== origin)
    || request.headers['sec-fetch-site'] === 'cross-site') return json(403, { error: 'Local dashboard access only.' });
  const route = request.url;
  const method = request.method;
  try {
    const asset = assets.get(route);
    if (method === 'GET' && asset) {
      const content = await readFile(join(import.meta.dirname, 'public', asset[0]));
      return response.writeHead(200, { 'Content-Type': asset[1] + '; charset=utf-8' }).end(content);
    }
    if (method === 'GET' && route === '/api/dashboard') {
      refreshProviders(false);
      return json(200, await dashboard());
    }
    if (method === 'GET' && route === '/api/activity') {
      if (problem || accountProblem || quotaProblem) refresh(false);
      return json(200, await dashboard());
    }
    if (method !== 'POST' || !['/api/refresh', '/api/preferences', '/api/hold', '/api/recovery/pause', '/api/recovery/experiment', '/api/recovery/confirm', '/api/name', '/api/group', '/api/open',
      '/api/hidden', '/api/folder', '/api/layout', '/api/order', '/api/reviews',
      '/api/workspace/layout', '/api/workspace/link', '/api/workspace/arrange', '/api/workspace/focus'].includes(route)) {
      return json(404, { error: 'Page not found.' });
    }
    if (request.headers.origin !== origin || request.headers['content-type'] !== 'application/json') {
      return json(403, { error: 'Same-origin JSON required.' });
    }
    const body = await bodyOf(request).catch(() => null);
    if (!body || typeof body !== 'object' || Array.isArray(body)) return json(400, { error: 'Invalid request.' });
    if (route === '/api/refresh') {
      refreshProviders(true);
      return json(200, await dashboard());
    }
    if (route === '/api/recovery/pause') {
      if (typeof body.paused !== 'boolean') return json(400, { error: 'Invalid recovery pause preference.' });
      await settings.update(value => { value.recoveryPaused = body.paused; });
      return json(200, await dashboard());
    }
    if (route === '/api/recovery/experiment') {
      if (typeof body.enabled !== 'boolean') return json(400, { error: 'Invalid experimental recovery preference.' });
      await settings.update(value => { value.recoveryExperiment = body.enabled; });
      if (body.enabled) await scheduler.tick();
      return json(200, await dashboard());
    }
    if (route === '/api/recovery/confirm') {
      if (typeof body.project !== 'string' || typeof body.key !== 'string' || !/^[0-9a-f]{64}$/.test(body.key)) {
        return json(400, { error: 'Invalid continuation confirmation.' });
      }
      const directory = await existingDirectory(body.project);
      let confirmed = false;
      if (directory) await settings.update(value => {
        const selected = projectTasks(value, false).find(({ project }) => project.id === body.project);
        if (!selected) return false;
        const { project, active, latest } = selected;
        confirmed = confirmManualRecovery(recoveryCandidate(value, project, active, latest, directory), value, body.key);
        return confirmed;
      });
      if (!confirmed) return json(409, { error: 'The exact interruption is already confirmed or its eligibility changed. Reopen Recovery details.' });
      return json(200, await dashboard());
    }
    if (route === '/api/layout') {
      if (!validLayoutPatch(body)) return json(400, { error: 'Invalid project layout preference.' });
      await settings.update(value => Object.assign(value.layout, body));
      return json(200, await dashboard());
    }
    if (route === '/api/workspace/layout') {
      if (!validWorkspaceLayout(body)) return json(400, { error: 'Invalid workspace layout.' });
      await settings.update(value => { value.workspaceLayout = body; });
      return json(200, await dashboard());
    }
    if (route === '/api/reviews') {
      if (!Array.isArray(body.updates) || !body.updates.length || body.updates.length > 100 ||
          body.updates.some(id => typeof id !== 'string' || !/^[0-9a-f-]{36}$/.test(id))) {
        return json(400, { error: 'Invalid project updates.' });
      }
      const scope = reviewScope();
      let reviewed = [];
      await settings.update(value => {
        if (scope && scope === reviewScope()) reviewed = acknowledgeReviews(value.reviews[scope], new Set(body.updates));
      });
      return json(200, { reviewed });
    }
    const view = await dashboard();
    if (route === '/api/group') {
      const thread = [...(snapshot?.threads ?? []), ...copilot.view().threads].find(item => item.id === body.thread);
      const project = view.projects.find(item => item.id === body.target && item.canOpen && item.cwd);
      if (!thread || (body.target !== null && project?.provider !== (thread.provider ?? 'codex'))) {
        return json(400, { error: 'Choose a discovered project directory for this provider.' });
      }
      await settings.update(value => {
        const native = threadProjectKey(thread);
        const before = value.groups[thread.id] ?? native;
        const after = body.target ?? native;
        if (before !== after) resetReviewBaselines(value.reviews, [before, after]);
        if (body.target === null || body.target === native) delete value.groups[thread.id];
        else value.groups[thread.id] = project.id;
        rememberOrder(value, snapshot?.threads ?? []);
      });
      return json(200, await dashboard());
    }
    const project = view.projects.find(item => item.id === body.project);
    if (!project) return json(404, { error: 'Project is unavailable.' });
    if (route === '/api/workspace/link') {
      const link = chatgptLink(body.url);
      if (body.url !== null && !link) return json(400, { error: 'Use a ChatGPT conversation or ChatGPT Project conversation URL.' });
      await settings.update(value => {
        if (link) value.chatgptLinks[project.id] = link.url;
        else delete value.chatgptLinks[project.id];
      });
      return json(200, await dashboard());
    }
    if (route === '/api/workspace/arrange') {
      const directory = project.chatgptUrl && view.workspaceLayout.arrange && await existingDirectory(project.cwd);
      if (!directory || !validDisplay(body.display)) return json(200, { arranged: false, reason: 'Workspace or monitor geometry could not be verified.' });
      return json(200, await arrangeWorkspace(directory, view.workspaceLayout, body.display));
    }
    if (route === '/api/order') {
      if (!['before', 'after'].includes(body.placement) || !view.projects.some(item => item.id === body.target)) {
        return json(400, { error: 'Choose a valid drop position.' });
      }
      if (view.layout.sort !== 'manual') return json(409, { error: 'Choose Manual sorting to move projects.' });
      await settings.update(value => {
        if (value.layout.sort !== 'manual') return;
        rememberOrder(value, snapshot?.threads ?? []);
        value.layout.order = moveProject(value.layout.order, project.id, body.target, body.placement);
      });
      return json(200, await dashboard());
    }
    if (route === '/api/hidden') {
      if (typeof body.hidden !== 'boolean') return json(400, { error: 'Invalid project visibility.' });
      await settings.update(value => {
        if (body.hidden) value.hidden[project.id] = true;
        else delete value.hidden[project.id];
      });
      return json(200, await dashboard());
    }
    if (route === '/api/preferences' || route === '/api/hold') {
      if (project.provider !== 'codex') return json(400, { error: 'Copilot recovery is unavailable.' });
      const patch = route === '/api/hold' ? { hold: body.hold } : body.prefs;
      const known = ['autoResume', 'hold', 'priority'];
      if (!patch || typeof patch !== 'object' || !Object.keys(patch).length ||
          Object.keys(patch).some(key => !known.includes(key)) || !validPreferences({ ...project.prefs, ...patch })) {
        return json(400, { error: 'Invalid recovery preferences.' });
      }
      await settings.update(value => {
        value.projects[project.id] = { ...projectPreferences(value, project.id), ...patch };
        if (patch.autoResume === false) delete value.recoveryTargets[project.id];
      });
      return json(200, await dashboard());
    }
    if (route === '/api/name') {
      const name = displayName(body.name);
      if (name === null) return json(400, { error: 'Enter a display name of up to 100 characters.' });
      await settings.update(value => {
        if (name) value.names[project.id] = name;
        else delete value.names[project.id];
      });
      return json(200, await dashboard());
    }
    const directory = await existingDirectory(project.cwd);
    if (route === '/api/workspace/focus') {
      return json(200, directory ? await focusWorkspace(project.cwd) : { focused: false });
    }
    if (route === '/api/folder') {
      if (!directory) return json(404, { error: 'The project directory is unavailable.' });
      await startProcess(join(process.env.SystemRoot, 'explorer.exe'), [directory]);
      return json(200, { opened: true });
    }
    if (!directory) return json(200, { activation: 'unavailable', diagnostic: 'The project directory is unavailable.' });
    return json(200, await activateProject(project.cwd));
  } catch (error) {
    console.error(error.message);
    if (!response.headersSent) return json(500, { error: 'Request failed. Check the local settings file and server console.' });
    response.end();
  }
});

server.on('error', error => {
  console.error(error.code === 'EADDRINUSE' ? 'Port in use. If the dashboard is already running, open ' + origin : error.message);
  process.exitCode = 1;
});
server.listen(port, '127.0.0.1', () => {
  console.log('Codex Control Center · ' + origin);
  if (process.argv.includes('--open')) {
    startProcess('cmd.exe', ['/d', '/c', 'start', '', origin]).catch(() => console.log('Open ' + origin + ' in your browser.'));
  }
});
