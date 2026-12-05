import { columnChoices, defaults as layoutDefaults, densityChoices, sortModes, sortProjects } from './layout.mjs';
import { chatgptLink, companionId, companionProtocol, dashboardOrigins, workspaceDefaults, workspacePercent } from './workspace-protocol.mjs';

const labels = {
  running: 'Running', completed: 'Latest task completed', input: 'Input required',
  quota: 'Quota reached', billing: 'Billing restriction', error: 'Task error',
  hold: 'On hold', interrupted: 'Task interrupted', unknown: 'Status unavailable',
};

const copilotMonthlyStatus = {
  checking: 'Checking Copilot monthly usage…', unconfigured: 'Copilot monthly usage requires VS Code account verification',
  'account-mismatch': 'Copilot monthly usage unavailable · GitHub account mismatch',
  'sdk-unavailable': 'Copilot monthly usage unavailable · SDK missing',
};
const availability = { current: 'Current account', other: 'Other account', unknown: 'Account unverified' };
const $ = id => document.getElementById(id);
const dialog = $('dialog');
let state;
let loading = false;
let refreshTimer;
let refreshAt = 0;
let localProblem = null;
let retryDelay = 4000;
let mutationEpoch = 0;
let mutations = 0;
let nextRead = 0;
let acceptedRead = 0;
let toastTimer;
let selectedStatus = '';
let dragProject;
let savingOrder = false;
const openingProjects = new Set();
const shownUpdates = new Map();
const pendingReviews = new Set();
const statusFilters = [
  ['', 'All statuses', []], ['running', 'Running', ['running']], ['completed', 'Latest task completed', ['completed']],
  ['input', 'Input required', ['input']], ['quota', 'Quota reached', ['quota']], ['interrupted', 'Task interrupted', ['interrupted']],
  ['error', 'Error or billing', ['error', 'billing']], ['hold', 'On hold', ['hold']],
  ['unknown', 'Unknown or unavailable', ['unknown']],
];

function node(tag, text, className) {
  const item = document.createElement(tag);
  if (text != null) item.textContent = text;
  if (className) item.className = className;
  return item;
}

function button(text, action) {
  const item = node('button', text);
  item.type = 'button';
  item.addEventListener('click', action);
  return item;
}

function option(text, value) {
  return new Option(text, value);
}

function statusDetail(evidence) {
  return evidence ? [evidence.source, formatDate(evidence.at), evidence.reason,
    evidence.contextAt && 'Quota evidence recorded ' + formatDate(evidence.contextAt)].filter(Boolean).join(' · ') : '';
}

function badge(status, historical = false, evidence, stale = false) {
  const suffix = stale ? ' · Stale' : historical ? ' · Historical' : '';
  const item = node('span', labels[status] + suffix, 'badge ' + status);
  if (evidence) item.title = statusDetail(evidence);
  return item;
}

function accountBadge(value) {
  return node('span', availability[value], 'badge account-availability');
}

function formatDate(value) {
  return value ? new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(value) : 'Unknown';
}

function elapsedSince(value) {
  const minutes = Math.max(0, Math.floor((Date.now() - value) / 60_000));
  if (!minutes) return 'less than 1m ago';
  return [Math.floor(minutes / 1440) && Math.floor(minutes / 1440) + 'd',
    Math.floor(minutes % 1440 / 60) && Math.floor(minutes % 1440 / 60) + 'h',
    minutes % 60 && minutes % 60 + 'm'].filter(Boolean).join(' ') + ' ago';
}

function isStaleRunning(project) {
  return project.status === 'running' && project.stale === true;
}

function countdowns() {
  const next = $('next-refresh');
  const refreshing = loading || state?.refreshing && !localProblem;
  const text = refreshing ? 'Refreshing Codex…' : 'Next refresh in ' + Math.max(0, Math.ceil((refreshAt - Date.now()) / 1000)) + 's';
  if (next.textContent !== text) next.textContent = text;
  next.setAttribute('aria-live', refreshing ? 'polite' : 'off');
  for (const item of document.querySelectorAll('[data-reset], [data-compact-reset]')) {
    const compact = item.dataset.compactReset !== undefined;
    const minutes = Math.ceil((Number(item.dataset.reset ?? item.dataset.compactReset) - Date.now() / 1000) / 60);
    if (minutes <= 0) {
      item.textContent = compact ? 'Reset due' : 'Reset time reached · awaiting refresh';
      continue;
    }
    const days = Math.floor(minutes / 1440);
    const hours = Math.floor((minutes % 1440) / 60);
    item.textContent = 'Resets in ' + [days && days + 'd', hours && hours + 'h', minutes % 60 + 'm'].filter(Boolean).join(' ');
  }
  for (const item of document.querySelectorAll('[data-verified-at]')) {
    const text = elapsedSince(Number(item.dataset.verifiedAt));
    if (item.textContent !== text) item.textContent = text;
  }
}

function metric(title, value, detail, className = '') {
  const item = node('div', null, 'metric ' + className);
  item.append(node('p', title, 'label'), node('strong', value), node('p', detail, 'secondary'));
  return item;
}

function quotaProgress(title, used) {
  const progress = node('progress');
  progress.max = 100;
  progress.value = used;
  progress.setAttribute('aria-label', title + ' usage');
  return progress;
}

function quota(title, quotaWindow, { resetDate, exhaustedNote = 'Included allowance exhausted' } = {}) {
  if (!quotaWindow) return metric(title, 'Unavailable', 'Reset time unavailable');
  const exhausted = !quotaWindow.unlimited && quotaWindow.used >= 100;
  const item = metric(title, quotaWindow.unlimited ? 'Unlimited' : quotaWindow.used + '% used',
    resetDate ?? 'Reset time unavailable', exhausted ? 'quota-exhausted' : '');
  const reset = item.lastElementChild;
  if (!quotaWindow.unlimited) item.insertBefore(quotaProgress(title, quotaWindow.used), reset);
  if (Number.isFinite(quotaWindow.resetsAt)) {
    reset.dataset.reset = quotaWindow.resetsAt;
    reset.title = formatDate(quotaWindow.resetsAt * 1000);
  }
  if (exhausted) item.append(node('p', exhaustedNote, 'quota-note'));
  return item;
}

