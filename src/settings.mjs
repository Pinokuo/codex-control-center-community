import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import { defaults } from './model.mjs';
import { validRecoveryConfirmations, validRecoveryLedger } from './recovery.mjs';
import { columnChoices, defaults as layoutDefaults, densityChoices, sortModes } from './public/layout.mjs';
import { chatgptLink, validWorkspaceLayout, workspaceDefaults } from './browser-companion/protocol.mjs';

const priorities = ['low', 'normal', 'high'];
const dictionary = entries => Object.assign(Object.create(null), entries);
const isDictionary = value => value && typeof value === 'object' && !Array.isArray(value);

export function validLayoutPatch(value) {
  return value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length > 0 &&
    Object.keys(value).every(key => ['sort', 'columns', 'density'].includes(key)) &&
    (!Object.hasOwn(value, 'sort') || typeof value.sort === 'string' && Object.hasOwn(sortModes, value.sort)) &&
    (!Object.hasOwn(value, 'columns') || columnChoices.includes(value.columns)) &&
    (!Object.hasOwn(value, 'density') || densityChoices.includes(value.density));
}

function validLayout(layout) {
  if (!layout || typeof layout !== 'object' || Array.isArray(layout)) return false;
  const { order, ...choices } = layout;
  return validLayoutPatch(choices) && Object.keys(choices).length === 3 &&
    Array.isArray(order) && order.every(id => typeof id === 'string' && id) && new Set(order).size === order.length;
}

export function validPreferences(value) {
  return value && typeof value.autoResume === 'boolean' && typeof value.hold === 'boolean' && priorities.includes(value.priority);
}

export function displayName(value) {
  if (typeof value !== 'string' || /[\x00-\x1f\x7f]/.test(value)) return null;
  const trimmed = value.trim();
  return trimmed.length <= 100 ? trimmed : null;
}

export function settingsStore(file) {
  let pending = Promise.resolve();
  async function read() {
    let raw;
    try {
      raw = JSON.parse(await readFile(file, 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return { version: 1, projects: dictionary(), groups: dictionary(), names: dictionary(), hidden: dictionary(), recoveryPaused: true,
        recoveryExperiment: false, recoveryTargets: dictionary(), recoveryAttempts: dictionary(), recoveryConfirmations: dictionary(),
        layout: { ...layoutDefaults, order: [] }, reviews: dictionary(),
        chatgptLinks: dictionary(), workspaceLayout: { ...workspaceDefaults } };
    }
    if (raw?.version !== 1 || !raw.projects || !raw.groups
      || [raw.projects, raw.groups].some(value => typeof value !== 'object' || Array.isArray(value))
      || Object.values(raw.projects).some(value => !validPreferences(value))
      || Object.values(raw.groups).some(value => typeof value !== 'string')
      || (Object.hasOwn(raw, 'recoveryPaused') && typeof raw.recoveryPaused !== 'boolean')
      || (Object.hasOwn(raw, 'recoveryExperiment') && typeof raw.recoveryExperiment !== 'boolean')
      || !validRecoveryLedger(Object.hasOwn(raw, 'recoveryTargets') ? raw.recoveryTargets : {},
        Object.hasOwn(raw, 'recoveryAttempts') ? raw.recoveryAttempts : {})
      || (Object.hasOwn(raw, 'recoveryConfirmations') && !validRecoveryConfirmations(raw.recoveryConfirmations))
      || (Object.hasOwn(raw, 'layout') && !validLayout(raw.layout))
      || (Object.hasOwn(raw, 'workspaceLayout') && !validWorkspaceLayout(raw.workspaceLayout))
      || (Object.hasOwn(raw, 'chatgptLinks') && (!isDictionary(raw.chatgptLinks) ||
        Object.values(raw.chatgptLinks).some(value => !chatgptLink(value))))
      || (Object.hasOwn(raw, 'reviews') && (!isDictionary(raw.reviews) ||
        Object.values(raw.reviews).some(scope => !isDictionary(scope) ||
          Object.values(scope).some(review => !isDictionary(review)))))
      || (Object.hasOwn(raw, 'hidden') && (!raw.hidden || typeof raw.hidden !== 'object' || Array.isArray(raw.hidden)
        || Object.values(raw.hidden).some(value => value !== true)))
      || (Object.hasOwn(raw, 'names') && (!raw.names || typeof raw.names !== 'object' || Array.isArray(raw.names)
        || Object.values(raw.names).some(value => !displayName(value) || displayName(value) !== value)))) {
      throw new Error('Invalid settings format');
    }
    return { version: 1, projects: dictionary(raw.projects), groups: dictionary(raw.groups), names: dictionary(raw.names), hidden: dictionary(raw.hidden),
      recoveryPaused: raw.recoveryPaused ?? true, layout: raw.layout ?? { ...layoutDefaults, order: [] },
      recoveryExperiment: raw.recoveryExperiment ?? false, recoveryTargets: dictionary(raw.recoveryTargets), recoveryAttempts: dictionary(raw.recoveryAttempts),
      recoveryConfirmations: dictionary(raw.recoveryConfirmations),
      chatgptLinks: dictionary(raw.chatgptLinks), workspaceLayout: raw.workspaceLayout ?? { ...workspaceDefaults },
      reviews: dictionary(Object.fromEntries(Object.entries(raw.reviews ?? {}).map(([scope, entries]) => [scope, dictionary(entries)]))) };
  }

  function update(change) {
    const job = pending.then(async () => {
      const settings = await read();
      if (change(settings) === false) return settings;
      await mkdir(dirname(file), { recursive: true });
      const temporary = file + '.' + randomUUID() + '.tmp';
      try {
        const handle = await open(temporary, 'wx');
        try {
          await handle.writeFile(JSON.stringify(settings, null, 2) + '\n');
          await handle.sync();
        } finally {
          await handle.close();
        }
        await rename(temporary, file);
      } finally {
        await unlink(temporary).catch(() => {});
      }
      return settings;
    });
    pending = job.catch(() => {});
    return job;
  }

  return { read, update };
}

export function projectPreferences(settings, id) {
  return settings.projects[id] ?? defaults;
}
