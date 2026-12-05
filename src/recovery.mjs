import { createHash } from 'node:crypto';
import { quotaInterrupted, recovery } from './model.mjs';

const priorities = { high: 0, normal: 1, low: 2 };
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const attemptStates = new Set(['attempting', 'review', 'queued', 'started', 'finished']);
export const continuation = 'Continue the unfinished task from the existing conversation context. Preserve previous requirements and do not repeat completed work.';

export function digest(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function validTarget(target) {
  return target && typeof target.scope === 'string' && target.scope && typeof target.directory === 'string' && target.directory &&
    uuid.test(target.thread ?? '') && uuid.test(target.turn ?? '') && target.key === digest([target.scope, target.thread, target.turn]);
}

export function validRecoveryLedger(targets, attempts) {
  const dictionary = value => value && typeof value === 'object' && !Array.isArray(value);
  return dictionary(targets) && dictionary(attempts) && Object.values(targets).every(validTarget) &&
    Object.entries(attempts).every(([key, attempt]) => dictionary(attempt) && validTarget(attempt.target) &&
      attempt.target.key === key && attemptStates.has(attempt.state) &&
      (['attempting', 'review'].includes(attempt.state) || typeof attempt.receipt === 'string' &&
        attempt.receipt.length > 0 && attempt.receipt.length <= 256) &&
      (attempt.state !== 'started' || uuid.test(attempt.startedTurn ?? '') && attempt.startedTurn !== attempt.target.turn));
}

export function validRecoveryConfirmations(value) {
  return value && typeof value === 'object' && !Array.isArray(value) && Object.entries(value).every(([key, entry]) =>
    validTarget(entry?.target) && key === entry.target.key && Number.isSafeInteger(entry.confirmedAt) && entry.confirmedAt > 0 &&
    (entry.observedTurn === undefined || uuid.test(entry.observedTurn) && entry.observedTurn !== entry.target.turn));
}

function interruption(candidate) {
  const { scope, thread, turn, directory } = candidate;
  if (!scope || !uuid.test(thread ?? '') || !uuid.test(turn?.id ?? '') || !directory ||
      candidate.availability !== 'current' || !quotaInterrupted(turn)) return null;
  return { key: digest([scope, thread, turn.id]), scope, thread, turn: turn.id, directory };
}

function quotaGate(candidate, now) {
  const rate = candidate.rate;
  const age = now - Date.parse(candidate.refreshedAt);
  if (!(age >= 0 && age <= 65_000)) return null;
  if (rate?.spending === true) return 'billing';
  if (rate?.ordinary === false || [rate?.fiveHours, rate?.week].some(window => window?.used >= 100)) return 'waiting';
  if (rate?.ordinary === true && rate?.spending === false &&
      [rate.fiveHours, rate.week].every(window => Number.isFinite(window?.used) && window.used >= 0)) return 'ready';
  return null;
}

export function manualRecoveryState(candidate, settings, now = Date.now()) {
  const { scope, directory, prefs } = candidate;
  if (!scope || !directory || candidate.availability !== 'current') return null;
  const target = interruption(candidate);
  const confirmations = Object.values(settings.recoveryConfirmations ?? {});
  if (confirmations.some(entry => entry.target.thread === candidate.thread && entry.target.directory === directory &&
      entry.target.scope !== scope)) return null;
  const confirmation = confirmations.filter(entry =>
    entry.target.scope === scope && entry.target.directory === directory).sort((a, b) => b.confirmedAt - a.confirmedAt)[0];
  const eligible = target && prefs.autoResume && !prefs.hold && !candidate.hidden &&
    candidate.duplicate !== true && candidate.pendingInput !== true &&
    candidate.rate?.additionalCredits === false && quotaGate(candidate, now) === 'ready';
  if (confirmation && !confirmation.observedTurn) {
    const stillEligible = eligible && target.key === confirmation.target.key;
    return { status: 'confirmed', thread: confirmation.target.thread, turn: confirmation.target.turn,
      ...(stillEligible ? { prompt: continuation } : {}) };
  }
  if (eligible && !settings.recoveryAttempts[target.key] && !settings.recoveryConfirmations?.[target.key]) {
    return { status: 'ready', key: target.key, thread: target.thread, turn: target.turn };
  }
  if (confirmation?.observedTurn && confirmation.target.thread === candidate.thread && confirmation.observedTurn === candidate.turn?.id) {
    return { status: 'observed', thread: confirmation.target.thread, turn: confirmation.observedTurn };
  }
  return null;
}

export function confirmManualRecovery(candidate, settings, key, now = Date.now()) {
  const review = manualRecoveryState(candidate, settings, now);
  if (review?.status !== 'ready' || review.key !== key) return false;
  settings.recoveryConfirmations[key] = { target: interruption(candidate), confirmedAt: now };
  return true;
}

export function observeManualRecovery(settings, candidates) {
  let changed = false;
  for (const entry of Object.values(settings.recoveryConfirmations ?? {})) {
    if (entry.observedTurn) continue;
    const { target } = entry;
    const evidence = candidates.find(candidate => candidate.scope === target.scope && candidate.directory === target.directory &&
      candidate.thread === target.thread && candidate.availability === 'current');
    const turn = evidence?.turn;
    if (!uuid.test(turn?.id ?? '') || turn.id === target.turn || !(turn.startedAt * 1000 >= entry.confirmedAt) ||
        !['inProgress', 'completed', 'failed', 'interrupted'].includes(turn.status)) continue;
    entry.observedTurn = turn.id;
    changed = true;
  }
  return changed;
}

export function recoveryState(candidate, settings, adapterAvailable = false, now = Date.now()) {
  const target = interruption(candidate);
  const saved = settings.recoveryTargets[candidate.project];
  const attempt = target && settings.recoveryAttempts[target.key];
  const latest = saved && settings.recoveryAttempts[saved.key];
  const state = (label, reason, ready = false) => ({ label, reason, ready });
  if (candidate.prefs.hold) return state('On hold', 'Hold prevents future submissions and does not interrupt active work.');
  if (!settings.recoveryExperiment || !candidate.prefs.autoResume) return state('Disabled', 'Experimental mode and this project’s Auto-resume must both be enabled.');
  if (saved && (saved.scope !== candidate.scope || saved.thread !== candidate.thread ||
      saved.directory !== candidate.directory)) return state('Review required', 'The verified account, workspace, conversation or directory changed.');
  // A correlated new turn may have replaced the interrupted turn in the latest view.
  const current = attempt ?? (!target ? latest : null);
  if (current?.state === 'queued') return state('Queued', 'A queue receipt exists. Execution has not been verified.');
  if (current?.state === 'started') return state('Resuming', 'The owner reported a started turn for the queue receipt.');
  if (current && ['attempting', 'review'].includes(current.state)) {
    return state('Review required', 'An earlier submission has an uncertain outcome and will not be retried.');
  }
  if (candidate.hidden || settings.recoveryPaused !== false) return state('Disabled', candidate.hidden ? 'The project is hidden.' : 'Global recovery is paused.');
  if (candidate.status === 'billing') return state('Review required', 'The last turn reported a billing restriction. Current account restrictions are shown separately.');
  if (candidate.turn?.error?.codexErrorInfo === 'ambiguousUsageLimit') return state('Review required', 'The last interruption has an uncertain quota or credit cause.');
  if (!target || current) return state('Disabled', 'No new verified quota interruption for this conversation.');
  if (candidate.rate?.spending === true) return state('Review required', 'The current quota or spending evidence blocks recovery.');
  const gate = quotaGate(candidate, now);
  if (gate === 'waiting') return state('Waiting for quota', 'Waiting for included usage and both quota windows.');
  if (gate !== 'ready') return state('Review required', 'Fresh included-usage and spending information is unavailable.');
  const evidence = recovery({ ...candidate, paused: settings.recoveryPaused, targetVerified: true,
    ordinaryUsageAllowed: true, spendingRestricted: false });
  if (!evidence.eligible) return state('Review required', evidence.blockers.join(' '));
  if (!adapterAvailable) return state('Review required', 'Live queue submission is unavailable. Continue in the owning VS Code client.');
  return state('Ready', 'The scheduler can submit for this exact interruption.', true);
}

// The dashboard leaves the adapter unbound until an authorized owner connection can enforce admission.
export function recoveryScheduler({ store, readEvidence, readConfirmations = readEvidence, adapter = null, now = Date.now }) {
  let pending;
  async function tickOnce() {
    let settings = await store.read();
    const hasConfirmed = Object.values(settings.recoveryConfirmations ?? {}).some(entry => !entry.observedTurn);
    if (!settings.recoveryExperiment && !hasConfirmed) return;
    const candidates = settings.recoveryExperiment ? await readEvidence(settings) : [];
    const confirmations = hasConfirmed ? await readConfirmations(settings) : [];
    settings = await store.update(value => {
      let changed = observeManualRecovery(value, confirmations);
      if (!value.recoveryExperiment) return changed;
      for (const candidate of candidates) {
        const prefs = value.projects[candidate.project];
        if (!prefs?.autoResume || prefs.hold || candidate.hidden) continue;
        const target = interruption(candidate);
        const saved = value.recoveryTargets[candidate.project];
        if (target && (!saved || saved.key !== target.key && saved.scope === target.scope &&
            saved.thread === target.thread && saved.directory === target.directory)) {
          value.recoveryTargets[candidate.project] = target;
          changed = true;
        }
      }
      for (const attempt of Object.values(value.recoveryAttempts)) {
        const owner = candidates.find(candidate => candidate.scope === attempt.target.scope &&
          candidate.thread === attempt.target.thread && candidate.availability === 'current');
        if (attempt.state === 'attempting') {
          attempt.state = 'review';
          changed = true;
        } else if (attempt.receipt && owner?.execution?.receipt === attempt.receipt) {
          const next = owner.execution.state;
          if (attempt.state === 'queued' && next === 'started' && uuid.test(owner.execution.turn ?? '') &&
              owner.execution.turn !== attempt.target.turn) {
            attempt.state = 'started';
            attempt.startedTurn = owner.execution.turn;
            changed = true;
          } else if ((attempt.state === 'started' && next === 'finished' && owner.execution.turn === attempt.startedTurn) ||
              (attempt.state === 'queued' && next === 'cancelled')) {
            attempt.state = 'finished';
            changed = true;
          }
        }
      }
      return changed;
    });
    if (!adapter || !settings.recoveryExperiment || settings.recoveryPaused !== false ||
        Object.values(settings.recoveryAttempts).some(attempt => attempt.state !== 'finished')) return;

    const ordered = candidates.filter(candidate => recoveryState(candidate, settings, true, now()).ready)
      .sort((a, b) => priorities[a.prefs.priority] - priorities[b.prefs.priority] || a.project.localeCompare(b.project));
    for (const initial of ordered) {
      settings = await store.read();
      const current = (await readEvidence(settings)).find(candidate => candidate.project === initial.project);
      const target = current && interruption(current);
      if (!target || target.key !== interruption(initial)?.key || target.directory !== interruption(initial)?.directory) continue;
      let claimed = false;
      await store.update(value => {
        const prefs = value.projects[current.project];
        if (!prefs || !recoveryState({ ...current, prefs, hidden: value.hidden[current.project] === true }, value, true, now()).ready ||
            value.recoveryTargets[current.project]?.key !== target.key || value.recoveryAttempts[target.key] ||
            value.recoveryConfirmations?.[target.key] ||
            Object.values(value.recoveryAttempts).some(attempt => attempt.state !== 'finished')) return false;
        value.recoveryAttempts[target.key] = { target, state: 'attempting' };
        claimed = true;
      });
      if (!claimed) continue;
      let receipt;
      try {
        receipt = await adapter.submit({ ...target, message: continuation });
      } catch {
        // The request may have been accepted before the receipt was lost.
      }
      await store.update(value => {
        const attempt = value.recoveryAttempts[target.key];
        if (typeof receipt === 'string' && receipt.length > 0 && receipt.length <= 256) {
          attempt.receipt = receipt;
          attempt.state = 'queued';
        } else attempt.state = 'review';
      });
      return;
    }
  }

  return { tick() {
    pending ??= tickOnce().finally(() => { pending = null; });
    return pending;
  } };
}

export function simulatedDispatch() {
  const submissions = [];
  return { submissions, async submit(request) {
    submissions.push(request);
    return 'simulation-' + submissions.length;
  } };
}