function copilotReset(monthly) {
  return monthly?.resetsAt ? 'Resets ' + new Date(monthly.resetsAt).toLocaleDateString(undefined, { dateStyle: 'medium' }) : null;
}

function copilotQuota(monthly) {
  const title = 'Copilot monthly quota';
  const item = monthly?.status === 'available' ? quota(title, { used: monthly.used, unlimited: monthly.unlimited },
    { resetDate: copilotReset(monthly), exhaustedNote: 'Monthly allowance exhausted' }) :
    metric(title, 'Unavailable', copilotMonthlyStatus[monthly?.status] ?? 'Copilot monthly usage unavailable');
  item.id = 'copilot-monthly';
  const link = node('a', 'GitHub usage ↗', 'secondary');
  link.href = 'https://github.com/settings/copilot';
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  item.append(link);
  if (monthly?.status === 'available' && localProblem) item.append(node('p', 'Stale', 'quota-note'));
  return item;
}

function renderQuotaStrip(rate, rateStale, monthly) {
  const compact = (label, used, detail, { reset, unlimited } = {}) => {
    const item = node('div', null, 'quota-strip-item');
    const caption = node('p', detail);
    if (Number.isFinite(reset)) caption.dataset.compactReset = reset;
    const hasUsage = !unlimited && Number.isFinite(used);
    item.append(node('strong', label + ' ' + (unlimited ? 'Unlimited' : hasUsage ? used + '%' : '—')));
    if (hasUsage) item.append(quotaProgress(label, used));
    item.append(caption);
    return item;
  };
  const codex = (label, window) => compact(label, window?.used,
    rateStale ? 'Stale' : 'Reset unavailable', { reset: rateStale ? null : window?.resetsAt });
  const copilot = monthly?.status === 'available' ? monthly : null;
  $('quota-strip').replaceChildren(codex('Codex 5h', rate?.fiveHours), codex('Codex week', rate?.week),
    compact('Copilot', copilot?.used, localProblem && copilot ? 'Stale' : copilotReset(copilot) ?? 'Monthly',
      { unlimited: copilot?.unlimited }));
}

function render() {
  const { account, rate, sources } = state;
  const connection = localProblem ? state.refreshedAt || state.projects?.length ? 'Stale' : 'Disconnected' : 'Connected';
  $('connection').textContent = connection;
  $('connection').title = 'Browser connection to the local dashboard';
  $('connection').className = 'badge ' + ({ Connected: 'completed', Stale: 'quota', Disconnected: 'error' }[connection] ?? 'unknown');
  $('refresh').disabled = Boolean(loading || state.refreshing && !localProblem);
  $('last-refresh').textContent = state.refreshedAt ? 'Last successful refresh ' + formatDate(new Date(state.refreshedAt)) : 'No successful refresh yet';
  $('last-refresh').dataset.at = state.refreshedAt ?? '';
  const ordinary = rate?.ordinary === true ? 'Allowed' : rate?.ordinary === false ? 'Unavailable' : 'Unverified';
  const spend = rate?.billing === true ? 'Billing or spending restriction reported' :
    rate?.billing === false ? 'No spending restriction reported' : 'Spending restriction unverified';
  const ordinaryMetric = metric('Backend ordinary usage', ordinary, spend, rate?.billing === true ? 'billing' : '');
  if (rate?.additionalCredits === false) ordinaryMetric.append(node('p', 'No additional credits reported', 'secondary'));
  const expired = source => source?.at && Date.now() - Date.parse(source.at) > 75_000;
  const rateStale = Boolean(localProblem || sources?.quota?.problem || expired(sources?.quota));
  renderQuotaStrip(rate, rateStale, state.copilot?.monthly);
  const accountStale = Boolean(localProblem || sources?.account?.problem || expired(sources?.account));
  const freshness = (element, stale, at) => {
    if (stale) element.append(node('p', at ? 'Stale · last verified ' + formatDate(Date.parse(at)) : 'Awaiting verified data', 'quota-note'));
    return element;
  };
  $('metrics').replaceChildren(
    freshness(metric('Account & workspace', account?.workspace ?? 'Workspace unreported',
      account?.email ?? account?.type ?? 'Account unavailable', 'account'), accountStale, sources?.account?.at),
    freshness(quota('Five-hour quota', rate?.fiveHours), rateStale, sources?.quota?.at),
    freshness(quota('Weekly quota', rate?.week), rateStale, sources?.quota?.at),
    copilotQuota(state.copilot?.monthly),
    freshness(ordinaryMetric, rateStale, sources?.quota?.at),
  );
  const notices = [];
  if (localProblem) notices.push(localProblem + ' Showing the last dashboard response while retrying.');
  if (state.problem) notices.push('Codex activity refresh failed. ' + state.problem);
  if (sources?.quota?.problem) notices.push(sources.quota.problem);
  if (sources?.account?.problem) notices.push(sources.account.problem);
  if (!state.scoped && !state.problem && !state.refreshing && state.refreshedAt) notices.push('Current-account conversation visibility is unverified.');
  if (state.partial) notices.push('Discovery reached the limit of 500 conversations per account view.');
  if (state.turnFailures) notices.push(state.turnFailures + ' latest-turn reads failed.');
  if (state.copilot?.status === 'stale') notices.push('Some Copilot history could not be refreshed.');
  if (state.settingsError) notices.push('Local settings could not be read. Check data/settings.json before changing preferences.');
  $('notice').hidden = notices.length === 0;
  $('notice').classList.toggle('stale', Boolean(localProblem || state.problem || rateStale || accountStale));
  $('notice').textContent = notices.join(' ');
  const globalPause = $('recovery-pause');
  globalPause.disabled = state.settingsError || state.recoveryPaused === undefined;
  globalPause.setAttribute('aria-pressed', String(state.recoveryPaused !== false));
  globalPause.textContent = state.recoveryPaused === false ? 'Global pause off' : 'Global pause on';
  globalPause.title = 'Global pause preference. Automatic execution remains unavailable.';
  const experiment = $('recovery-experiment');
  experiment.disabled = state.settingsError || state.recoveryExperiment === undefined;
  experiment.setAttribute('aria-pressed', String(state.recoveryExperiment === true));
  experiment.textContent = state.recoveryExperiment ? 'Hide eligibility preview' : 'Show eligibility preview';
  experiment.title = 'Read-only preview of recovery eligibility.';
  $('recovery-mode').textContent = 'Automatic execution unavailable' +
    (state.recoveryExperiment ? ' · Read-only preview' : '');
  $('recovery-mode').title = 'Live execution requires a verified included-only pilot and confirmed conversation ownership.';
  const layout = state.layout ?? layoutDefaults;
  for (const key of ['sort', 'columns', 'density']) {
    const select = $('project-' + key);
    select.value = layout[key];
    select.disabled = Boolean(state.settingsError || !state.layout);
  }
  $('projects').dataset.columns = layout.columns;
  $('projects').dataset.density = layout.density;
  countdowns();
  renderProjects();
}

