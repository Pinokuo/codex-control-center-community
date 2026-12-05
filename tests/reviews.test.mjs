import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { classify } from '../src/model.mjs';
import { acknowledgeReviews, displayedReview, needsReviewObservation, recordReviewObservations, resetReviewBaselines, reviewObservation } from '../src/reviews.mjs';
import { settingsStore } from '../src/settings.mjs';

function observation(id, status, at = 1, conversation = id) {
  return { id, observed: { status, at, conversation, turn: String(at) } };
}

test('baseline, concurrent project updates, newest transition and token-specific acknowledgment', () => {
  const reviews = {};
  const initial = [observation('A', 'running'), observation('B', 'running')];
  recordReviewObservations(reviews, initial);
  assert.equal(reviews.A.update, undefined);
  assert.equal(reviews.B.update, undefined);
  assert.equal(needsReviewObservation(reviews, initial), false);
  recordReviewObservations(reviews, [observation('A', 'input'), observation('B', 'completed', 2)], 100);
  const superseded = reviews.A.update.id;
  const pendingB = reviews.B.update.id;
  assert.deepEqual({ ...reviews.A.update, id: null },
    { id: null, from: 'running', to: 'input', at: 100, conversation: 'A', turn: '1' });
  recordReviewObservations(reviews, [observation('A', 'quota', 2)], 200);
  assert.deepEqual(acknowledgeReviews(reviews, new Set([superseded])), []);
  assert.equal(reviews.A.update.from, 'input');
  assert.equal(reviews.A.update.to, 'quota');
  assert.equal(reviews.A.update.at, 200);
  const latest = reviews.A.update.id;
  assert.deepEqual(acknowledgeReviews(reviews, new Set([latest])), [latest]);
  assert.equal(reviews.A.update, undefined);
  assert.equal(reviews.B.update.id, pendingB);
  recordReviewObservations(reviews, [observation('A', 'running', 3)], 300);
  assert.equal(reviews.A.update, undefined);
  assert.equal(reviews.A.observed.status, 'running');
});

test('actionable outcomes raise reviews and returning to Running clears them', () => {
  for (const status of ['completed', 'input', 'quota', 'billing', 'error']) {
    const reviews = {};
    recordReviewObservations(reviews, [observation('A', 'running')]);
    recordReviewObservations(reviews, [observation('A', status)]);
    const update = reviews.A.update;
    assert.equal(update.from, 'running');
    assert.equal(update.to, status);
    assert.equal(displayedReview('running', update), null);
    const resumed = observation('A', 'running', 2);
    assert.equal(needsReviewObservation(reviews, [resumed]), true);
    recordReviewObservations(reviews, [resumed]);
    assert.equal(reviews.A.update, undefined);
    assert.equal(needsReviewObservation(reviews, [resumed]), false);
  }
});

test('old Running updates are discarded and verified active signals can clear newer historical reviews', () => {
  const reviews = { A: { observed: observation('A', 'running').observed, update: { id: 'old', to: 'running' } } };
  assert.equal(displayedReview('unknown', reviews.A.update), null);
  assert.equal(needsReviewObservation(reviews, [observation('A', 'running')]), true);
  recordReviewObservations(reviews, [observation('A', 'running')]);
  assert.equal(reviews.A.update, undefined);
  recordReviewObservations(reviews, [observation('A', 'completed', 3)]);
  assert.equal(reviews.A.update.to, 'completed');
  recordReviewObservations(reviews, [observation('A', 'running', 2, 'other-conversation')]);
  assert.equal(reviews.A.update, undefined);
  assert.equal(reviews.A.observed.status, 'running');
});

