import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { browserBounds, chatgptLink, dashboardOrigin, validWorkspaceLayout, workspaceDefaults } from '../src/browser-companion/protocol.mjs';
import { companion } from '../src/browser-companion/worker.mjs';
import { settingsStore } from '../src/settings.mjs';

const id = '00000000-0000-4000-8000-000000000052';
const regular = 'https://chatgpt.com/c/' + id;
const project = 'https://chatgpt.com/g/g-p-abc-project/c/' + id;

test('only ChatGPT conversation routes are accepted and harmless URL differences keep their identity', () => {
  assert.deepEqual(chatgptLink(project + '/?model=example#turn'), { url: project, id });
  assert.deepEqual(chatgptLink('https://chat.openai.com/c/' + id.toUpperCase()), { url: regular, id });
  for (const invalid of ['https://chatgpt.com.evil.test/c/' + id, 'http://chatgpt.com/c/' + id,
    'https://chatgpt.com:8443/c/' + id, 'https://user@chatgpt.com/c/' + id, 'https://chatgpt.com/share/' + id]) {
    assert.equal(chatgptLink(invalid), null);
  }
  for (let percent = 20; percent <= 80; percent += 5) for (const side of ['left', 'right']) {
    const layout = { ...workspaceDefaults, percent, side };
    assert.equal(validWorkspaceLayout(layout), true);
    assert.deepEqual(browserBounds({ left: -1920, top: 24, width: 1920, height: 1016 }, layout), {
      left: side === 'left' ? -1920 : -(1920 * percent / 100), top: 24, width: 1920 * percent / 100, height: 1016,
    });
  }
  for (const percent of [15, 23, 45.5, 85, '40']) assert.equal(validWorkspaceLayout({ ...workspaceDefaults, percent }), false);
});

test('layout and link independently persist through restart and link removal', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'ccc-workspace-'));
  try {
    const path = join(folder, 'settings.json');
    await settingsStore(path).update(value => {
      value.workspaceLayout = { ...workspaceDefaults, percent: 65, side: 'right', monitor: '55' };
      value.chatgptLinks.project = project;
    });
    const reopened = settingsStore(path);
    assert.equal((await reopened.read()).chatgptLinks.project, project);
    await reopened.update(value => { delete value.chatgptLinks.project; });
    const saved = await settingsStore(path).read();
    assert.equal(saved.chatgptLinks.project, undefined);
    assert.equal(saved.workspaceLayout.monitor, '55');
    assert.equal(saved.workspaceLayout.percent, 65);
  } finally { await rm(folder, { recursive: true, force: true }); }
});

test('companion rejects unauthorized origins and coalesces rapid requests before locating existing tabs', async () => {
  const tabs = [];
  let created = 0;
  const targetWindow = { state: 'minimized', focused: false };
  const area = { left: 0, top: 0, width: 1600, height: 900 };
  const display = { isPrimary: true, bounds: area, workArea: area };
  const client = {
    system: { display: { getInfo: async () => [{ id: '1', ...display }] } },
    tabs: {
      query: async () => tabs,
      create: async ({ url, windowId }) => { const tab = { id: ++created, url, windowId }; tabs.push(tab); return tab; },
      update: async (id, patch) => Object.assign(tabs.find(item => item.id === id), patch),
      get: async id => tabs.find(item => item.id === id),
    },
    windows: { get: async () => targetWindow, update: async (_, patch) => Object.assign(targetWindow, patch) },
  };
  const handle = companion(client);
  const sender = { origin: dashboardOrigin, frameId: 0, tab: { windowId: 7 } };
  const message = { action: 'open', url: project, layout: workspaceDefaults };
  for (const origin of ['https://example.com', 'http://localhost:4188', 'https://127.0.0.1:4188', 'http://127.0.0.1:4197', 'null', undefined]) {
    assert.equal((await handle(message, { ...sender, origin })).ok, false);
  }
  assert.equal((await handle(message, { ...sender, frameId: 1 })).ok, false);
  assert.equal((await handle(message, { ...sender, tab: { ...sender.tab, incognito: true } })).ok, false);
  const opened = await Promise.all([handle(message, sender), handle({ ...message, url: regular }, sender)]);
  assert.ok(opened.every(result => result.ok));
  assert.equal(created, 1);
  assert.deepEqual(await handle({ ...message, url: regular }, sender), { ok: true, reused: true, focused: true, placed: true, display });
  assert.equal(targetWindow.state, 'normal');
  assert.equal(targetWindow.width, 640);
});