function addFact(facts, name, value) {
  const row = node('div');
  row.append(node('dt', name), node('dd', value));
  facts.append(row);
}

async function openWithExecutable(project) {
  try {
    const { activation, diagnostic } = await api('/api/open', { project: project.id });
    announce(activation === 'requested' ? 'Open request sent to VS Code.' : diagnostic ?? 'Unable to start VS Code.');
  } catch (error) {
    announce(error.message);
  }
}

function projectLink(project, text, className) {
  if (!project.editorUri?.startsWith('vscode://file/')) return node('span', text, className);
  const link = node('a', text, className);
  link.href = project.editorUri;
  link.draggable = false;
  link.addEventListener('click', event => {
    if (project.reviewUpdate) void acknowledgeUpdates([project.reviewUpdate.id]);
    if (openingProjects.has(project.id)) {
      event.preventDefault();
      return;
    }
    openingProjects.add(project.id);
    setTimeout(() => openingProjects.delete(project.id), 2000);
    if (event.isTrusted && !event.defaultPrevented && event.button === 0 &&
        !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
      void api('/api/workspace/focus', { project: project.id }).catch(() => {});
    }
  });
  return link;
}

function contactCompanion(message) {
  const runtime = globalThis.chrome?.runtime;
  if (!dashboardOrigins.includes(location.origin) || !runtime?.sendMessage) return Promise.resolve(null);
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve(null), 8000);
    try {
      runtime.sendMessage(companionId, message, result => {
        clearTimeout(timer);
        resolve(runtime.lastError ? null : result);
      });
    } catch {
      clearTimeout(timer);
      resolve(null);
    }
  });
}

const reloadCompanion = 'Browser companion out of date. Open the browser’s Extensions page, reload Control Center Workspace Companion, then refresh this dashboard.';

function chatgptFallback(url, explanation = 'The browser companion could not activate an existing tab. You can open the link separately.') {
  const content = node('div');
  const link = node('a', 'Open ChatGPT in a new tab', 'action-link');
  link.href = url;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  content.append(node('p', explanation, 'dialog-note'), link);
  showDialog('Open ChatGPT', content);
}

const openingWorkspaces = new Set();
async function openWorkspace(project, includeCode) {
  if (openingWorkspaces.has(project.id)) return;
  openingWorkspaces.add(project.id);
  try {
    const layout = includeCode && project.canOpen ? state.workspaceLayout ?? workspaceDefaults : null;
    const compatibility = await contactCompanion({ action: 'displays' });
    if (compatibility?.ok && compatibility.protocol !== companionProtocol) return chatgptFallback(project.chatgptUrl, reloadCompanion);
    if (includeCode && project.canOpen) {
      Array.from($('projects').querySelectorAll('[data-project]'))
        .find(card => card.dataset.project === project.id)?.querySelector('a.card-open')?.click();
      await new Promise(resolve => setTimeout(resolve, 600));
    }
    const opened = await contactCompanion({ action: 'open', url: project.chatgptUrl, layout });
    if (!opened?.ok) return chatgptFallback(project.chatgptUrl);
    const navigation = (includeCode && project.canOpen ? 'VS Code open requested. ' : '') +
      (opened.focused ? 'ChatGPT tab activated.' : 'ChatGPT tab selected. Browser focus could not be verified.');
    if (!layout?.arrange) return announce(navigation);
    if (!opened.placed) return announce(navigation + ' ' + (opened.placementError ?? 'The browser could not verify the selected monitor split.'));
    const result = await api('/api/workspace/arrange', { project: project.id, display: opened.display });
    announce(result.arranged ? navigation + ' Workspace windows arranged.' : navigation + ' Arrangement unavailable: ' + result.reason + '.');
  } catch (error) {
    announce(error.message);
  } finally {
    openingWorkspaces.delete(project.id);
  }
}

function editChatgptLink(project) {
  const content = node('form', null, 'workspace-form');
  const label = node('label', 'ChatGPT conversation URL');
  const input = node('input');
  input.type = 'url';
  input.required = true;
  input.value = project.chatgptUrl ?? '';
  input.id = 'workspace-url';
  label.htmlFor = input.id;
  const note = node('p', 'Use a conversation link from ChatGPT or a ChatGPT Project.', 'dialog-note');
  note.id = 'workspace-url-help';
  input.setAttribute('aria-describedby', note.id);
  input.addEventListener('input', () => input.setCustomValidity(''));
  const save = node('button', 'Save link');
  save.type = 'submit';
  async function persist(url) {
    save.disabled = true;
    remove.disabled = true;
    try {
      await updateState('/api/workspace/link', { project: project.id, url });
      render();
      dialog.close();
      announce(url ? 'ChatGPT link saved.' : 'ChatGPT link removed.');
    } catch (error) {
      announce(error.message);
      save.disabled = false;
      remove.disabled = false;
    }
  }
  const remove = button('Remove link', () => persist(null));
  content.addEventListener('submit', event => {
    event.preventDefault();
    const link = chatgptLink(input.value);
    if (!link) {
      input.setCustomValidity('Enter a ChatGPT conversation link.');
      input.reportValidity();
      return;
    }
    void persist(link.url);
  });
  content.append(label, input, note, save);
  if (project.chatgptUrl) content.append(remove);
  showDialog(project.chatgptUrl ? 'Edit ChatGPT link' : 'Add ChatGPT link', content);
  input.focus();
}

