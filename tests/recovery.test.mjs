import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { confirmManualRecovery, manualRecoveryState, observeManualRecovery, recoveryScheduler, recoveryState, simulatedDispatch } from '../src/recovery.mjs';
import { settingsStore } from '../src/settings.mjs';

const uuid = n => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const rate = { ordinary: true, spending: false, fiveHours: { used: 25 }, week: { used: 63 } };
const makeCandidate = (project, n) => ({ project, scope: 'account-and-workspace', thread: uuid(n),
  directory: 'c:\\fixture\\' + project, turn: { id: uuid(n + 100), status: 'failed', error: { codexErrorInfo: 'usageLimitExceeded' } },
  status: 'quota', availability: 'current', identityVerified: true, duplicate: false, pendingInput: false, rate });

test('supervised confirmation requires the exact fresh interruption and is saved once', () => fixture(async f => {
  const [candidate] = await f.readEvidence(await f.store.read());
  candidate.rate = { ...rate, additionalCredits: false };
  const initial = await f.store.read();
  const { key } = manualRecoveryState(candidate, initial, f.clock);
  for (const patch of [
    { refreshedAt: new Date(f.clock - 66_000).toISOString() }, { duplicate: true }, { pendingInput: true },
    { availability: 'other' }, { directory: null }, { prefs: { autoResume: false } }, { prefs: { ...candidate.prefs, hold: true } },
    { rate: { ...candidate.rate, additionalCredits: true } }, { rate: { ...candidate.rate, spending: true } },
    { rate: { ...candidate.rate, week: { used: 100 } } }, { turn: { id: uuid(109), status: 'completed' } },
  ]) assert.equal(confirmManualRecovery({ ...candidate, ...patch }, initial, key, f.clock), false);
  assert.equal(confirmManualRecovery(candidate, initial, 'changed-target', f.clock), false);
  let claims = 0;
  await Promise.all(Array.from({ length: 5 }, () => f.store.update(value => {
    const saved = confirmManualRecovery(candidate, value, key, f.clock);
    if (saved) claims++;
    return saved;
  })));
  assert.equal(claims, 1);
  const persisted = await f.store.read();
  assert.equal(manualRecoveryState(candidate, persisted, f.clock).status, 'confirmed');
  assert.ok(manualRecoveryState(candidate, persisted, f.clock).prompt);
  assert.equal(manualRecoveryState({ ...candidate, pendingInput: true }, persisted, f.clock).prompt, undefined);
  assert.equal(manualRecoveryState({ ...candidate, scope: 'switched' }, persisted, f.clock), null);
}));

test('supervised confirmation records only a newer started turn of the same scoped conversation', () => fixture(async f => {
  const [candidate] = await f.readEvidence(await f.store.read());
  candidate.rate = { ...rate, additionalCredits: false };
  const { key } = manualRecoveryState(candidate, await f.store.read(), f.clock);
  await f.store.update(value => confirmManualRecovery(candidate, value, key, f.clock));
  const next = { ...candidate, turn: { id: uuid(201), status: 'completed', startedAt: f.clock / 1000 + 1 } };
  const saved = await f.store.read();
  for (const falseMatch of [candidate, { ...next, thread: uuid(99) }, { ...next, scope: 'switched' },
    { ...next, directory: 'other' }, { ...next, turn: { ...next.turn, startedAt: null } },
    { ...next, turn: { ...next.turn, startedAt: f.clock / 1000 - 1 } }]) {
    assert.equal(observeManualRecovery(saved, [falseMatch]), false);
  }
  const scheduler = recoveryScheduler({ store: f.store, readEvidence: async () => [], readConfirmations: async () => [next] });
  await scheduler.tick();
  assert.equal(manualRecoveryState(next, await f.store.read(), f.clock).status, 'observed');
  assert.equal((await f.store.read()).recoveryConfirmations[key].observedTurn, next.turn.id);
}));

