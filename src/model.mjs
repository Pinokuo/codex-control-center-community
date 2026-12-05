import path from 'node:path';

export const defaults = Object.freeze({ autoResume: false, hold: false, priority: 'normal' });
export const crossProcessBlocker = 'Active or queued turns in other Codex processes cannot be verified.';
const creditReasons = new Set(['workspace_owner_credits_depleted', 'workspace_member_credits_depleted']);
const spendReasons = new Set([
  'workspace_owner_usage_limit_reached', 'workspace_member_usage_limit_reached',
]);
const spendErrors = new Set(['apiKeySpendLimitExceeded', 'projectSpendLimitExceeded', 'organizationSpendLimitExceeded',
  'paymentRequired', 'billingHardLimitReached']);
const terminalLimitErrors = new Set(['usageLimitExceeded', 'rateLimitExceeded', 'workspaceBillingRestricted',
  'ambiguousUsageLimit', ...spendErrors]);
const errorDetails = {
  usageLimitExceeded: 'Backend reported an included-usage limit.',
  rateLimitExceeded: 'Backend reported a rate limit.',
  ambiguousUsageLimit: 'The available evidence does not distinguish an included-usage limit from a separate restriction.',
  apiKeySpendLimitExceeded: 'Backend reported an API key spending limit.',
  projectSpendLimitExceeded: 'Backend reported a project spending limit.',
  organizationSpendLimitExceeded: 'Backend reported an organization spending limit.',
  paymentRequired: 'Backend reported that payment was required.',
  billingHardLimitReached: 'Backend reported a hard billing limit.',
  workspaceBillingRestricted: 'Backend reported a workspace credit or spending restriction.',
};

export function executionError(error, evidence) {
  if (!error) return null;
  const raw = error.codexErrorInfo ?? error.codex_error_info;
  const code = typeof raw === 'string' ? raw.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase()) : 'other';
  const reason = error.rateLimitReachedType ?? error.rate_limit_reached_type;
  const message = typeof error.message === 'string' ? error.message : '';
  // The rollout uses usage_limit_exceeded for both allowance and depleted workspace credits.
  const mentionsWorkspaceCredits = /\bworkspace\b.{0,80}\bcredits?\b|\bcredits?\b.{0,80}\bworkspace\b/i.test(message);
  const knownReason = value => creditReasons.has(value) || spendReasons.has(value);
  const reportedReason = knownReason(reason) ? reason : knownReason(raw) ? raw : null;
  const creditReason = creditReasons.has(reportedReason) ? reportedReason : evidence?.creditReason;
  const creditsDepleted = Boolean(creditReason) || mentionsWorkspaceCredits &&
    /\b(?:out of credits|no credits|credits? (?:are |is |have been )?(?:exhausted|depleted))\b/i.test(message);
  if (spendErrors.has(code)) return { codexErrorInfo: code };
  if (spendReasons.has(reportedReason) || evidence?.restriction && (creditsDepleted || code === 'usageLimitExceeded')) {
    return { codexErrorInfo: 'workspaceBillingRestricted', detail: 'workspaceSpendLimit',
      reason: reportedReason ?? evidence?.spendReason ?? creditReason, evidenceAt: evidence?.at };
  }
  if (creditsDepleted && (mentionsWorkspaceCredits || reportedReason || code === 'usageLimitExceeded')) {
    const window = evidence?.fiveHours >= 100 ? 'fiveHours' : evidence?.week >= 100 ? 'week' : null;
    const included = evidence?.hasCredits === false && evidence.ordinary !== true &&
      (window || evidence.ordinary === false);
    return { codexErrorInfo: included ? 'usageLimitExceeded' : 'ambiguousUsageLimit',
      detail: included ? 'includedWithoutCredits' : 'creditsDepleted',
      reason: creditReason, evidenceAt: evidence?.at, window };
  }
  if (code === 'usageLimitExceeded' && mentionsWorkspaceCredits) return { codexErrorInfo: 'ambiguousUsageLimit' };
  if (code === 'usageLimitExceeded' && !/\busage limit\b|\bquota\b/i.test(message) && reason !== 'rate_limit_reached') {
    return { codexErrorInfo: 'ambiguousUsageLimit', detail: 'unspecifiedUsageLimit' };
  }
  return { codexErrorInfo: terminalLimitErrors.has(code) ? code : 'other' };
}

export function limitErrorStatus(error) {
  const code = error?.codexErrorInfo;
  if (code === 'ambiguousUsageLimit') return 'interrupted';
  if (spendErrors.has(code) || code === 'workspaceBillingRestricted') return 'billing';
  if (terminalLimitErrors.has(code)) return 'quota';
  return null;
}

export function quotaInterrupted(turn) {
  return !turn?.manualAbort && ['failed', 'interrupted', 'completed'].includes(turn?.status) &&
    turn.error?.codexErrorInfo === 'usageLimitExceeded' && turn.error.detail !== 'unspecifiedUsageLimit';
}

export function accountBilling(rate) {
  if (rate?.spendControlReached === true || spendReasons.has(rate?.rateLimitReachedType)
    || rate?.individualLimit?.remainingPercent === 0) return true;
  if (rate?.spendControlReached === false) return false;
  return null;
}