async function workspaceLayoutDialog() {
  const current = state?.workspaceLayout ?? workspaceDefaults;
  const form = node('form', null, 'workspace-form');
  const arrange = node('input');
  arrange.type = 'checkbox';
  arrange.checked = current.arrange;
  const flag = node('label');
  flag.append(arrange, document.createTextNode('Arrange ChatGPT and VS Code side by side'));
  function field(label, options, value) {
    const wrapper = node('label', label);
    const select = node('select');
    select.append(...options.map(([id, name]) => option(name, id)));
    select.value = String(value);
    wrapper.append(select);
    form.append(wrapper);
    return select;
  }
  form.append(flag);
  const sliderLabel = node('label', 'ChatGPT width');
  sliderLabel.htmlFor = 'workspace-percent';
  const percent = node('input');
  percent.id = sliderLabel.htmlFor;
  percent.type = 'range';
  percent.min = workspacePercent.min;
  percent.max = workspacePercent.max;
  percent.step = workspacePercent.step;
  percent.value = current.percent;
  const presets = node('div', null, 'workspace-presets');
  presets.setAttribute('role', 'group');
  presets.setAttribute('aria-label', 'ChatGPT / VS Code split presets');
  const presetButtons = workspacePercent.presets.map(value => button(value + ' / ' + (100 - value), () => {
    percent.value = value;
    updatePreview();
  }));
  presets.append(...presetButtons);
  const preview = node('div', null, 'workspace-preview');
  const chatPane = node('span', null, 'workspace-chat-preview');
  const codePane = node('span', null, 'workspace-code-preview');
  preview.append(chatPane, codePane);
  form.append(sliderLabel, percent, presets, preview);
  const side = field('ChatGPT position', [['left', 'Left'], ['right', 'Right']], current.side);
  function updatePreview() {
    const chat = Number(percent.value);
    const code = 100 - chat;
    percent.setAttribute('aria-valuetext', 'ChatGPT ' + chat + '%, VS Code ' + code + '%');
    chatPane.textContent = 'ChatGPT ' + chat + '%';
    codePane.textContent = 'VS Code ' + code + '%';
    preview.style.setProperty('--chat-width', chat + '%');
    preview.classList.toggle('chat-right', side.value === 'right');
    preview.hidden = !arrange.checked;
    presetButtons.forEach((preset, index) => preset.setAttribute('aria-pressed', String(chat === workspacePercent.presets[index])));
  }
  percent.addEventListener('input', updatePreview);
  side.addEventListener('change', updatePreview);
  arrange.addEventListener('change', updatePreview);
  updatePreview();
  const monitor = field('Monitor', [['primary', 'Primary display']], 'primary');
  if (current.monitor !== 'primary') {
    monitor.append(option('Saved display', current.monitor));
    monitor.value = current.monitor;
  }
  const note = node('p', 'Arrangement uses the browser companion and the VS Code workspace title marker described in the README.', 'dialog-note');
  const save = node('button', 'Save workspace layout');
  save.type = 'submit';
  form.append(note, save);
  showDialog('Workspace layout', form);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    save.disabled = true;
    try {
      await updateState('/api/workspace/layout', { arrange: arrange.checked, percent: Number(percent.value),
        side: side.value, monitor: monitor.value });
      render();
      dialog.close();
      announce('Workspace layout saved.');
    } catch (error) {
      save.disabled = false;
      announce(error.message);
    }
  });
  const response = await contactCompanion({ action: 'displays' });
  if (response?.ok && response.protocol !== companionProtocol && form.isConnected) note.textContent = reloadCompanion;
  if (response?.ok && form.isConnected) {
    const selected = monitor.value;
    for (const display of response.displays) {
      const saved = Array.from(monitor.options).find(item => item.value === display.id);
      if (saved) saved.textContent = display.name || 'Display ' + display.id;
      else if (!display.isPrimary) monitor.append(option(display.name || 'Display ' + display.id, display.id));
    }
    monitor.value = selected;
  }
}

async function acknowledgeUpdates(ids) {
  const pending = ids.filter(id => !pendingReviews.has(id));
  for (const id of pending) pendingReviews.add(id);
  try {
    for (let start = 0; start < pending.length; start += 100) {
      const { reviewed } = await api('/api/reviews', { updates: pending.slice(start, start + 100) });
      for (const project of state.projects) {
        if (reviewed.includes(project.reviewUpdate?.id)) project.reviewUpdate = null;
      }
      renderProjects();
    }
  } catch (error) {
    announce(error.message);
  } finally {
    for (const id of pending) pendingReviews.delete(id);
  }
}

function clearDropPosition() {
  for (const card of $('projects').querySelectorAll('[data-drop]')) delete card.dataset.drop;
}

function finishDrag() {
  dragProject = null;
  clearDropPosition();
  $('projects').querySelector('.dragging')?.classList.remove('dragging');
}

async function reorder(project, target, placement, focusHandle = false) {
  if (savingOrder) return;
  savingOrder = true;
  finishDrag();
  try {
    await updateState('/api/order', { project, target, placement });
    announce('Project moved.');
  } catch (error) {
    announce(error.message);
  } finally {
    savingOrder = false;
    render();
    if (focusHandle) {
      Array.from($('projects').children).find(card => card.dataset.project === project)?.querySelector('.drag-handle')?.focus();
    }
  }
}

function dragHandle(project, card) {
  const handle = node('button', '⠿', 'drag-handle');
  handle.type = 'button';
  handle.draggable = true;
  handle.title = 'Drag or use the arrow keys to move ' + project.name;
  handle.setAttribute('aria-label', handle.title);
  handle.addEventListener('dragstart', event => {
    if (savingOrder || state.layout?.sort !== 'manual') return event.preventDefault();
    dragProject = project.id;
    card.classList.add('dragging');
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', 'Project');
  });
  handle.addEventListener('dragend', () => {
    if (!dragProject) return;
    finishDrag();
    renderProjects();
  });
  handle.addEventListener('keydown', event => {
    const step = { ArrowUp: -1, ArrowLeft: -1, ArrowDown: 1, ArrowRight: 1 }[event.key];
    if (!step) return;
    event.preventDefault();
    const target = step < 0 ? card.previousElementSibling : card.nextElementSibling;
    if (target?.dataset.project) void reorder(project.id, target.dataset.project, step < 0 ? 'before' : 'after', true);
  });
  return handle;
}