async function fixture(run) {
  const directory = await mkdtemp(join(tmpdir(), 'control-recovery-'));
  const store = settingsStore(join(directory, 'settings.json'));
  const candidates = [makeCandidate('low', 1), makeCandidate('high', 2), makeCandidate('off', 3)];
  const clock = Date.now();
  const readEvidence = async settings => candidates.map(candidate => ({
    refreshedAt: new Date(clock).toISOString(), ...candidate, prefs: settings.projects[candidate.project],
  }));
  await store.update(settings => {
    settings.recoveryPaused = false;
    settings.projects.low = { autoResume: true, hold: false, priority: 'low' };
    settings.projects.high = { autoResume: true, hold: false, priority: 'high' };
    settings.projects.off = { autoResume: false, hold: false, priority: 'normal' };
  });
  try {
    const activate = () => store.update(settings => { settings.recoveryExperiment = true; });
    const start = adapter => recoveryScheduler({ store, readEvidence, adapter, now: () => clock });
    await run({ store, candidates, clock, readEvidence, activate, start });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test('explicit opt-in, natural reset, priority, separate receipt/start, restart and one-at-a-time dispatch', () => fixture(async f => {
  const adapter = simulatedDispatch();
  const scheduler = f.start(adapter);
  await scheduler.tick();
  assert.equal(adapter.submissions.length, 0);
  assert.deepEqual(Object.keys((await f.store.read()).recoveryTargets), []);
  await f.activate();
  for (const c of f.candidates) c.rate = { ...rate, ordinary: false, fiveHours: { used: 100 } };
  await scheduler.tick();
  assert.equal(adapter.submissions.length, 0);
  assert.deepEqual(Object.keys((await f.store.read()).recoveryTargets), ['low', 'high']);
  for (const c of f.candidates) c.rate = rate;
  await Promise.all(Array.from({ length: 12 }, () => scheduler.tick()));
  assert.deepEqual(adapter.submissions.map(row => row.thread), [uuid(2)]);
  const accepted = () => f.store.read().then(settings => Object.values(settings.recoveryAttempts));
  assert.equal((await accepted())[0].state, 'queued');
  const restarted = f.start(adapter);
  await restarted.tick();
  assert.equal(adapter.submissions.length, 1);
  const high = f.candidates[1];
  high.turn = { id: uuid(210), status: 'inProgress' };
  high.execution = { receipt: 'different-receipt', state: 'started', turn: high.turn.id };
  await restarted.tick();
  assert.equal((await accepted())[0].state, 'queued');
  high.execution.receipt = 'simulation-1';
  await restarted.tick();
  assert.equal((await accepted())[0].state, 'started');
  assert.equal(adapter.submissions.length, 1);
  high.execution.state = 'finished';
  high.turn.status = 'completed';
  await restarted.tick();
  assert.deepEqual(adapter.submissions.map(row => row.thread), [uuid(2), uuid(1)]);
  assert.equal((await accepted())[0].state, 'finished');
  high.turn = makeCandidate('high', 2).turn;
  const settings = await f.store.read();
  const current = (await f.readEvidence(settings))[1];
  assert.equal(recoveryState(current, settings, true, f.clock).ready, false);
}));

test('weekly limit, spending, owner checks, scope switches, holds and manual continuation fail closed', () => fixture(async f => {
  await f.activate();
  const adapter = simulatedDispatch();
  const scheduler = f.start(adapter);
  await f.store.update(settings => { settings.recoveryPaused = true; });
  await scheduler.tick();
  assert.equal(adapter.submissions.length, 0);
  await f.store.update(settings => { settings.recoveryPaused = false; settings.projects.high.hold = true; });
  const low = f.candidates[0];
  for (const patch of [
    { rate: { ...rate, week: { used: 100 } } }, { rate: { ...rate, spending: true } },
    { rate: { ...rate, ordinary: null } }, { refreshedAt: new Date(f.clock - 120_000).toISOString() },
    { identityVerified: false }, { duplicate: true }, { pendingInput: true }, { duplicate: null },
    { turn: { id: uuid(401), status: 'completed' } },
    { availability: 'other' }, { directory: 'changed' }, { scope: 'other-account' }, { thread: uuid(401) },
  ]) {
    f.candidates[0] = { ...low, ...patch };
    await scheduler.tick();
    assert.equal(adapter.submissions.length, 0, JSON.stringify(patch));
  }
  f.candidates[0] = low;
  await scheduler.tick();
  assert.equal(adapter.submissions.length, 1);
  assert.equal(adapter.submissions[0].thread, low.thread);
}));

test('checks fresh evidence again before each dispatch and skips a manually continued project', () => fixture(async f => {
  await f.activate();
  const adapter = simulatedDispatch();
  let reads = 0;
  const scheduler = recoveryScheduler({ store: f.store, adapter, now: () => f.clock, async readEvidence(settings) {
    if (++reads === 2) f.candidates[1].turn = { id: uuid(500), status: 'inProgress' };
    if (reads === 3) f.candidates[0].rate = { ...rate, ordinary: false };
    return f.readEvidence(settings);
  } });
  await scheduler.tick();
  assert.equal(reads, 3);
  assert.equal(adapter.submissions.length, 0);
}));

test('ambiguous submissions and crash-after-claim never retry automatically', () => fixture(async f => {
  await f.activate();
  let calls = 0;
  const ambiguous = { async submit() { calls++; throw new Error('Receipt lost'); } };
  await f.start(ambiguous).tick();
  let settings = await f.store.read();
  const key = Object.keys(settings.recoveryAttempts)[0];
  assert.equal(settings.recoveryAttempts[key].state, 'review');
  await f.store.update(value => { value.recoveryAttempts[key].state = 'attempting'; });
  await f.start(ambiguous).tick();
  settings = await f.store.read();
  assert.equal(settings.recoveryAttempts[key].state, 'review');
  assert.equal(calls, 1);
}));
