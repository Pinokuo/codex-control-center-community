import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { appendFile, cp, mkdir, mkdtemp, readFile, realpath, rm, unlink, writeFile } from 'node:fs/promises';
import { get } from 'node:http';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const root = join(import.meta.dirname, '..');
const temp = await mkdtemp(join(tmpdir(), 'codex-control-browser-'));
const port = process.env.CONTROL_CENTER_VERIFY_PORT || '4188';
const origin = 'http://127.0.0.1:' + port;
const edge = join(process.env['ProgramFiles(x86)'], 'Microsoft', 'Edge', 'Application', 'msedge.exe');
const processes = [];

function start(executable, args, options = {}) {
  const child = spawn(executable, args, { stdio: 'ignore', windowsHide: true, ...options });
  child.on('error', error => console.error(error.message));
  processes.push(child);
  return child;
}

async function until(check, message, timeout = 55_000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const result = await Promise.resolve().then(check).catch(() => null);
    if (result) return result;
    await delay(200);
  }
  throw new Error(message);
}

let socket;
let appProcess;
async function activityFixture(appDir, env) {
  env.CODEX_HOME = join(temp, 'codex');
  const sessions = join(env.CODEX_HOME, 'sessions');
  await mkdir(sessions, { recursive: true });
  const threads = [];
  const historicalDate = new Date(Date.now() - 86_400_000).toISOString();
  const historicalSeconds = Date.parse(historicalDate) / 1000;
  const event = (type, turn, extra = {}) => JSON.stringify({
    timestamp: new Date().toISOString(), type: 'event_msg', payload: { type, turn_id: turn, ...extra },
  }) + '\n';
  for (let i = 0; i < 9; i++) {
    const id = '00000000-0000-4000-8000-' + String(i).padStart(12, '0');
    const name = 'Project ' + i;
    const cwd = join(temp, name);
    const rollout = join(sessions, 'rollout-' + i + '.jsonl');
    await mkdir(cwd);
    const historical = i === 6 ? JSON.stringify({ timestamp: historicalDate, type: 'event_msg',
      payload: { type: 'task_started', turn_id: id } }) + '\n' : i === 8 ? JSON.stringify({ timestamp: historicalDate, type: 'event_msg',
      payload: { type: 'task_complete', turn_id: id, error: { codex_error_info: 'usage_limit_exceeded',
        rate_limit_reached_type: 'workspace_owner_credits_depleted',
        message: 'Your workspace is out of credits. Internal marker to omit.' } } }) + '\n' : '';
    await writeFile(rollout, JSON.stringify({ type: 'session_meta', payload: { id, cwd } }) + '\n' +
      (i < 4 ? event('task_started', id) : historical));
    threads.push({ id, name, cwd, rollout, availability: i === 5 ? 'other' : 'current', locallyLoaded: false,
      updatedAt: Math.floor(Date.now() / 1000), turn: i === 5 ? null : i === 6 ? { id, status: 'interrupted' } : i < 4 ? {
        id, status: 'completed', completedAt: Math.floor(Date.now() / 1000),
      } : { id, status: 'completed' } });
  }
  env.CONTROL_CENTER_COPILOT_USER_ROOT = join(temp, 'vscode');
  const copilotWorkspace = join(env.CONTROL_CENTER_COPILOT_USER_ROOT, 'workspaceStorage', 'test-workspace');
  await mkdir(join(copilotWorkspace, 'chatSessions'), { recursive: true });
  await writeFile(join(copilotWorkspace, 'workspace.json'), JSON.stringify({ folder: pathToFileURL(threads[7].cwd).href }));
  const copilotId = threads[7].id;
  await writeFile(join(copilotWorkspace, 'chatSessions', copilotId + '.jsonl'), JSON.stringify({ kind: 0, v: {
    sessionId: copilotId, requests: [{ agent: { extensionId: { value: 'GitHub.copilot-chat' } },
      modelState: { value: 1, completedAt: Date.now() }, sessionCopilotCredits: 1.25, sessionCopilotCreditsStatus: 'complete',
      copilotCredits: .25, promptTokens: 1000, completionTokens: 50 }],
  } }) + '\n');
  const older = threads[8];
  const scope = createHash('sha256').update(JSON.stringify(['editor@example.invalid', 'Northstar Demo'])).digest('hex');
  await mkdir(join(appDir, '..', 'data'));
  await writeFile(join(appDir, 'copilot-quota-client.mjs'), `console.log(JSON.stringify({status:'available', used:62.5,
    resetsAt:Date.now()+86_400_000}));`);
  await writeFile(join(appDir, '..', 'data', 'settings.json'), JSON.stringify({
    version: 1, projects: {}, groups: {}, reviews: { [scope]: { [older.cwd.toLowerCase()]: {
      observed: { status: 'billing', at: historicalSeconds, conversation: older.id, turn: older.id },
    } } },
  }));
  const file = join(appDir, 'native-fixture.json');
  const attempts = join(appDir, 'native-attempts.log');
  await writeFile(attempts, '');
  await writeFile(join(appDir, 'native.mjs'), `import { appendFile, readFile } from 'node:fs/promises';
    import { setTimeout as delay } from 'node:timers/promises';
    export async function readSnapshot() {
      const fixture = JSON.parse(await readFile(new URL('./native-fixture.json', import.meta.url), 'utf8'));
      await appendFile(new URL('./native-attempts.log', import.meta.url), '1');
      if (fixture.delay) await delay(fixture.delay);
      if (fixture.failure) throw Object.assign(new Error('Fixture Codex failure'), { scopeIdentity: fixture.scopeIdentity });
      return { ...fixture, refreshedAt: new Date().toISOString() };
    }`);
  const update = (ordinary = true, spending = false, failure = false, rateMissing = false, delay = 0) => writeFile(file, JSON.stringify({
    threads, failure, delay, scoped: true, scopeIdentity: 'fixture-account', account: { email: 'editor@example.invalid', workspace: 'Northstar Demo' },
    rate: rateMissing ? null : { fiveHours: { used: ordinary ? 10 : 100, resetsAt: Math.floor(Date.now() / 1000) + 60 },
      week: { used: 10 }, ordinary, spending, billing: spending, additionalCredits: false },
  }));
  await update();
  const profilePath = join(env.CONTROL_CENTER_COPILOT_USER_ROOT, 'profiles');
  const agentRoot = join(temp, 'agent-host');
  const agentId = '00000000-0000-4000-8000-000000000022';
  const agentDir = join(agentRoot, agentId);
  const eventFile = join(agentDir, 'events.jsonl');
  const agentEvent = (type, data) => JSON.stringify({ type, timestamp: new Date().toISOString(), data }) + '\n';
  await cp(join(appDir, 'copilot.mjs'), join(appDir, 'copilot-impl.mjs'));
  await writeFile(join(appDir, 'copilot.mjs'), `import { copilotMonitor as makeMonitor } from './copilot-impl.mjs';
    export { copilotAgentStatus } from './copilot-impl.mjs';
    export const copilotMonitor = () => makeMonitor([process.env.CONTROL_CENTER_COPILOT_USER_ROOT], ${JSON.stringify(agentRoot)});`);
  const startAgent = async () => {
    await mkdir(agentDir, { recursive: true });
    await writeFile(join(agentDir, 'workspace.yaml'), ['id: ' + agentId, 'cwd: ' + threads[7].cwd,
      'host_type: github', 'client_name: vscode-agent-host'].join('\n'));
    await writeFile(eventFile, agentEvent('session.start', { sessionId: agentId, context: { cwd: threads[7].cwd } }) +
      agentEvent('assistant.turn_start', {}));
  };
  return { append: (i, type, extra) => appendFile(threads[i].rollout, event(type, threads[i].id, extra)), update,
    startAgent, agentEvent: (type, data) => appendFile(eventFile, agentEvent(type, data)),
    nativeCalls: async () => (await readFile(attempts, 'utf8')).length,
    progress: i => appendFile(threads[i].rollout, event('item_completed', threads[i].id, { thread_id: threads[i].id })),
    failCopilot: failed => failed ? writeFile(profilePath, 'invalid profile root') : unlink(profilePath) };
}

