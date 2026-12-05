import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const run = promisify(execFile);
const client = fileURLToPath(new URL('./copilot-quota-client.mjs', import.meta.url));

export function monthlyAllowance(snapshots, now = Date.now()) {
  const quota = snapshots?.premium_interactions;
  if (quota?.isUnlimitedEntitlement === true) return { unlimited: true };
  if (!Number.isFinite(quota?.entitlementRequests) || quota.entitlementRequests <= 0 ||
      !Number.isFinite(quota.remainingPercentage) || quota.remainingPercentage < 0 || quota.remainingPercentage > 100) return null;
  const reset = Date.parse(quota.resetDate);
  return { used: Math.round((100 - quota.remainingPercentage) * 10) / 10,
    resetsAt: reset > now && reset - now <= 40 * 86_400_000 ? reset : null };
}

async function readQuota() {
  const { stdout } = await run(process.execPath, [client, '--read'], { windowsHide: true, timeout: 22_000, maxBuffer: 16_384 });
  return JSON.parse(stdout);
}

export function copilotQuotaMonitor(read = readQuota, now = Date.now) {
  let latest = { status: 'checking' };
  let inFlight;
  let next = 0;
  const unavailable = new Set(['unconfigured', 'account-mismatch', 'sdk-unavailable', 'quota-unavailable']);
  return { view: () => latest, refresh(force = false) {
    if (inFlight) return inFlight;
    if (!force && now() < next) return;
    inFlight = Promise.resolve().then(read).then(value => {
      if (value?.status === 'available' && (value.unlimited === true || Number.isFinite(value.used) && value.used >= 0 && value.used <= 100)) {
        latest = { status: 'available', unlimited: value.unlimited === true, used: value.used ?? null,
          resetsAt: Number.isSafeInteger(value.resetsAt) ? value.resetsAt : null, at: new Date(now()).toISOString() };
      } else latest = { status: unavailable.has(value?.status) ? value.status : 'unavailable' };
    }).catch(() => { latest = { status: 'unavailable' }; }).finally(() => {
      next = now() + 300_000;
      inFlight = null;
    });
    return inFlight;
  } };
}
