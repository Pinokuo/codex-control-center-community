import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { availabilityFor, canUseLocalDuringOutage, classify, crossProcessBlocker, defaults, groupThreads, localDirectory, recovery, reviewRecovery, selectProjectTask, spendingRestriction, statusEvidence } from '../src/model.mjs';
import { displayName, settingsStore } from '../src/settings.mjs';
import { sortProjects } from '../src/public/layout.mjs';

const quotaTurn = { status: 'failed', error: { codexErrorInfo: 'usageLimitExceeded' } };
const completed = { status: 'completed', error: null };

test('recorded outcomes and active signals remain distinct', () => {
  const notLoaded = { threadStatus: { type: 'notLoaded' }, locallyLoaded: false, availability: 'current' };
  assert.equal(classify({ ...notLoaded, turn: completed }), 'completed');
  assert.equal(classify({ ...notLoaded, turn: quotaTurn }), 'quota');
  assert.equal(classify({ ...notLoaded, turn: { status: 'inProgress' } }), 'unknown');
  assert.equal(classify({ ...notLoaded, turn: { status: 'interrupted' } }), 'unknown');
  assert.equal(classify({ ...notLoaded, turn: { status: 'interrupted', completedAt: 5 } }), 'interrupted');
  assert.equal(classify({ ...notLoaded, turn: { status: 'failed', error: { codexErrorInfo: 'projectSpendLimitExceeded' } } }), 'billing');
  assert.equal(classify({ ...notLoaded, turn: { status: 'failed' } }), 'error');
  assert.equal(classify({ ...notLoaded, turn: quotaTurn, availability: 'other' }), 'quota');
  assert.equal(classify({ ...notLoaded, availability: 'other' }), 'unknown');
  const active = { ...notLoaded, threadStatus: { type: 'active', activeFlags: [] } };
  assert.equal(classify(active), 'unknown');
  assert.equal(classify({ ...active, locallyLoaded: true }), 'running');
  assert.equal(classify({ ...active, locallyLoaded: true, availability: 'other', turn: completed }), 'completed');
  assert.equal(classify({ ...active, locallyLoaded: true, availability: 'unknown' }), 'unknown');
  for (const flag of ['waitingOnApproval', 'waitingOnUserInput']) {
    assert.equal(classify({ ...active, locallyLoaded: true, threadStatus: { type: 'active', activeFlags: [flag] } }), 'input');
  }
});

test('project status prefers current-account work, including an active older conversation', () => {
  const other = { id: 'other', availability: 'other', turn: completed, updatedAt: 30 };
  const finished = { id: 'finished', availability: 'current', turn: completed, updatedAt: 20 };
  const running = { id: 'running', availability: 'current', sessionActive: true, updatedAt: 10 };
  assert.equal(selectProjectTask([other, finished, running]).latest, running);
  assert.equal(selectProjectTask([other, finished]).latest, finished);
  assert.equal(selectProjectTask([other]).latest, other);
  const otherRunning = { id: 'foreign-active', availability: 'other', sessionActive: true, updatedAt: 5 };
  assert.equal(selectProjectTask([other, otherRunning]).latest, otherRunning);
  assert.equal(selectProjectTask([otherRunning, finished]).latest, finished);
  const unknown = { id: 'unknown', availability: 'current', updatedAt: 20 };
  assert.equal(selectProjectTask([other, unknown]).latest, unknown);
});

test('temporary outage keeps only a recent verified scope and reports the evidence source', () => {
  const now = Date.now();
  const snapshot = { scoped: true, scopeIdentity: 'workspace-a', refreshedAt: new Date(now - 60_000).toISOString() };
  assert.equal(canUseLocalDuringOutage(snapshot, 'workspace-a', now), true);
  assert.equal(canUseLocalDuringOutage(snapshot, 'workspace-b', now), false);
  assert.equal(canUseLocalDuringOutage(snapshot, null, now), false);
  assert.equal(canUseLocalDuringOutage(snapshot, 'workspace-a', now + 121_000), false);
  const local = { availability: 'current', sessionActive: true, turn: { at: now } };
  assert.equal(statusEvidence(local, 'running', snapshot.refreshedAt).source, 'Local lifecycle');
  assert.equal(statusEvidence(local, 'running', snapshot.refreshedAt).at, now);
  assert.equal(statusEvidence({ ...local, availability: 'other' }, 'running', snapshot.refreshedAt).source, 'Local lifecycle');
  assert.equal(statusEvidence({ availability: 'other', updatedAt: now / 1000 }, 'unknown', snapshot.refreshedAt).source, 'Last conversation metadata');
});