async function saveRecovery(project, prefs, control) {
  control.disabled = true;
  try {
    await updateState('/api/preferences', { project: project.id, prefs });
    render();
    announce('Recovery preference saved.');
  } catch (error) {
    announce(error.message);
    control.disabled = false;
    control.value = project.prefs.priority;
  }
}

function projectCard(project) {
  const status = Object.hasOwn(labels, project.status) ? project.status : 'unknown';
  const staleRunning = isStaleRunning(project);
  const card = node('article', null, 'card status-' + (project.prefs.hold && !staleRunning ? 'hold' : status));
  card.dataset.project = project.id;
  const open = projectLink(project, null, 'card-open');
  if (project.editorUri) open.setAttribute('aria-label', 'Open ' + project.name + ' in VS Code');
  const head = node('div', null, 'card-head');
  const isCodex = project.provider !== 'copilot';
  head.append(badge(status, project.historical, project.statusEvidence, project.stale));
  if (project.stale) {
    card.classList.add('card-stale');
    const warning = node('span', '⚠', 'monitor-warning');
    warning.setAttribute('aria-hidden', 'true');
    warning.title = statusDetail(project.statusEvidence);
    head.prepend(warning);
  }
  head.append(accountBadge(project.availability));
  if (project.draft) head.append(node('span', 'Draft', 'badge unknown'));
  const update = status === 'running' ? null : project.reviewUpdate;
  if (update) {
    card.classList.add('card-unreviewed');
    if (shownUpdates.get(project.id) !== update.id && Date.now() - update.at < 12_000) card.classList.add('review-pulse');
    shownUpdates.set(project.id, update.id);
    head.append(node('span', 'New update', 'badge review-badge'));
  }
  if (project.prefs.hold) head.append(badge('hold'));
  if (project.hidden) head.append(node('span', 'Hidden', 'badge unknown'));
  const menu = node('details', null, 'card-menu');
  const trigger = node('summary', '⋯');
  trigger.setAttribute('aria-label', 'Project actions for ' + project.name);
  const items = node('div');
  const action = (label, fn) => button(label, () => { menu.open = false; return fn(); });
  const rename = action('Rename', () => renameProject(project));
  const hide = action(project.hidden ? 'Restore project' : 'Hide project', async () => {
    try {
      await updateState('/api/hidden', { project: project.id, hidden: !project.hidden });
      render();
      announce(project.hidden ? 'Project restored.' : 'Project hidden.');
    } catch (error) { announce(error.message); }
  });
  const folder = action('Open project folder', async () => {
    try { await api('/api/folder', { project: project.id }); } catch (error) { announce(error.message); }
  });
  hide.disabled = rename.disabled = state.settingsError;
  folder.disabled = !project.canOpen;
  const editorFallback = action('Open in VS Code via executable', () => openWithExecutable(project));
  editorFallback.disabled = !project.canOpen;
  items.append(rename, hide, folder, editorFallback, action('View conversation history', () => conversations(project)));
  items.append(action(project.chatgptUrl ? 'Edit ChatGPT link' : 'Add ChatGPT link', () => editChatgptLink(project)));
  if (project.chatgptUrl) items.append(action('Open ChatGPT', () => openWorkspace(project, false)),
    projectLink(project, 'Open VS Code', 'action-link'));
  if (isCodex) items.append(action('Recovery details', () => recoveryDetails(project)));
  menu.append(trigger, items);
  if (state.layout?.sort === 'manual' && !state.settingsError) head.append(dragHandle(project, card));
  head.append(menu);
  const title = node('div', null, 'card-title');
  const directory = node('p', project.cwd ?? 'Directory unavailable', 'secondary');
  directory.title = project.cwd ?? '';
  const heading = node('div', null, 'card-title-heading');
  heading.append(node('h3', project.name), node('span', isCodex ? 'Codex' : 'Copilot', 'badge provider'));
  title.append(heading, directory);
  const facts = node('dl', null, 'facts');
  addFact(facts, 'Latest activity', formatDate(project.updatedAt && project.updatedAt * 1000));
  if (project.stale && project.statusEvidence?.at) {
    const at = project.statusEvidence.at;
    addFact(facts, 'Last verified', formatDate(at));
    const age = node('span', elapsedSince(at), 'secondary');
    age.dataset.verifiedAt = at;
    facts.lastElementChild.lastElementChild.append(document.createTextNode(' · '), age);
    facts.lastElementChild.title = statusDetail(project.statusEvidence);
  }
  if (update) {
    const reviewLabel = status => ({ completed: 'Completed', quota: 'Quota interrupted', error: 'Error' })[status] ?? labels[status];
    addFact(facts, reviewLabel(update.from) + ' → ' + reviewLabel(update.to), formatDate(update.at));
  }
  const actions = node('div', null, 'card-actions');
  if (project.chatgptUrl && project.canOpen) actions.append(button('Open workspace', () => openWorkspace(project, true)));
  actions.append(button('Conversations (' + project.conversations.length + ')', () => conversations(project)));
  if (project.manualRecovery && project.manualRecovery.status !== 'observed') {
    actions.append(button('Review continuation', () => recoveryDetails(project)));
  }
  if (!isCodex) {
    card.append(open, head, title, facts, actions);
    return card;
  }
  const recoveryControls = node('div', null, 'recovery-controls');
  const auto = button(project.prefs.autoResume ? 'Auto-resume preferred' : 'Auto-resume off',
    () => saveRecovery(project, { autoResume: !project.prefs.autoResume }, auto));
  auto.title = 'Saved preference only. Automatic execution is disabled.' +
    (state.recoveryPaused !== false ? ' Global pause is on.' : '');
  const hold = button(project.prefs.hold ? 'Remove hold' : 'Hold',
    () => saveRecovery(project, { hold: !project.prefs.hold }, hold));
  const priority = node('select');
  priority.setAttribute('aria-label', 'Recovery priority for ' + project.name);
  for (const value of ['low', 'normal', 'high']) priority.append(option(upper(value) + ' priority', value));
  priority.value = project.prefs.priority;
  priority.addEventListener('change', () => saveRecovery(project, { priority: priority.value }, priority));
  for (const control of [auto, hold, priority]) control.disabled = state.settingsError;
  auto.setAttribute('aria-pressed', String(project.prefs.autoResume));
  hold.setAttribute('aria-pressed', String(project.prefs.hold));
  recoveryControls.append(auto, hold, priority);
  if (update && !project.editorUri) actions.append(button('Mark reviewed', () => acknowledgeUpdates([update.id])));
  const preview = state.recoveryExperiment ? project.experiment : null;
  const manual = project.manualRecovery && manualRecoveryLabels[project.manualRecovery.status];
  const recoveryFact = node('p', staleRunning ? 'Verify activity in VS Code.' : localProblem ? 'Waiting for the local dashboard.' :
    manual ?? preview?.label ?? project.recovery.summary,
    'secondary recovery-fact');
  if (preview) recoveryFact.title = preview.reason;
  card.append(open, head, title, facts, recoveryControls, recoveryFact, actions);
  return card;
}