async function verify() {
  const appDir = join(temp, 'app', 'src');
  const env = { ...process.env, CONTROL_CENTER_PORT: port };
  for (const name of Object.keys(env).filter(key => /^(ELECTRON_|VSCODE_)/i.test(key))) delete env[name];
  const launch = () => start(process.execPath, ['server.mjs'], { cwd: appDir, stdio: ['ignore', 'ignore', 'inherit'], env });
  let fixture;
  async function restartDashboard() {
    const exit = new Promise(resolve => appProcess.once('exit', resolve));
    appProcess.kill();
    await exit;
    appProcess = launch();
    await until(async () => (await fetch(origin)).ok, 'Dashboard did not restart.');
  }
  {
    for (const file of ['server.mjs', 'native.mjs', 'model.mjs', 'settings.mjs', 'reviews.mjs', 'activity.mjs', 'recovery.mjs',
      'copilot.mjs', 'copilot-quota.mjs', 'copilot-quota-client.mjs', 'vscode.mjs', 'workspace.mjs', 'workspace-arrange.ps1', 'workspace-focus.ps1', 'browser-companion', 'public']) {
      await cp(join(root, 'src', file), join(appDir, file), { recursive: true });
    }
    fixture = await activityFixture(appDir, env);
    appProcess = launch();
  }
  await until(async () => (await fetch(origin)).ok, 'Dashboard did not start.');
  const badHost = await new Promise((resolve, reject) => {
    get(origin, { headers: { Host: 'untrusted.test' } }, response => {
      response.resume();
      resolve(response.statusCode);
    }).on('error', reject);
  });
  assert.equal(badHost, 403);
  assert.equal((await fetch(origin + '/api/refresh', { method: 'POST', headers: {
    Origin: 'http://untrusted.test', 'Content-Type': 'application/json',
  }, body: '{}' })).status, 403);
  assert.equal((await fetch(origin + '/api/preferences', { method: 'POST', headers: {
    'Content-Type': 'application/json',
  }, body: '{}' })).status, 403);

  const profile = join(temp, 'edge');
  const browser = start(edge, ['--headless=new',
    '--disable-gpu', '--disable-extensions', '--no-first-run', '--remote-debugging-port=0', '--user-data-dir=' + profile, 'about:blank'], { env });
  const debugPort = (await until(() => readFile(join(profile, 'DevToolsActivePort'), 'utf8'), 'Edge did not start.')).split(/\r?\n/)[0];
  const targets = await (await fetch('http://127.0.0.1:' + debugPort + '/json/list')).json();
  socket = new WebSocket(targets.find(item => item.type === 'page').webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
  let id = 0;
  const pending = new Map();
  const errors = [];
  const pendingDiagnostics = [];
  let scheduledRequests = 0;
  let handlerRequest;
  socket.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data);
    if (message.method === 'Runtime.exceptionThrown') {
      const detail = message.params.exceptionDetails;
      const diagnostic = { message: detail.exception?.description || detail.text, url: detail.url, line: detail.lineNumber };
      errors.push(diagnostic);
      if (detail.exception?.objectId && diagnostic.message === 'Object') {
        pendingDiagnostics.push(send('Runtime.getProperties', { objectId: detail.exception.objectId, ownProperties: true })
          .then(({ result }) => {
            diagnostic.details = Object.fromEntries(result.filter(property => ['name', 'code', 'message'].includes(property.name))
              .map(property => [property.name, property.value?.value]));
          }).catch(() => {}));
      }
    }
    if (message.method === 'Network.requestWillBeSent' && message.params.request.url === origin + '/api/dashboard') scheduledRequests++;
    if (['Page.frameRequestedNavigation', 'Page.frameScheduledNavigation'].includes(message.method) &&
        message.params.url.startsWith('vscode://file/')) handlerRequest = performance.now();
    if (message.method === 'Log.entryAdded' && /Launched external handler.*vscode:\/\/file\//i.test(message.params.entry.text)) {
      handlerRequest = performance.now();
    }
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    clearTimeout(request.timer);
    if (message.error) request.reject(new Error(message.error.message));
    else request.resolve(message.result);
  });
  function send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const requestId = ++id;
      const timer = setTimeout(() => { pending.delete(requestId); reject(new Error(method + ' timed out.')); }, 15_000);
      pending.set(requestId, { resolve, reject, timer });
      socket.send(JSON.stringify({ id: requestId, method, params }));
    });
  }
  async function page(expression) {
    const result = await send('Runtime.evaluate', { expression, returnByValue: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  }
  await send('Runtime.enable');
  await send('Page.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 1920, height: 945, deviceScaleFactor: 1, mobile: false });
  await send('Page.navigate', { url: origin });
  const projectCount = await until(() => page(fixture
    ? "document.querySelectorAll('.card').length === 10 && 10"
    : "document.querySelector('#last-refresh').dataset.at && document.querySelectorAll('.card').length"), 'No live project cards appeared.');
  if (fixture) {
    assert.equal(projectCount, 10);
    const status = i => `Array.from(document.querySelectorAll('.card')).find(card => !card.dataset.project.startsWith('copilot:') && card.querySelector('h3').textContent === 'Project ${i}')`;
    const expect = (i, value) => until(() => page(`${status(i)}?.classList.contains('status-${value}')`), `Project ${i} did not show ${value}.`);
    const refreshFixture = async () => {
      await until(() => page("!document.querySelector('#refresh').disabled"), 'The fixture refresh control stayed disabled.');
      await page("document.querySelector('#refresh').click()");
      await until(() => page("!document.querySelector('#refresh').disabled"), 'The fixture refresh did not settle.');
    };
    for (let i = 0; i < 4; i++) await expect(i, 'running');
    assert.equal(await page(`getComputedStyle(${status(0)}).backgroundColor`), 'rgb(28, 44, 70)');
    assert.equal(await page("getComputedStyle(document.querySelector('[data-project^=\"copilot:\"]')).backgroundColor"), 'rgb(23, 49, 40)');
    assert.equal(await page("document.querySelectorAll('.status-running.card-unreviewed').length"), 0);
    await expect(4, 'completed');
    await expect(8, 'interrupted');
    assert.ok(await page(`${status(8)}.querySelector('.badge.interrupted').textContent.includes('Historical')`));
    const historicalTooltip = await page(`${status(8)}.querySelector('.badge.interrupted').title`);
    assert.match(historicalTooltip, /was out of credits/);
    assert.doesNotMatch(historicalTooltip, /Internal marker/);
    assert.equal(await page(`${status(8)}.classList.contains('card-unreviewed')`), false);
    assert.ok(await page("document.documentElement.scrollHeight <= innerHeight"));
    await expect(6, 'running');
    assert.ok(await page(`${status(6)}.querySelector('.badge.running').textContent.includes('Stale')`));
    assert.ok(await page(`${status(6)}.textContent.includes('Last verified')`));
    assert.ok(await page(`${status(6)}.classList.contains('card-stale') && ${status(6)}.querySelector('[data-verified-at]').textContent.includes('ago')`));
    assert.equal(await page(`getComputedStyle(${status(6)}).outlineColor`), 'rgb(255, 196, 94)');
    assert.equal(await page(`${status(6)}.classList.contains('card-unreviewed')`), false);
    await page("document.querySelector('#stale-only').click()");
    assert.equal(await page("document.querySelectorAll('.card').length"), 1);
    assert.ok(await page("document.querySelector('#count').textContent.includes('9 filtered')"));
    await page("document.querySelector('#stale-only').click()");
    await page("document.querySelector('#provider-filter').focus(); document.querySelector('#provider-filter').value = 'copilot'; document.querySelector('#provider-filter').dispatchEvent(new Event('change'))");
    assert.equal(await page("document.querySelectorAll('.card').length"), 1);
    assert.equal(await page("document.querySelector('.card .badge.provider').textContent"), 'Copilot');
    assert.equal(await page("Boolean(document.querySelector('.card .recovery-controls'))"), false);
    assert.equal(await page("document.activeElement.id"), 'provider-filter');
    await page("document.querySelector('#provider-filter').value = 'codex'; document.querySelector('#provider-filter').dispatchEvent(new Event('change'))");
    assert.equal(await page("document.querySelectorAll('.card').length"), 9);
    await page("document.querySelector('#provider-filter').value = ''; document.querySelector('#provider-filter').dispatchEvent(new Event('change'))");
    for (const [width, height] of [[820, 1050], [390, 844]]) {
      await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
      assert.ok(await page("document.documentElement.scrollWidth <= innerWidth"));
    }
    await send('Emulation.setDeviceMetricsOverride', { width: 1920, height: 945, deviceScaleFactor: 1, mobile: false });
    await until(() => page("document.querySelector('#copilot-monthly').textContent.includes('62.5% used')"), 'Copilot monthly SDK fixture was not shown.');
    assert.ok(await page(`(() => {
      const progress = [...document.querySelectorAll('#metrics progress')];
      return progress.map(p => p.value).join(',') === '10,10,62.5' &&
        progress.every(p => p.offsetHeight === 7 && p.parentElement.offsetTop === progress[0].parentElement.offsetTop) &&
        document.querySelector('#copilot-monthly').textContent.includes('Resets ');
    })()`));
    assert.equal(await page("document.querySelector('#quota-sticky').hidden"), true);
    for (const [width, height] of [[1440, 540], [768, 740], [390, 844]]) {
      await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
      await until(() => page(`innerWidth === ${width} && innerHeight === ${height}`), `Viewport did not settle at ${width}px.`);
      await page('scrollTo(0, scrollY + document.querySelector("#metrics").closest("section").getBoundingClientRect().bottom + 40)');
      await until(() => page(`(() => {
        const quota = document.querySelector('#quota-strip');
        const bounds = quota.getBoundingClientRect();
        return quota.textContent.includes('Copilot 62.5%') && bounds.top >= -1 && bounds.top <= 1 &&
          bounds.height > 0 && bounds.height <= 62 && document.documentElement.scrollWidth <= innerWidth &&
          [...quota.querySelectorAll('progress')].map(p => p.value + ':' + p.offsetHeight).join(',') === '10:3,10:3,62.5:3';
      })()`), `Compact quota strip did not stick at ${width}px.`, 8000).catch(async error => {
        const detail = await page(`(() => { const p = document.querySelector('#quota-strip'); const r = p.getBoundingClientRect();
          return { y:scrollY, view:innerWidth, documentWidth:document.documentElement.scrollWidth, top:r.top, height:r.height,
            metricBottom:document.querySelector('#metrics').getBoundingClientRect().bottom };
        })()`);
        throw new Error(error.message + ' ' + JSON.stringify(detail));
      });
      if (width !== 768) {
        await page("document.querySelectorAll('.card-title p').forEach(p => { p.textContent = 'C:/Demo Workspace/' + p.closest('.card').querySelector('h3').textContent; p.removeAttribute('title'); })");
        const stickyCapture = await send('Page.captureScreenshot', { format: 'png' });
        await mkdir(join(root, 'data'), { recursive: true });
        await writeFile(join(root, 'data', 'quota-sticky-' + width + '.png'), Buffer.from(stickyCapture.data, 'base64'));
      }
      await page('scrollTo(0, 0)');
      await until(() => page("document.querySelector('#quota-sticky').hidden"), 'Quota strip stayed visible over the overview.');
    }
    await send('Emulation.setDeviceMetricsOverride', { width: 1920, height: 945, deviceScaleFactor: 1, mobile: false });
    await page(`for (const item of document.querySelectorAll('.card-title p')) {
      item.textContent = 'C:/Demo Workspace/' + item.closest('.card').querySelector('h3').textContent;
    }`);
    const capture = await send('Page.captureScreenshot', { format: 'png' });
    await mkdir(join(root, 'data'), { recursive: true });
    await writeFile(join(root, 'data', 'demo-dashboard.png'), Buffer.from(capture.data, 'base64'));
    await fixture.progress(6);
    await until(() => page(`${status(6)}.classList.contains('status-running') && !${status(6)}.classList.contains('card-stale')`),
      'Fresh activity did not clear the amber frame.');
    await fixture.append(5, 'task_started');
    await expect(5, 'running');
    assert.match(await page(`${status(5)}.querySelector('.card-head').textContent`), /Other account/);
    assert.match(await page(`${status(5)}.querySelector('.badge.running').title`), /Local lifecycle/);
    await page(`window.greenFlash = false; new MutationObserver(() => {
      if ([${[0, 1, 2].map(status).join(',')}].some(card => card?.classList.contains('status-completed'))) window.greenFlash = true;
    }).observe(document.querySelector('#projects'), { childList: true, subtree: true, attributes: true });`);
    const quota = { codex_error_info: 'usage_limit_exceeded', message: 'Usage limit reached.' };
    await fixture.append(0, 'token_count', { rate_limits: { limit_id: 'codex',
      primary: { window_minutes: 300, used_percent: 100 }, secondary: { window_minutes: 10080, used_percent: 20 } } });
    await fixture.append(0, 'token_count', { rate_limits: { limit_id: 'premium',
      credits: { has_credits: false }, rate_limit_reached_type: 'workspace_owner_credits_depleted' } });
    await fixture.append(0, 'task_complete', { error: { ...quota, message: 'Your workspace is out of credits.' }, last_agent_message: null });
    await fixture.append(1, 'task_complete', { last_agent_message: null });
    await fixture.append(2, 'error', { ...quota, will_retry: false });
    await fixture.append(3, 'task_complete', { last_agent_message: 'Done.' });
    await fixture.append(5, 'task_complete', { last_agent_message: 'Done.' });
    await fixture.append(6, 'task_complete', { last_agent_message: 'Done.' });
    await expect(0, 'quota');
    assert.match(await page(`${status(0)}.querySelector('.badge.quota').title`), /workspace_owner_credits_depleted/);
    await expect(2, 'quota');
    await expect(1, 'running');
    assert.equal(await page("document.querySelector('.metric:last-child strong').textContent"), 'Allowed');
    await fixture.append(1, 'error', quota);
    await fixture.append(2, 'task_complete');
    await expect(1, 'quota');
    await expect(3, 'completed');
    await expect(5, 'completed');
    assert.match(await page(`${status(5)}.querySelector('.badge.completed').textContent`), /Historical/);
    assert.equal(await page(`${status(5)}.classList.contains('card-unreviewed')`), false);
    await expect(6, 'completed');
    assert.equal(await page('window.greenFlash'), false);
    assert.ok(await page(`[${[0, 1, 2].map(status).join(',')}].every(card => card?.querySelector('.review-badge')?.textContent === 'New update')`));
    await page(`${status(0)}.querySelector('.recovery-controls button').click()`);
    await until(() => page(`${status(0)}.querySelector('.recovery-controls button').getAttribute('aria-pressed') === 'true'`), 'Per-project opt-in was not saved.');
    assert.equal(await page("document.querySelector('#recovery-experiment').getAttribute('aria-pressed')"), 'false');
    await page("document.querySelector('#recovery-pause').click()");
    await until(() => page("document.querySelector('#recovery-pause').textContent === 'Global pause off'"), 'Global pause did not change.');
    await page("document.querySelector('#recovery-experiment').click()");
    await until(() => page("document.querySelector('#recovery-experiment').getAttribute('aria-pressed') === 'true'"), 'The preview preference was not applied.');
    await until(() => page(`${status(0)}?.querySelector('.recovery-fact').textContent === 'Continuation ready for confirmation.'`), 'The opted-in project did not offer supervised review.');
    assert.equal(await page(`${status(1)}.querySelector('.recovery-fact').textContent`), 'Disabled');
    await fixture.update(false);
    await refreshFixture();
    await until(() => page(`${status(0)}.querySelector('.recovery-fact').textContent === 'Waiting for quota'`), 'The preview did not show the quota wait.');
    await fixture.update(true);
    await refreshFixture();
    await until(() => page(`${status(0)}.querySelector('.recovery-fact').textContent === 'Continuation ready for confirmation.'`), 'The reset did not return the opted-in project to review.');
    await fixture.append(2, 'error', { ...quota, rate_limit_reached_type: 'workspace_owner_usage_limit_reached' });
    await fixture.update(false, true);
    await refreshFixture();
    await expect(2, 'billing');
    await expect(4, 'completed');
    await until(() => page("document.querySelector('#metrics').textContent.includes('Included allowance exhausted') && document.querySelector('#metrics').textContent.includes('Billing or spending restriction reported')"),
      'Quota and billing were not displayed independently.');
    assert.doesNotMatch(await page(`${status(4)}.querySelector('.recovery-fact').textContent`), /spending|billing/i);
    assert.equal(await page(`${status(8)}.classList.contains('card-unreviewed')`), false);
    assert.equal(await page("document.querySelector('#recovery-experiment').getAttribute('aria-pressed')"), 'true');
    assert.equal(await page(`${status(1)}.querySelector('.recovery-fact').textContent`), 'Disabled');
    assert.equal(await page('window.greenFlash'), false);
    await restartDashboard();
    await send('Page.reload');
    await expect(0, 'quota');
    await expect(1, 'quota');
    await expect(2, 'billing');
    await expect(4, 'completed');
    await until(() => page("!document.querySelector('#refresh').disabled"), 'The restarted fixture was still refreshing.');
    const resetBeforeFailure = await page("document.querySelector('.metric [data-reset]').dataset.reset");
    const calls = await fixture.nativeCalls();
    await fixture.update(true, false, false, true, 2500);
    const trigger = () => fetch(origin + '/api/refresh', { method: 'POST', headers: {
      Origin: origin, 'Content-Type': 'application/json',
    }, body: '{}' }).then(response => response.json());
    const responses = await Promise.all([trigger(), trigger(), fetch(origin + '/api/dashboard').then(response => response.json())]);
    assert.ok(responses.every(response => response.refreshing === true));
    await until(async () => await fixture.nativeCalls() === calls + 1, 'The fixture refresh did not start.');
    await until(() => page("document.querySelector('#notice').textContent.includes('Codex quota could not be refreshed')"), 'Quota failure was not displayed.');
    assert.equal(await page("document.querySelector('.metric [data-reset]').dataset.reset"), resetBeforeFailure);
    assert.equal(await page("document.querySelector('#connection').textContent"), 'Connected');
    await expect(4, 'completed');
    await fixture.update(true, false, true);
    await until(() => page("document.querySelector('#notice').textContent.includes('Fixture Codex failure')"), 'Codex activity retry failed to expose the provider error.');
    assert.equal(await page("document.querySelector('#connection').textContent"), 'Connected');
    assert.ok(await page("Array.from(document.querySelectorAll('.card .badge.provider')).some(badge => badge.textContent === 'Copilot')"));
    await fixture.update();
    await fixture.failCopilot(true);
    await refreshFixture();
    await until(() => page("document.querySelector('#connection').textContent === 'Connected' && document.querySelector('#notice').textContent.includes('Copilot history could not be refreshed')"), 'Provider failures were not isolated.');
    await expect(4, 'completed');
    await fixture.failCopilot(false);
    await refreshFixture();
    if (process.argv.includes('--accessibility')) {
      const { chromium } = await import('playwright-core');
      const { default: axe } = await import('axe-core');
      const connection = await chromium.connectOverCDP('http://127.0.0.1:' + debugPort);
      try {
        const ui = connection.contexts()[0].pages().find(candidate => candidate.url().startsWith(origin + '/'));
        assert.ok(ui, 'Playwright could not select the dashboard tab.');
        const abortRead = route => route.abort('failed');
        await ui.route('**/api/activity', abortRead);
        await ui.locator('#connection').filter({ hasText: 'Stale' }).waitFor();
        assert.ok(await ui.getByText('Showing the last dashboard response', { exact: false }).isVisible());
        assert.ok(await ui.locator('[data-reset]').count());
        await ui.unroute('**/api/activity', abortRead);
        await ui.locator('#connection').filter({ hasText: 'Connected' }).waitFor();
        let reportHeld;
        let releaseHeld;
        const held = new Promise(resolve => { reportHeld = resolve; });
        const released = new Promise(resolve => { releaseHeld = resolve; });
        const holdOlderView = async route => {
          const response = await route.fetch();
          reportHeld();
          await released;
          await route.fulfill({ response });
        };
        await ui.route('**/api/activity', holdOlderView, { times: 1 });
        await until(async () => Promise.race([held.then(() => true), delay(100).then(() => false)]), 'No activity view was captured.');
        try {
          await ui.locator('#project-columns').selectOption('4');
          await ui.locator('#projects[data-columns="4"]').waitFor();
        } finally { releaseHeld(); }
        await ui.locator('#projects[data-columns="4"]').waitFor();
        await ui.locator('#project-columns').selectOption('auto');
        await ui.locator('#account-filter').focus();
        await ui.keyboard.press('Tab');
        assert.ok(await ui.locator('#provider-filter').evaluate(element => element === document.activeElement));
        await ui.keyboard.press('ArrowDown');
        await ui.keyboard.press('Enter');
        assert.equal(await ui.locator('#provider-filter').inputValue(), 'codex');
        assert.equal(await ui.locator('.card').count(), 9);
        await ui.locator('#provider-filter').selectOption('');
        const copilot = ui.locator('.card[data-project^="copilot:"]');
        await copilot.getByRole('button', { name: /Conversations/ }).click();
        await ui.getByText('Conversation details and grouping').click();
        assert.ok(await ui.getByText('Recorded session AI credits').isVisible());
        assert.ok(await ui.getByText('1.25', { exact: true }).isVisible());
        await ui.keyboard.press('Escape');
        await fixture.startAgent();
        await refreshFixture();
        await copilot.locator('.badge.running').waitFor({ timeout: 45000 });
        await fixture.agentEvent('permission.requested', { requestId: 'fixture-approval', promptRequest: { kind: 'shell' } });
        await copilot.locator('.badge.input').waitFor();
        await fixture.failCopilot(true);
        await fixture.update(true, false, false, true);
        await ui.locator('#refresh').click();
        await ui.getByText('Some Copilot history could not be refreshed.', { exact: false }).waitFor();
        assert.ok(await copilot.locator('.badge.input').isVisible());
        await fixture.agentEvent('permission.completed', { requestId: 'fixture-approval' });
        await fixture.agentEvent('tool.execution_complete', { turnId: 'fixture-model-turn' });
        await copilot.locator('.badge.running').waitFor();
        assert.equal(await copilot.locator('.monitor-warning').count(), 0);
        await fixture.failCopilot(false);
        await fixture.update();
        const linked = ui.locator('.card').filter({ has: ui.getByRole('heading', { name: 'Project 0', exact: true }) });
        const focusRequests = [];
        await ui.route('**/api/workspace/focus', route => {
          focusRequests.push(route.request().postDataJSON());
          return route.fulfill({ json: { focused: true } });
        });
        // Keep the real card handler but use a fragment in this fixture to avoid starting VS Code.
        await linked.locator('.card-open').evaluate(anchor => {
          anchor.href = '#projects-heading';
        });
        await linked.locator('.card-open').press('Enter');
        await until(() => focusRequests.length === 1, 'A direct keyboard activation did not request workbench focus.');
        assert.ok(focusRequests[0].project.endsWith('project 0'));
        const panel = ui.getByRole('dialog');
        const url = 'https://chatgpt.com/g/g-p-fixture/c/00000000-0000-4000-8000-000000000033';
        await linked.locator('.card-menu summary').click();
        await linked.getByRole('button', { name: 'Add ChatGPT link' }).click();
        assert.ok(await panel.getByLabel('ChatGPT conversation URL').evaluate(input => document.activeElement === input));
        await panel.getByLabel('ChatGPT conversation URL').fill(url + '?source=fixture');
        await panel.getByRole('button', { name: 'Save link' }).click();
        await linked.getByRole('button', { name: 'Open workspace' }).waitFor();
        await ui.getByRole('button', { name: 'Workspace layout' }).click();
        const split = panel.getByRole('slider', { name: 'ChatGPT width' });
        for (const [width, height] of [[820, 1050], [390, 844]]) {
          await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
          assert.ok(await panel.evaluate(element => element.scrollWidth <= element.clientWidth));
        }
        await send('Emulation.setDeviceMetricsOverride', { width: 1920, height: 945, deviceScaleFactor: 1, mobile: false });
        await split.focus();
        await ui.keyboard.press('End');
        assert.equal(await split.inputValue(), '80');
        await ui.keyboard.press('Home');
        assert.equal(await split.inputValue(), '20');
        await panel.getByRole('button', { name: '70 / 30' }).click();
        await split.focus();
        await ui.keyboard.press('ArrowLeft');
        assert.equal(await split.inputValue(), '65');
        assert.equal(await split.getAttribute('aria-valuetext'), 'ChatGPT 65%, VS Code 35%');
        assert.equal(await panel.locator('.workspace-preview').innerText(), 'ChatGPT 65%\nVS Code 35%');
        await panel.getByLabel('ChatGPT position').selectOption('right');
        assert.ok(await panel.locator('.workspace-preview').evaluate(element =>
          element.firstElementChild.getBoundingClientRect().left > element.lastElementChild.getBoundingClientRect().left));
        await panel.screenshot({ path: join(root, 'data', 'demo-layout.png') });
        await panel.getByRole('button', { name: 'Save workspace layout' }).click();
        await panel.waitFor({ state: 'hidden' });
        await restartDashboard();
        await ui.reload();
        await linked.getByRole('button', { name: 'Open workspace' }).waitFor();
        await ui.getByRole('button', { name: 'Workspace layout' }).click();
        assert.equal(await split.inputValue(), '65');
        assert.equal(await panel.getByLabel('ChatGPT position').inputValue(), 'right');
        await ui.keyboard.press('Escape');
        await linked.locator('.card-menu summary').click();
        await linked.getByRole('button', { name: 'Open ChatGPT' }).click();
        assert.equal(await panel.getByRole('link', { name: 'Open ChatGPT in a new tab' }).getAttribute('href'), url);
        await ui.keyboard.press('Escape');
        await linked.locator('.card-menu summary').click();
        await linked.getByRole('button', { name: 'Edit ChatGPT link' }).click();
        const edited = url.replace('/g/g-p-fixture', '').replace(/33$/, '34');
        await panel.getByLabel('ChatGPT conversation URL').fill(edited);
        await panel.getByRole('button', { name: 'Save link' }).click();
        await panel.waitFor({ state: 'hidden' });
        await linked.locator('.card-menu summary').click();
        await linked.getByRole('button', { name: 'Edit ChatGPT link' }).click();
        assert.equal(await panel.getByLabel('ChatGPT conversation URL').inputValue(), edited);
        await panel.getByRole('button', { name: 'Remove link' }).click();
        await linked.getByRole('button', { name: 'Open workspace' }).waitFor({ state: 'detached' });
        await ui.evaluate(axe.source);
        const issues = await ui.evaluate(async () => (await window.axe.run({
          runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] },
        })).violations.map(item => ({ id: item.id, targets: item.nodes.map(node => node.target) })));
        assert.deepEqual(issues, []);
        await linked.getByRole('button', { name: 'Review continuation' }).click();
        await panel.getByRole('button', { name: 'Confirm for manual continuation' }).click();
        await panel.getByText('Confirmation recorded. Waiting for a new turn.', { exact: true }).waitFor();
        await panel.getByText('Continue the unfinished task from the existing conversation context.', { exact: false }).waitFor();
        await ui.keyboard.press('Escape');
        await fixture.append(0, 'task_started', { turn_id: '00000000-0000-4000-8000-000000000033' });
        await linked.getByText('New turn observed in the original conversation.', { exact: true }).waitFor();
      } finally {
        await connection.close();
      }
      console.log('Playwright verified keyboard provider filtering and the axe WCAG A/AA scan found no violations.');
    }
    await Promise.all(pendingDiagnostics);
    assert.deepEqual(errors, []);
    console.log('Edge replay verified intermediate and stale execution, billing, restart, provider filtering, and ten mixed cards at 1920×945 without scrolling, plus tablet and mobile widths.');
    return;
  }
}
try {
  await verify();
} finally {
  socket?.close();
  for (const child of processes.reverse()) child.kill();
  // Delete only the directory created for this run, after checking its resolved parent.
  const safeParent = await realpath(tmpdir());
  const safeTemp = await realpath(temp);
  if (safeTemp.toLowerCase().startsWith(join(safeParent, 'codex-control-browser-').toLowerCase())) {
    await rm(safeTemp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
  }
}