export function spendingRestriction(rate) {
  return creditReasons.has(rate?.rateLimitReachedType) ? true : accountBilling(rate);
}

export function canObserveLocalActivity({ availability }) {
  return availability === 'current' || availability === 'other';
}

export function classify({ turn, threadStatus, locallyLoaded, availability, sessionActive }) {
  const live = availability === 'current' && locallyLoaded;
  const limitStatus = limitErrorStatus(turn?.error);
  if (limitStatus) return limitStatus;
  if (turn?.status === 'failed' || turn?.status === 'completed' && turn.error) return 'error';
  if (live && threadStatus?.type === 'active') {
    if (threadStatus.activeFlags?.some(flag => ['waitingOnUserInput', 'waitingOnApproval'].includes(flag))) return 'input';
    return 'running';
  }
  if (sessionActive && canObserveLocalActivity({ availability })) return 'running';
  if (['failed', 'interrupted'].includes(turn?.status)) {
    if (turn.error) return 'error';
    return Number.isFinite(turn.completedAt) || Number.isFinite(turn.at) ? 'interrupted' : 'unknown';
  }
  if (turn?.status === 'completed') return 'completed';
  if (live && threadStatus?.type === 'systemError') return 'error';
  return 'unknown';
}

export function selectProjectTask(conversations) {
  const scoped = conversations.filter(thread => thread.availability === 'current');
  const active = (scoped.length ? scoped : conversations).find(thread => ['running', 'input'].includes(classify(thread)));
  return { active, latest: active ?? scoped[0] ?? conversations[0] };
}

export function canUseLocalDuringOutage(snapshot, identity, now = Date.now()) {
  const age = now - Date.parse(snapshot?.refreshedAt);
  return Boolean(identity && snapshot?.scoped && snapshot.scopeIdentity === identity && age >= 0 && age <= 180_000);
}

export function statusEvidence(thread, status, refreshedAt) {
  const nativeAt = Date.parse(refreshedAt);
  const turnAt = Number.isFinite(thread.turn?.completedAt) ? thread.turn.completedAt * 1000 : null;
  if (thread.availability !== 'current' && !(thread.availability === 'other' && Number.isFinite(thread.turn?.at))) {
    return { source: 'Last conversation metadata', at: Number.isFinite(thread.updatedAt) ? thread.updatedAt * 1000 : null,
      reason: thread.availability === 'other' ? 'No verified local lifecycle record. Native turn history was not queried outside the current account.' : 'Current account could not be verified.' };
  }
  if (['quota', 'billing', 'interrupted', 'error'].includes(status) && thread.turn?.error) {
    const { error, at } = thread.turn;
    const detail = error.detail === 'includedWithoutCredits' ?
      'Included usage was unavailable and the workspace had no additional credits.' :
      error.detail === 'creditsDepleted' ? 'Backend reported the workspace was out of credits. The interruption cause is uncertain.' :
      error.detail === 'workspaceSpendLimit' ? 'Backend reported a workspace spending limit.' :
        error.detail === 'unspecifiedUsageLimit' ? 'Backend reported a usage limit without identifying the billing or quota reason.' :
        Object.hasOwn(errorDetails, error.codexErrorInfo) ? errorDetails[error.codexErrorInfo] : 'Backend reported a turn error.';
    const backend = error.reason ? ' Backend reason ' + error.reason + '.' : '';
    const quotaContext = error.window ? (error.window === 'week' ? ' Weekly' : ' Five-hour') + ' usage reached 100%.' : '';
    return { source: Number.isFinite(at) ? 'Local lifecycle' : 'Native turn history', at: at ?? turnAt ?? nativeAt,
      contextAt: error.evidenceAt ?? null, reason: 'Recorded turn outcome. ' + detail + quotaContext + backend };
  }
  if (thread.availability === 'current' && thread.locallyLoaded && (thread.threadStatus?.type === 'active' || thread.threadStatus?.type === 'systemError' && !thread.turn)) {
    return { source: 'Native app-server', at: nativeAt, reason: status === 'input' ? 'Waiting for input or approval.' : 'Live thread state reported by the server.' };
  }
  if (Number.isFinite(thread.turn?.at)) {
    return { source: 'Local lifecycle', at: thread.turn.at,
      reason: thread.turn.status === 'pendingOutcome' ? 'A terminal event arrived without a settled outcome.' :
        thread.sessionActive || thread.staleRunningAt != null ? 'Activity recorded for the verified conversation and turn.' :
        status === 'unknown' ? 'No recent turn progress or confirmed outcome.' : 'Outcome recorded for the verified turn.' };
  }
  return { source: 'Native turn history', at: turnAt ?? nativeAt,
    reason: status !== 'unknown' ? 'Recorded outcome of the latest turn.' :
      thread.turnReadFailed ? 'Latest turn is temporarily unavailable.' :
        thread.turn?.status === 'interrupted' ? 'No confirmed end or fresh local progress.' : 'No reliable live or terminal evidence.' };
}