test('account visibility treats missing and partial scoped results as unverified', () => {
  const current = new Set(['visible']);
  assert.equal(availabilityFor('visible', current, true, false), 'current');
  assert.equal(availabilityFor('missing', current, true, false), 'unknown');
  assert.equal(availabilityFor('missing', current, true, true), 'other');
  assert.equal(availabilityFor('visible', current, false, true), 'unknown');
});

test('recovery requires safety evidence for the latest turn and rejects duplicates', () => {
  const ready = { prefs: { ...defaults, autoResume: true }, turn: quotaTurn, identityVerified: true,
    availability: 'current', paused: false, pendingInput: false,
    ordinaryUsageAllowed: true, spendingRestricted: false, targetVerified: true, duplicate: false };
  assert.deepEqual(recovery(ready), { eligible: true, blockers: [] });
  for (const replacement of [
    { turn: completed, history: [quotaTurn, completed] }, { turn: { status: 'interrupted' } },
    { turn: { status: 'failed', error: { codexErrorInfo: 'rateLimitExceeded' } } },
    { ordinaryUsageAllowed: null }, { spendingRestricted: null }, { spendingRestricted: true },
    { targetVerified: false }, { identityVerified: false }, { duplicate: true },
    { availability: 'other' }, { availability: 'unknown' }, { pendingInput: true }, { pendingInput: null }, { paused: true },
    { hidden: true }, { prefs: defaults }, { prefs: { ...ready.prefs, hold: true } },
  ]) assert.equal(recovery({ ...ready, ...replacement }).eligible, false);
  assert.deepEqual(recovery({ ...ready, duplicate: null }).blockers, [crossProcessBlocker]);
  assert.equal(spendingRestriction(), null);
  assert.equal(spendingRestriction({ spendControlReached: false }), false);
  assert.equal(spendingRestriction({ spendControlReached: false, rateLimitReachedType: 'workspace_member_credits_depleted' }), true);
});

test('simulated exhaustion and reset only raise a manual review when the live safety evidence is incomplete', () => {
  const snapshot = { prefs: { ...defaults, autoResume: true }, turn: quotaTurn,
    availability: 'current', paused: false, pendingInput: null, ordinaryUsageAllowed: false,
    spendingRestricted: false, targetVerified: true, identityVerified: false, duplicate: null };
  const exhausted = reviewRecovery(snapshot);
  assert.equal(exhausted.readyForReview, false);
  assert.equal(exhausted.summary, 'Waiting for quota reset.');
  const reset = { ...snapshot, ordinaryUsageAllowed: true };
  assert.equal(reviewRecovery(reset).readyForReview, true);
  assert.equal(reviewRecovery(reset).eligible, false);
  for (const override of [{ duplicate: true }, { pendingInput: true }, { availability: 'other' },
    { hidden: true }, { prefs: { ...snapshot.prefs, hold: true } }, { turn: completed }, { spendingRestricted: true }]) {
    const result = reviewRecovery({ ...reset, ...override });
    assert.equal(result.readyForReview, false);
    assert.equal(result.eligible, false);
  }
  assert.equal(reviewRecovery({ ...reset, spendingRestricted: true }).summary, 'Current quota or spending evidence blocks recovery.');
  assert.equal(reviewRecovery({ ...reset, spendingRestricted: true, turn: { status: 'completed' } }).summary, 'No recovery needed.');
});

