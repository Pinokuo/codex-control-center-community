import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import { companionId, companionProtocol, dashboardOrigins, workspaceDefaults } from '../src/browser-companion/protocol.mjs';

const root = join(import.meta.dirname, '..');
const temp = await mkdtemp(join(tmpdir(), 'ccc-workspace-ui-'));
const outdated = process.argv.includes('--outdated-companion');
const dashboardOrigin = dashboardOrigins[0];
const extension = outdated ? join(temp, 'companion') : join(root, 'src', 'browser-companion');
const edge = join(process.env['ProgramFiles(x86)'], 'Microsoft', 'Edge', 'Application', 'msedge.exe');
const url = 'https://chatgpt.com/c/00000000-0000-4000-8000-000000000033';
const projectUrl = url.replace('/c/', '/g/g-p-fixture/c/');
const alternate = 'https://chatgpt.com/c/00000000-0000-4000-8000-000000000034';
const linked = join(temp, 'linked-workspace');
const fixtureOrigin = 'http://127.0.0.1:' + (process.env.CONTROL_CENTER_WORKSPACE_VERIFY_PORT || '4197');
let app;
let browser;

async function until(check, explanation) {
  for (let i = 0; i < 24; i++) {
    const result = await check();
    if (result) return result;
    await delay(250);
  }
  throw new Error(explanation);
}


try {
  await mkdir(linked);
  if (outdated) {
    await cp(join(root, 'src', 'browser-companion'), extension, { recursive: true });
    const workerPath = join(extension, 'worker.mjs');
    await writeFile(workerPath, (await readFile(workerPath, 'utf8')).replace('protocol: companionProtocol, ', ''));
  }
  const appDir = join(temp, 'dashboard', 'src');
  await mkdir(join(appDir, '..', 'data'), { recursive: true });
  for (const file of ['server.mjs', 'native.mjs', 'settings.mjs', 'model.mjs', 'activity.mjs', 'reviews.mjs', 'recovery.mjs',
    'copilot.mjs', 'copilot-quota.mjs', 'copilot-quota-client.mjs', 'vscode.mjs', 'workspace.mjs', 'workspace-arrange.ps1', 'browser-companion', 'public']) {
    await cp(join(root, 'src', file), join(appDir, file), { recursive: true });
  }
  await writeFile(join(appDir, 'native.mjs'), 'export async function readSnapshot() { return ' + JSON.stringify({
    threads: [{ id: 'editor-fixture', cwd: linked, name: 'Isolated workspace', availability: 'unknown', updatedAt: 1 }],
    refreshedAt: new Date().toISOString(),
  }) + '; }');
  const get = path => fetch(fixtureOrigin + path);
  const post = (path, body) => fetch(fixtureOrigin + path, { method: 'POST',
    headers: { Origin: fixtureOrigin, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  app = spawn(process.execPath, ['server.mjs'], { cwd: appDir, windowsHide: true, stdio: 'ignore',
    env: { ...process.env, CONTROL_CENTER_PORT: new URL(fixtureOrigin).port, CONTROL_CENTER_COPILOT_USER_ROOT: join(temp, 'no-copilot') } });
  await until(() => get('/api/dashboard').then(response => response.json())
    .then(view => view.projects?.length).catch(() => false), 'Isolated dashboard did not discover the workspace.');
  assert.ok((await post('/api/workspace/link', { project: linked.toLowerCase(), url: projectUrl })).ok);
  browser = await chromium.launchPersistentContext(join(temp, 'edge'), { headless: false, executablePath: edge,
    args: ['--disable-extensions-except=' + extension, '--load-extension=' + extension] });
  await browser.route('https://chatgpt.com/**', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Offline ChatGPT fixture</title>' }));
  const worker = browser.serviceWorkers()[0] ?? await browser.waitForEvent('serviceworker', { timeout: 5000 });
  const dashboard = browser.pages()[0];
  await browser.route(dashboardOrigin + '/**', async route => {
    const request = route.request();
    const location = new URL(request.url());
    const resource = location.pathname + location.search;
    const response = request.method() === 'POST'
      ? await post(resource, request.postDataJSON()) : await get(resource);
    await route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers), body: Buffer.from(await response.arrayBuffer()) });
  });
  await dashboard.addInitScript(() => document.addEventListener('click', event => {
    if (event.target.closest('a.card-open')) {
      // The exact fixture folder is open in the isolated Code profile. Avoid launching a copy
      // in the user's default Code profile through the machine-wide URI handler.
      event.preventDefault();
      window.testEditorRequests = (window.testEditorRequests ?? 0) + 1;
    }
  }, true));
  await dashboard.goto(dashboardOrigin);
  const message = (action, params = {}) => dashboard.evaluate(({ id, action, params }) => new Promise(resolve => {
    chrome.runtime.sendMessage(id, { action, ...params }, answer => resolve(answer ?? { error: chrome.runtime.lastError?.message }));
  }), { id: companionId, action, params });
  const monitors = await message('displays');
  assert.ok(monitors.ok && monitors.displays.length);
  if (outdated) {
    assert.equal(monitors.protocol, undefined);
    await dashboard.getByRole('button', { name: 'Open workspace' }).click();
    await dashboard.getByText('Browser companion out of date', { exact: false }).waitFor();
    assert.equal(await dashboard.getByRole('link', { name: 'Open ChatGPT in a new tab' }).getAttribute('href'), projectUrl);
    assert.equal(await dashboard.evaluate(() => window.testEditorRequests), undefined);
    console.log('The graphical dashboard detected the outdated companion and showed the reload instruction and fallback.');
  } else {
  assert.equal(monitors.protocol, companionProtocol);
  const open = (link, layout = null) => message('open', { url: link, layout });
  const empty = await open(url);
  assert.equal(empty.reused, false);
  assert.equal(empty.focused, true);
  const secondWindow = await worker.evaluate(value => chrome.windows.create({ url: value, focused: false }), alternate);
  const repeated = await Promise.all([open(alternate), open(alternate), open(projectUrl)]);
  assert.ok(repeated.every(result => result.ok && result.reused));
  assert.equal(await worker.evaluate(async () => (await chrome.tabs.query({ url: 'https://chatgpt.com/*' })).length), 2);
  const secondBefore = await worker.evaluate(id => chrome.windows.get(id), secondWindow.id);
  const linkedBrowser = await worker.evaluate(async value =>
    (await chrome.tabs.query({ url: value }))[0].windowId, url);

  {
    const opened = dashboard.waitForResponse(response => response.url().endsWith('/api/workspace/arrange'), { timeout: 18000 });
    await dashboard.getByRole('button', { name: 'Open workspace' }).click();
    const result = await (await opened).json();
    assert.equal(result.arranged, false);
    assert.match(result.reason, /no unique VS Code window exposed the full project path/);
    assert.equal(await dashboard.evaluate(() => window.testEditorRequests), 1);
    assert.equal(await worker.evaluate(async () => (await chrome.tabs.query({ url: 'https://chatgpt.com/*' })).length), 2);
    console.log('The graphical dashboard button reused ChatGPT, requested VS Code, and reported the exact-window refusal.');
  }
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  if (browser) await Promise.race([browser.close(), delay(4000)]);
  if (app && app.exitCode == null && app.signalCode == null) {
    const exited = new Promise(resolve => app.once('exit', resolve));
    app.kill();
    await Promise.race([exited, delay(4000)]);
  }
  const valid = await realpath(temp);
  if (valid.toLowerCase().startsWith(join(await realpath(tmpdir()), 'ccc-workspace-ui-').toLowerCase())) {
    await rm(valid, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
  }
}