function upper(value) {
  return value[0].toUpperCase() + value.slice(1);
}

function renderProjects() {
  if (dragProject || savingOrder) return;
  const focusedHandle = document.activeElement?.matches('.drag-handle')
    ? document.activeElement.closest('[data-project]').dataset.project : null;
  const query = $('search').value.trim().toLowerCase();
  const [, , statuses] = statusFilters.find(([key]) => key === selectedStatus);
  const account = $('account-filter').value;
  const provider = $('provider-filter').value;
  const unreviewedOnly = $('unreviewed-only').checked;
  const projects = (state?.projects ?? []).map(project => {
    if (!localProblem || project.status !== 'running' || project.stale ||
        Date.now() - project.statusEvidence?.at <= 120_000) return project;
    return { ...project, stale: true, statusEvidence: { ...project.statusEvidence,
      reason: 'The browser is disconnected. No newer execution evidence is available.' } };
  });
  const showHidden = $('show-hidden').checked;
  const staleOnly = $('stale-only').checked;
  const hidden = projects.filter(project => project.hidden).length;
  const candidates = showHidden ? projects : projects.filter(project => !project.hidden);
  const visible = candidates.filter(project => {
    const haystack = [project.name, project.cwd, ...project.conversations.map(thread => thread.name)].join(' ').toLowerCase();
    const matches = !selectedStatus || (selectedStatus === 'hold' ? project.prefs.hold : statuses.includes(project.status));
    return matches && (!unreviewedOnly || project.reviewUpdate) && (!staleOnly || project.stale) &&
      (!account || project.availability === account) && (!provider || (project.provider ?? 'codex') === provider) && haystack.includes(query);
  });
  const unreviewed = visible.filter(project => project.reviewUpdate).length;
  const stale = visible.filter(project => project.stale).length;
  $('count').textContent = [visible.length + ' shown', hidden + (showHidden ? ' marked hidden' : ' hidden'),
    (candidates.length - visible.length) + ' filtered', unreviewed + ' unreviewed', stale + ' stale'].join(' · ');
  $('review-all').disabled = Boolean(state?.settingsError) || !projects.some(project => project.reviewUpdate);
  const empty = provider === 'copilot' && !projects.some(project => project.provider === 'copilot')
    ? 'No local Copilot conversations with verified provider metadata were discovered.'
    : projects.length ? 'No projects match these filters.'
      : state?.connection === 'Disconnected' ? 'The Codex app-server is unavailable. No Copilot projects were discovered.'
        : 'No local coding projects were discovered.';
  const cards = visible.length ? sortProjects(visible, state.layout ?? layoutDefaults).map(projectCard) : [node('p', empty, 'empty')];
  $('projects').replaceChildren(...cards);
  if (focusedHandle) cards.find(card => card.dataset.project === focusedHandle)?.querySelector('.drag-handle')?.focus({ preventScroll: true });
}

function renameProject(project) {
  const content = node('div');
  const label = node('label', 'Display name');
  const input = node('input');
  input.type = 'text';
  input.maxLength = 100;
  input.placeholder = project.folderName;
  input.value = project.name === project.folderName ? '' : project.name;
  label.append(input);
  const save = button('Save name', async () => {
    save.disabled = true;
    try {
      await updateState('/api/name', { project: project.id, name: input.value });
      render();
      dialog.close();
      announce('Project display name saved.');
    } catch (error) {
      announce(error.message);
      save.disabled = false;
    }
  });
  save.disabled = state.settingsError;
  input.addEventListener('keydown', event => {
    if (event.key === 'Enter') save.click();
  });
  content.append(label, node('p', 'Leave blank to use the folder name.', 'dialog-note'), save);
  showDialog('Rename ' + project.name, content);
  input.focus();
}

function showDialog(title, content) {
  $('dialog-title').textContent = title;
  $('dialog-content').replaceChildren(content);
  if (!dialog.open) dialog.showModal();
}

const manualRecoveryLabels = {
  ready: 'Continuation ready for confirmation.',
  confirmed: 'Confirmation recorded. Waiting for a new turn.',
  observed: 'New turn observed in the original conversation.',
};