test('multiple quota resets and repeated reviews after restart never turn unknown ownership into permission', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'codex-recovery-test-'));
  try {
    const file = join(directory, 'settings.json');
    const order = ['second', 'first'];
    await settingsStore(file).update(settings => {
      settings.recoveryPaused = false;
      settings.layout = { ...settings.layout, order, sort: 'priority' };
      settings.projects.first = { ...defaults, autoResume: true, priority: 'high' };
      settings.projects.second = { ...defaults, autoResume: true, priority: 'low' };
    });
    const validate = (project, ordinaryUsageAllowed, blockers = {}) => reviewRecovery({
      prefs: project.prefs, paused: false, turn: quotaTurn, availability: 'current', targetVerified: true,
      ordinaryUsageAllowed, spendingRestricted: false, duplicate: null, pendingInput: null,
      identityVerified: false, ...blockers,
    });
    const reloaded = await settingsStore(file).read();
    const projects = order.map(id => ({ id, prefs: reloaded.projects[id] }));
    assert.equal(reloaded.recoveryPaused, false);
    assert.deepEqual(sortProjects(projects, reloaded.layout).map(project => project.id), ['first', 'second']);
    for (const project of projects) {
      assert.equal(validate(project, false).readyForReview, false);
      for (let trigger = 0; trigger < 3; trigger++) {
        const candidate = validate(project, true);
        assert.equal(candidate.readyForReview, true);
        assert.equal(candidate.eligible, false);
        assert.ok(candidate.blockers.includes(crossProcessBlocker));
      }
      for (const evidence of [
        { turn: completed }, { duplicate: true }, { pendingInput: true }, { availability: 'other' },
        { spendingRestricted: true }, { spendingRestricted: null },
      ]) {
        const candidate = validate(project, true, evidence);
        assert.equal(candidate.readyForReview, false);
        assert.equal(candidate.eligible, false);
      }
      assert.equal(validate(project, null).readyForReview, false);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('groups same Windows directory and moves only explicitly remapped conversations', () => {
  const first = localDirectory('C:/Fixture/Example/');
  const second = localDirectory('c:/fixture/example');
  assert.equal(localDirectory('C:/'), null);
  assert.equal(localDirectory('\\\\server\\share'), null);
  assert.equal(localDirectory('C:/Fixture/example:stream'), null);
  const threads = [{ id: 'first', cwd: first }, { id: 'second', cwd: second }, { id: 'third', cwd: 'C:\\Fixture\\Other' }];
  const settings = { groups: Object.create(null) };
  assert.equal(groupThreads(threads, settings)[0].conversations.length, 2);
  settings.groups.second = 'c:\\fixture\\other';
  assert.deepEqual(groupThreads(threads, settings).map(project => project.conversations.map(turn => turn.id)), [['first'], ['second', 'third']]);
});

test('settings survive reload, serialize concurrent writes and preserve invalid files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-control-test-'));
  try {
    const parent = join(dir, 'settings');
    const file = join(parent, 'settings.json');
    const store = settingsStore(file);
    assert.equal(Object.keys((await store.read()).projects).length, 0);
    const prefs = { autoResume: true, hold: true, priority: 'high' };
    await Promise.all([
      store.update(item => { item.projects.example = prefs; }),
      store.update(item => { item.groups.thread = 'example'; item.hidden.example = true; item.recoveryPaused = false; }),
    ]);
    const restored = await settingsStore(file).read();
    assert.deepEqual(restored.projects.example, prefs);
    assert.equal(restored.groups.thread, 'example');
    assert.equal(restored.recoveryPaused, false);
    assert.equal(restored.hidden.example, true);
    await store.update(item => { delete item.hidden.example; });
    assert.equal((await settingsStore(file).read()).projects.example.priority, prefs.priority);
    assert.equal((await settingsStore(file).read()).groups.thread, 'example');
    assert.deepEqual(await readdir(parent), ['settings.json']);
    await writeFile(file, 'invalid JSON');
    await assert.rejects(store.update(() => {}));
    assert.equal(await readFile(file, 'utf8'), 'invalid JSON');
    await mkdir(join(parent, 'another-directory'));
    await assert.rejects(settingsStore(join(parent, 'another-directory')).read());
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('V0.1 settings accept display names independently of directory, grouping and preferences', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-control-name-'));
  try {
    const file = join(dir, 'settings.json');
    const cwd = 'C:\\Fixture\\Original';
    const id = cwd.toLowerCase();
    const prefs = { autoResume: true, hold: true, priority: 'high' };
    await writeFile(file, JSON.stringify({ version: 1, projects: { [id]: prefs }, groups: { thread: id } }));
    const store = settingsStore(file);
    assert.equal(Object.keys((await store.read()).names).length, 0);
    assert.equal((await store.read()).recoveryPaused, true);
    assert.equal(displayName('  Friendly <name>  '), 'Friendly <name>');
    assert.equal(displayName('  '), '');
    for (const invalid of [null, {}, 'bad\nname', 'x'.repeat(101)]) assert.equal(displayName(invalid), null);
    await store.update(settings => { settings.names[id] = 'Friendly'; });
    const saved = await settingsStore(file).read();
    assert.deepEqual(saved.projects[id], prefs);
    assert.equal(saved.groups.thread, id);
    assert.deepEqual(groupThreads([{ id: 'thread', cwd }], saved)[0], {
      id, cwd, provider: 'codex', name: 'Friendly', folderName: 'Original', conversations: [{ id: 'thread', cwd }],
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