export function availabilityFor(id, currentIds, scoped, complete) {
  if (!scoped) return 'unknown';
  if (currentIds.has(id)) return 'current';
  return complete ? 'other' : 'unknown';
}

export function recovery({ prefs, turn, availability, paused, pendingInput, identityVerified, ordinaryUsageAllowed, spendingRestricted, targetVerified, duplicate, hidden }) {
  const blockers = [];
  if (hidden) blockers.push('Project is hidden.');
  if (paused !== false) blockers.push('Automatic recovery is paused globally.');
  if (!prefs.autoResume) blockers.push('Auto-resume preference is off.');
  if (prefs.hold) blockers.push('Project is on hold.');
  if (availability === 'other') blockers.push('This conversation is outside the current account view.');
  else if (availability !== 'current') blockers.push('Current-account visibility is unverified.');
  if (!quotaInterrupted(turn)) {
    blockers.push('The latest turn has no verified included-usage interruption.');
  }
  if (pendingInput !== false) blockers.push(pendingInput ? 'The conversation is waiting for user input or approval.' : 'Pending input or approvals in the owning client cannot be verified.');
  if (identityVerified !== true) blockers.push('Exact conversation account and workspace could not be verified.');
  if (ordinaryUsageAllowed !== true) blockers.push('Backend ordinary usage must be explicitly allowed.');
  if (spendingRestricted !== false) blockers.push(spendingRestricted ? 'A spending or billing restriction applies.' : 'Spending restriction is unknown.');
  if (targetVerified !== true) blockers.push('Conversation and project directory could not be verified.');
  if (duplicate !== false) blockers.push(duplicate === true ? 'An active or queued turn was found.' : crossProcessBlocker);
  return { eligible: blockers.length === 0, blockers };
}

export function reviewRecovery(evidence) {
  const { prefs, turn, availability, ordinaryUsageAllowed, spendingRestricted, targetVerified, pendingInput, duplicate, hidden } = evidence;
  const historicalBilling = limitErrorStatus(turn?.error) === 'billing';
  const billing = spendingRestricted === true || historicalBilling;
  const readyForReview = !hidden && !billing && quotaInterrupted(turn) && availability === 'current' && !prefs.hold &&
    ordinaryUsageAllowed === true && spendingRestricted === false && targetVerified === true &&
    pendingInput !== true && duplicate !== true;
  let summary;
  if (hidden) summary = 'Hidden. Restore to review recovery.';
  else if (prefs.hold) summary = 'On hold.';
  else if (availability === 'other') summary = 'Switch to the original workspace.';
  else if (availability !== 'current') summary = 'Automatic recovery unavailable.';
  else if (historicalBilling) summary = 'Last turn reported a billing restriction.';
  else if (turn?.error?.codexErrorInfo === 'ambiguousUsageLimit') summary = 'Review required. Interruption cause is uncertain.';
  else if (!quotaInterrupted(turn)) summary = 'No recovery needed.';
  else if (spendingRestricted === true) summary = 'Current quota or spending evidence blocks recovery.';
  else if (ordinaryUsageAllowed === false) summary = 'Waiting for quota reset.';
  else if (ordinaryUsageAllowed == null || spendingRestricted == null) summary = 'Waiting for fresh quota and spending evidence.';
  else if (pendingInput === true) summary = 'A request for input is pending.';
  else if (duplicate === true) summary = 'Existing work was detected.';
  else if (readyForReview) summary = 'Ready for manual continuation.';
  else summary = 'Automatic recovery unavailable.';
  return { ...recovery(evidence), readyForReview, summary };
}

export function localDirectory(value) {
  if (typeof value !== 'string') return null;
  const cleaned = value.replace(/^\\\\\?\\(?=[a-z]:\\)/i, '');
  if (!/^[a-z]:[\\/]/i.test(cleaned) || /[<>"|?*\x00-\x1f]/.test(cleaned) || cleaned.slice(2).includes(':')) return null;
  const normalized = path.win32.normalize(cleaned);
  return normalized.length > 3 ? normalized.replace(/\\+$/, '') : null;
}

export function projectKey(directory) {
  return directory ? directory.toLowerCase() : 'no-directory';
}

export function threadProjectKey(thread) {
  const key = projectKey(thread.cwd);
  return thread.provider === 'copilot' ? 'copilot:' + key : key;
}

export function groupThreads(threads, settings) {
  const projects = new Map();
  for (const thread of threads) {
    const provider = thread.provider ?? 'codex';
    const nativeKey = threadProjectKey(thread);
    const proposed = settings.groups[thread.id];
    const providerMatches = typeof proposed === 'string' && proposed.startsWith('copilot:') === (provider === 'copilot');
    const id = providerMatches ? proposed : nativeKey;
    if (!projects.has(id)) {
      const cwd = id === nativeKey ? thread.cwd : localDirectory(provider === 'copilot' ? id.slice(8) : id);
      const folderName = cwd ? path.win32.basename(cwd) : 'No project directory';
      projects.set(id, { id, provider, cwd, folderName, name: settings.names?.[id] ?? folderName, conversations: [] });
    }
    projects.get(id).conversations.push(thread);
  }
  return [...projects.values()];
}