function recoveryDetails(project) {
  const content = node('div');
  const manual = project.manualRecovery;
  if (manual) {
    const title = project.conversations.find(thread => thread.id === manual.thread)?.name;
    const details = node('div', null, 'dialog-note');
    details.append(node('strong', manualRecoveryLabels[manual.status]), node('p', title ?? 'Original Codex conversation'),
      node('p', 'Conversation ID · ' + manual.thread), node('p', 'Turn ID · ' + manual.turn));
    if (manual.status === 'ready') {
      details.append(node('p', 'In the owning Codex chat, verify this is the same conversation, included usage is available, and no work, approvals, or follow-ups are pending. Keep the existing model, effort and execution settings. Confirmation records your review. You send the continuation in Codex.'),
        button('Confirm for manual continuation', async () => {
          const confirm = details.querySelector('button');
          confirm.disabled = true;
          try {
            await updateState('/api/recovery/confirm', { project: project.id, key: manual.key });
            render();
            const updated = state.projects.find(item => item.id === project.id);
            if (updated && content.isConnected && dialog.open) recoveryDetails(updated);
          } catch (error) {
            announce(error.message);
            confirm.disabled = false;
          }
        }));
    }
    if (manual.prompt) details.append(node('p', 'Send the following once in the original chat while the checks above still hold.'),
      node('p', manual.prompt));
    content.append(details);
  }
  const notes = node('div', null, 'dialog-note');
  const list = node('ul');
  for (const blocker of project.recovery.blockers) list.append(node('li', blocker));
  notes.append(node('strong', 'Automatic execution unavailable'), list,
    node('p', project.availability === 'other' ? 'Recovery is unavailable for conversations outside the current account.' :
      'For manual recovery, open the original conversation in your Codex client. Confirm the project is off hold and the latest turn stopped for an included-usage limit. Check the account, workspace and directory, confirm there is no active or queued turn, and verify ordinary usage is allowed without a spending restriction. Resume there using your usual approval settings.'));
  content.append(node('p', project.recovery.summary), notes);
  if (state.recoveryExperiment && project.experiment) {
    content.prepend(node('p', 'Read-only preview · ' + project.experiment.label + ' · ' + project.experiment.reason));
  }
  if (!manual && project.recovery.readyForReview) {
    content.append(projectLink(project, 'Open project for manual review', 'action-link'), button('Find the conversation', () => conversations(project)));
  }
  showDialog(project.name + ' · Recovery', content);
}

function conversations(project) {
  const content = node('div');
  const link = node('a', 'Open Session Viewer ↗');
  link.href = 'http://127.0.0.1:4173';
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  const info = node('p', null, 'dialog-note');
  info.append(link, document.createTextNode(' for history search. Start the viewer with its own Launch.cmd if needed.'));
  if (project.provider !== 'copilot') content.append(info);
  else content.append(node('p', 'Local VS Code history. Copilot account, live execution, approvals and quotas are unverified.', 'dialog-note'));
  for (const thread of project.conversations) {
    const row = node('div', null, 'conversation');
    const title = node('strong', thread.name);
    if (thread.id === project.latestId) title.append(document.createTextNode(' · Latest'));
    const head = node('div', null, 'card-head');
    head.append(badge(thread.status, thread.historical, thread.statusEvidence, thread.stale), accountBadge(thread.availability));
    if (thread.draft) head.append(node('span', 'Draft', 'badge unknown'));
    row.append(title, head, node('p', 'Latest activity · ' + formatDate(thread.updatedAt && thread.updatedAt * 1000), 'secondary'));
    const advanced = node('details');
    advanced.append(node('summary', 'Conversation details and grouping'),
      node('p', 'Conversation ID · ' + thread.id), node('p', thread.cwd ?? 'Directory unavailable'));
    if (thread.statusEvidence) advanced.append(node('p', statusDetail(thread.statusEvidence)));
    if (project.provider === 'copilot') {
      const { sessionCopilotCredits, sessionCopilotCreditsStatus, copilotCredits, promptTokens, completionTokens } = thread.usage ?? {};
      const format = new Intl.NumberFormat(undefined, { maximumFractionDigits: 4 });
      const usage = node('dl', null, 'facts');
      addFact(usage, 'Recorded session AI credits', sessionCopilotCredits == null || sessionCopilotCreditsStatus === 'unavailable'
        ? 'Unavailable' : format.format(sessionCopilotCredits) + (sessionCopilotCreditsStatus === 'complete' ? '' : ' (completeness unverified)'));
      addFact(usage, 'Last request AI credits', copilotCredits == null ? 'Unavailable' : format.format(copilotCredits));
      addFact(usage, 'Last request input / output tokens', [promptTokens, completionTokens]
        .map(value => value == null ? 'Unavailable' : format.format(value)).join(' / '));
      advanced.append(usage, node('p', 'From saved VS Code history. Monthly usage, plan, allowance and reset time are available in the native Copilot usage dashboard.',
        'secondary'));
    }
    const controls = node('div', null, 'group-controls');
    const target = node('select');
    target.setAttribute('aria-label', 'Project group for ' + thread.name);
    const alreadyDefault = project.id === thread.defaultProject;
    target.append(option('Original directory', ''), option('Keep in ' + project.name, project.id));
    for (const candidate of state.projects) {
      if (candidate.provider === project.provider && candidate.canOpen && candidate.id !== project.id && candidate.id !== thread.defaultProject) {
        target.append(option(candidate.name + ' · ' + candidate.cwd, candidate.id));
      }
    }
    target.value = alreadyDefault ? '' : project.id;
    const move = button('Save group', async () => {
      if (target.value === project.id || (alreadyDefault && !target.value)) return;
      move.disabled = true;
      try {
        await updateState('/api/group', { thread: thread.id, target: target.value || null });
        render();
        dialog.close();
        announce('Conversation grouping saved.');
      } catch (error) {
        announce(error.message);
        move.disabled = false;
      }
    });
    move.disabled = true;
    target.addEventListener('change', () => {
      move.disabled = state.settingsError || target.value === project.id || (alreadyDefault && !target.value);
    });
    controls.append(target, move);
    advanced.append(controls);
    row.append(advanced);
    content.append(row);
  }
  showDialog(project.name + ' · Conversations', content);
}

