import { browserBounds, chatgptLink, companionProtocol, dashboardOrigins, validWorkspaceLayout } from './protocol.mjs';

export function companion(browser) {
  let pending = Promise.resolve();
  const active = new Map();
  async function displays() {
    return (await browser.system.display.getInfo()).filter(display => display.activeState !== 'inactive');
  }

  async function open(link, layout, source) {
    const tabs = await browser.tabs.query({ url: ['https://chatgpt.com/*', 'https://chat.openai.com/*'] });
    const existing = tabs.find(tab => !tab.incognito && chatgptLink(tab.pendingUrl ?? tab.url)?.id === link.id);
    const tab = existing ?? await browser.tabs.create({ url: link.url, windowId: source.windowId });
    await browser.tabs.update(tab.id, { active: true });
    const window = await browser.windows.get(tab.windowId);
    if (window.state === 'minimized') await browser.windows.update(tab.windowId, { state: 'normal' });
    let placed = false;
    let display = null;
    let placementError;
    if (layout?.arrange) {
      try {
        const monitors = await displays();
        const target = layout.monitor === 'primary' ? monitors.find(item => item.isPrimary) :
          monitors.find(item => item.id === layout.monitor);
        if (target) {
          await browser.windows.update(tab.windowId, { state: 'normal' });
          const bounds = browserBounds(target.workArea, layout);
          const actual = await browser.windows.update(tab.windowId, bounds);
          placed = Object.keys(bounds).every(key => Math.abs(actual[key] - bounds[key]) <= 12);
          if (placed) display = { isPrimary: target.isPrimary, bounds: target.bounds, workArea: target.workArea };
          else placementError = 'Edge or Chrome did not apply the requested bounds. Try a wider browser split.';
        } else placementError = 'The saved display is unavailable. Select a connected monitor in Workspace layout.';
      } catch {
        placementError = 'The browser could not restore or position the ChatGPT window. Check its window state and try again.';
      }
    }
    await browser.windows.update(tab.windowId, { focused: true });
    const [activeTab, focusedWindow] = await Promise.all([browser.tabs.get(tab.id), browser.windows.get(tab.windowId)]);
    return { ok: true, reused: Boolean(existing), focused: activeTab.active && focusedWindow.focused, placed, display,
      ...(placementError ? { placementError } : {}) };
  }

  return async (message, sender) => {
    if (!dashboardOrigins.includes(sender.origin) || sender.frameId != null && sender.frameId !== 0 ||
        sender.tab?.incognito || !Number.isInteger(sender.tab?.windowId)) return { ok: false };
    if (message?.action === 'displays') {
      return { ok: true, protocol: companionProtocol, displays: (await displays()).map(({ id, name, isPrimary }) => ({ id, name, isPrimary })) };
    }
    const link = chatgptLink(message?.url);
    if (message?.action !== 'open' || !link || message.layout != null && !validWorkspaceLayout(message.layout)) return { ok: false };
    const key = link.id;
    if (active.has(key)) return active.get(key);
    const job = pending.then(() => open(link, message.layout, sender.tab))
      .catch(() => ({ ok: false, error: 'The browser could not activate the ChatGPT conversation.' }))
      .finally(() => active.delete(key));
    active.set(key, job);
    pending = job;
    return job;
  };
}

if (globalThis.chrome?.runtime?.onMessageExternal) {
  const handle = companion(chrome);
  chrome.runtime.onMessageExternal.addListener((message, sender, reply) => {
    handle(message, sender).then(reply, () => reply({ ok: false }));
    return true;
  });
}