test('unverified observations and fallback to an older conversation cannot create an update', () => {
  const reviews = {};
  const active = { id: 'new', availability: 'current', locallyLoaded: true, threadStatus: { type: 'active' },
    turn: { id: 'turn', startedAt: 5 } };
  const observed = thread => ({ id: 'A', observed: reviewObservation(thread, classify(thread)) });
  recordReviewObservations(reviews, [observed(active)]);
  const provisional = { ...active, locallyLoaded: false, turn: { ...active.turn, status: 'interrupted' } };
  const failed = { ...active, locallyLoaded: false, turnReadFailed: true, turn: { ...active.turn, status: 'completed' } };
  assert.equal(observed({ ...active, turnReadFailed: true }).observed.status, 'running');
  const other = { ...active, availability: 'other', turn: { ...active.turn, status: 'completed' } };
  const unknown = { ...active, locallyLoaded: false };
  for (const thread of [provisional, failed, other, unknown]) {
    assert.equal(observed(thread).observed, null);
    assert.equal(needsReviewObservation(reviews, [observed(thread)]), false);
  }
  assert.equal(needsReviewObservation(reviews, [observation('A', 'completed', 4, 'old')]), false);
  const done = { ...active, locallyLoaded: false, turn: { ...active.turn, status: 'completed', completedAt: 6 } };
  recordReviewObservations(reviews, [observed(done)]);
  assert.equal(reviews.A.update.to, 'completed');
  assert.equal(needsReviewObservation(reviews, [observed(done)]), false);
});

test('reviews survive settings reload and grouping can rebaseline without clearing pending updates', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'codex-reviews-test-'));
  try {
    const file = join(directory, 'settings.json');
    const store = settingsStore(file);
    await store.update(value => {
      const account = value.reviews.scope = Object.create(null);
      recordReviewObservations(account, [observation('A', 'running')]);
      recordReviewObservations(account, [observation('A', 'error')]);
      value.hidden.A = true;
    });
    const reopened = settingsStore(file);
    const first = await reopened.read();
    const pending = first.reviews.scope.A.update;
    assert.equal(pending.to, 'error');
    await reopened.update(value => {
      delete value.hidden.A;
      resetReviewBaselines(value.reviews, ['A']);
      recordReviewObservations(value.reviews.scope, [observation('A', 'completed', 2)]);
    });
    const persisted = (await settingsStore(file).read()).reviews.scope.A;
    assert.equal(persisted.observed.status, 'completed');
    assert.deepEqual(persisted.update, pending);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('reopening after hibernation rebaselines unchanged terminal turns without a new or misleading alert', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'codex-reclassify-test-'));
  try {
    const file = join(directory, 'settings.json');
    await settingsStore(file).update(value => {
      const account = value.reviews.scope = {};
      account.A = { observed: { ...observation('A', 'quota').observed, at: 1.2 } };
      account.B = { observed: observation('B', 'completed').observed,
        update: { id: 'false-green', from: 'running', to: 'completed', at: 100 } };
      account.C = { observed: observation('C', 'billing').observed,
        update: { id: 'legacy-reclassified', from: 'quota', to: 'billing', at: 100 } };
      account.D = { observed: observation('D', 'quota').observed,
        update: { id: 'real-interruption', from: 'running', to: 'quota', at: 100 } };
      account.E = { observed: observation('E', 'billing').observed,
        update: { id: 'old-false-green', from: 'running', to: 'completed', at: 100 } };
    });
    const reopened = settingsStore(file);
    const observations = ['A', 'B', 'C', 'D', 'E'].map(id => observation(id, 'billing', 1));
    assert.ok(needsReviewObservation((await reopened.read()).reviews.scope, observations));
    await reopened.update(value => recordReviewObservations(value.reviews.scope, observations, 200_000));
    const corrected = (await reopened.read()).reviews.scope;
    for (const id of ['A', 'B', 'C', 'E']) {
      assert.equal(corrected[id].observed.status, 'billing');
      assert.equal(corrected[id].update, undefined);
    }
    assert.deepEqual(corrected.D.update, { id: 'real-interruption', from: 'running', to: 'billing', at: 100 });
    assert.equal(needsReviewObservation(corrected, observations), false);
    recordReviewObservations(corrected, [observation('A', 'quota', 2)], 200_100);
    assert.equal(corrected.A.update.to, 'quota');
    assert.equal(corrected.A.update.turn, '2');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