function announce(text) {
  $('toast').textContent = text;
  $('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $('toast').hidden = true; }, 6000);
}

async function api(url, body, signal) {
  const response = await fetch(url, { signal, ...(body ? {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  } : {}) });
  let result;
  try { result = await response.json(); } catch { throw new Error('The local dashboard returned an invalid response.'); }
  if (!response.ok) throw new Error(result.error ?? 'The dashboard request failed (HTTP ' + response.status + ').');
  return result;
}

function applyDashboard(view) {
  if (state?.instance === view.instance && state.revision >= view.revision) return false;
  const comparable = ({ revision, sources, ...settings }) => ({
    ...settings, accountSource: sources?.account, quotaSource: sources?.quota, activitySource: sources?.activity,
  });
  const changed = !state || JSON.stringify(comparable(view)) !== JSON.stringify(comparable(state));
  state = view;
  return changed;
}

async function updateState(url, body) {
  const epoch = ++mutationEpoch;
  mutations++;
  try {
    const view = await api(url, body);
    if (epoch === mutationEpoch) applyDashboard(view);
  } finally { mutations--; }
}

async function readDashboard(url, body) {
  const before = state;
  const epoch = mutationEpoch;
  const sequence = ++nextRead;
  const superseded = () => sequence < acceptedRead || epoch !== mutationEpoch || mutations ||
    before && before.instance !== state?.instance;
  let view;
  try { view = await api(url, body, AbortSignal.timeout(10_000)); }
  catch (error) {
    if (superseded()) return false;
    throw error;
  }
  if (superseded()) return false;
  if (!view?.instance || !Array.isArray(view.projects)) throw new Error('The local dashboard returned an incomplete snapshot.');
  acceptedRead = sequence;
  const changed = applyDashboard(view) || Boolean(localProblem);
  localProblem = null;
  retryDelay = 4000;
  return changed;
}

function dashboardFailure(error) {
  localProblem = error.name === 'TimeoutError' ? 'The local dashboard response timed out.' :
    error instanceof TypeError ? 'The browser could not reach the local dashboard.' : error.message;
  state ??= { projects: [] };
}

function scheduleRefresh(wait) {
  clearTimeout(refreshTimer);
  refreshAt = Date.now() + wait;
  refreshTimer = setTimeout(refresh, wait);
}

async function refresh(force = false) {
  if (loading) return;
  clearTimeout(refreshTimer);
  loading = true;
  $('refresh').disabled = true;
  countdowns();
  try {
    await (force ? readDashboard('/api/refresh', {}) : readDashboard('/api/dashboard'));
  } catch (error) {
    dashboardFailure(error);
  } finally {
    loading = false;
    scheduleRefresh(localProblem ? retryDelay : 60_000);
    if (localProblem) retryDelay = Math.min(60_000, retryDelay * 2);
    if (state) render();
  }
}

for (const [key, label] of statusFilters) {
  const filter = button(label, () => {
    selectedStatus = key;
    for (const item of $('legend').children) item.setAttribute('aria-pressed', String(item === filter));
    renderProjects();
  });
  filter.className = key ? 'status-' + key : '';
  filter.setAttribute('aria-pressed', String(!key));
  $('legend').append(filter);
}
$('account-filter').append(option('All accounts', ''), ...Object.entries(availability).map(([key, label]) => option(label, key)));
$('refresh').addEventListener('click', () => refresh(true));
$('recovery-pause').addEventListener('click', async () => {
  const control = $('recovery-pause');
  control.disabled = true;
  try {
    await updateState('/api/recovery/pause', { paused: state.recoveryPaused === false });
    render();
    announce('Global recovery pause preference saved.');
  } catch (error) {
    announce(error.message);
    control.disabled = false;
  }
});
$('recovery-experiment').addEventListener('click', async () => {
  const control = $('recovery-experiment');
  control.disabled = true;
  try {
    await updateState('/api/recovery/experiment', { enabled: !state.recoveryExperiment });
    render();
    announce(state.recoveryExperiment ? 'Recovery preview enabled. Live submission is unavailable.' : 'Recovery preview disabled.');
  } catch (error) {
    announce(error.message);
  } finally {
    control.disabled = false;
  }
});
$('search').addEventListener('input', renderProjects);
$('account-filter').addEventListener('change', renderProjects);
$('provider-filter').addEventListener('change', renderProjects);
$('workspace-layout').addEventListener('click', workspaceLayoutDialog);
$('show-hidden').addEventListener('change', renderProjects);
$('stale-only').addEventListener('change', renderProjects);
$('unreviewed-only').addEventListener('change', renderProjects);
$('review-all').addEventListener('click', () => acknowledgeUpdates(state.projects.flatMap(project => project.reviewUpdate?.id ?? [])));
for (const [key, choices] of Object.entries({
  sort: Object.entries(sortModes),
  columns: columnChoices.map(value => [value, value === 'auto' ? 'Auto' : value]),
  density: densityChoices.map(value => [value, upper(value)]),
})) {
  const select = $('project-' + key);
  select.append(...choices.map(([value, label]) => option(label, value)));
  select.addEventListener('change', async () => {
    if (dragProject) {
      select.value = state.layout[key];
      return;
    }
    select.disabled = true;
    try {
      await updateState('/api/layout', { [key]: select.value });
    } catch (error) { announce(error.message); }
    render();
  });
}
function dropPosition(event) {
  const card = event.target.closest('[data-project]');
  if (!dragProject || !card || card.dataset.project === dragProject) return null;
  const rect = card.getBoundingClientRect();
  const horizontal = getComputedStyle($('projects')).gridTemplateColumns.trim().split(/\s+/).length > 1;
  const before = horizontal ? event.clientX < rect.left + rect.width / 2 : event.clientY < rect.top + rect.height / 2;
  return { card, placement: before ? 'before' : 'after', axis: horizontal ? 'x' : 'y' };
}
$('projects').addEventListener('dragover', event => {
  const position = dropPosition(event);
  clearDropPosition();
  if (!position) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = 'move';
  position.card.dataset.drop = position.placement;
  position.card.dataset.dropAxis = position.axis;
});
$('projects').addEventListener('dragleave', event => {
  if (!$('projects').contains(event.relatedTarget)) clearDropPosition();
});
$('projects').addEventListener('drop', event => {
  const position = dropPosition(event);
  if (!position) return;
  event.preventDefault();
  void reorder(dragProject, position.card.dataset.project, position.placement);
});
$('dialog-close').addEventListener('click', () => dialog.close());
refresh();
new IntersectionObserver(([entry]) => {
  const visible = entry.boundingClientRect.bottom <= 0;
  $('quota-sticky').hidden = !visible;
  document.documentElement.classList.toggle('quota-strip-visible', visible);
}).observe($('metrics').closest('section'));
setInterval(countdowns, 1000);
async function pollActivity() {
  try {
    if (loading || mutations || localProblem || !state || dialog.open || document.querySelector('.card-menu[open]')) return;
    if (await readDashboard('/api/activity')) render();
  } catch (error) {
    dashboardFailure(error);
    scheduleRefresh(retryDelay);
    render();
  } finally {
    setTimeout(pollActivity, state?.refreshing && !localProblem ? 1000 : 8000);
  }
}
setTimeout(pollActivity, 1000);
