import { randomUUID } from 'node:crypto';

const actionable = new Set(['input', 'completed', 'quota', 'billing', 'error']);
const statuses = new Set([...actionable, 'running', 'interrupted']);
const failures = new Set(['quota', 'billing', 'error', 'interrupted']);
const terminal = new Set([...failures, 'completed']);

export function reviewObservation(thread, status) {
  if (thread.availability !== 'current' || !statuses.has(status) || (status !== 'running' && thread.turnReadFailed)) return null;
  const { turn } = thread;
  // The independent server can report a provisional interruption for a turn running elsewhere.
  if (status === 'interrupted' && !Number.isFinite(turn?.completedAt) && !Number.isFinite(turn?.at)) return null;
  const at = turn?.startedAt ?? turn?.completedAt ?? thread.updatedAt;
  if (!Number.isFinite(at)) return null;
  return { status, at, conversation: thread.id, turn: turn?.id ?? null };
}

function changed(previous, next) {
  if (!next) return false;
  // Verified active execution takes precedence over a newer historical result from another conversation.
  if (next.status !== 'running' && !sameTurn(previous, next) && (previous?.at > next.at ||
      (previous?.at === next.at && previous.conversation !== next.conversation))) return false;
  return !previous || previous.status !== next.status ||
    previous.conversation !== next.conversation || previous.turn !== next.turn;
}

export function displayedReview(status, update) {
  return status !== 'running' && actionable.has(update?.to) ? update : null;
}

function obsoleteUpdate(previous, observed) {
  return previous?.update && !displayedReview(observed?.status, previous.update);
}

function sameTurn(previous, observed) {
  return Boolean(observed?.turn && previous?.turn === observed.turn && previous.conversation === observed.conversation);
}

function legacyReclassification(previous, observed) {
  const update = previous?.update;
  // Older releases saved the labels but no turn identity on the alert itself.
  if (!update || update.turn || !sameTurn(previous.observed, observed)) return false;
  if (update.to === 'completed' && failures.has(observed.status)) return true;
  return ['quota', 'completed', 'interrupted'].includes(update.from) && update.to === 'billing' && observed.status === 'billing';
}

export function needsReviewObservation(reviews, observations) {
  return observations.some(({ id, observed }) => {
    const previous = reviews?.[id];
    return changed(previous?.observed, observed) || obsoleteUpdate(previous, observed) || legacyReclassification(previous, observed);
  });
}

export function recordReviewObservations(reviews, observations, now = Date.now()) {
  for (const { id, observed } of observations) {
    const previous = reviews[id];
    if (!changed(previous?.observed, observed)) {
      if (obsoleteUpdate(previous, observed) || legacyReclassification(previous, observed)) delete previous.update;
      continue;
    }
    const from = previous?.observed?.status;
    const reclassified = sameTurn(previous?.observed, observed) && terminal.has(from) && terminal.has(observed.status);
    if (reclassified) {
      const update = previous.update;
      // Preserve an unread failure without creating a new alert or changing when it was observed.
      const keep = failures.has(update?.to) && actionable.has(observed.status) && failures.has(observed.status) &&
        (update.turn ? sameTurn(update, observed) : !failures.has(update.from));
      reviews[id] = { observed, update: keep ? { ...update, to: observed.status } : undefined };
      continue;
    }
    const update = from && from !== observed.status && actionable.has(observed.status)
      ? { id: randomUUID(), from, to: observed.status, at: now, conversation: observed.conversation, turn: observed.turn }
      : displayedReview(observed.status, previous?.update) ?? undefined;
    reviews[id] = { observed, update };
  }
}

export function acknowledgeReviews(reviews, ids) {
  const reviewed = [];
  for (const review of Object.values(reviews ?? {})) {
    if (review.update && ids.has(review.update.id)) {
      reviewed.push(review.update.id);
      delete review.update;
    }
  }
  return reviewed;
}

export function resetReviewBaselines(scopes, ids) {
  for (const reviews of Object.values(scopes)) {
    for (const id of ids) if (reviews[id]) delete reviews[id].observed;
  }
}
