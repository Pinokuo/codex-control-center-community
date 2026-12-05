import assert from 'node:assert/strict';
import test from 'node:test';
import { copilotQuotaMonitor, monthlyAllowance } from '../src/copilot-quota.mjs';

const now = Date.parse('2026-12-05T00:00:00Z');
const reset = Date.parse('2027-01-01T00:00:00Z');

test('Copilot monthly allowance uses explicit premium percentage and an in-cycle reset', () => {
  const normalize = premium_interactions => monthlyAllowance({ premium_interactions }, now);
  const quota = { entitlementRequests: 200, remainingPercentage: 16.25, resetDate: new Date(reset).toISOString() };
  assert.deepEqual(normalize(quota), { used: 83.8, resetsAt: reset });
  assert.deepEqual(normalize({ ...quota, resetDate: new Date(now).toISOString() }), { used: 83.8, resetsAt: null });
  assert.deepEqual(normalize({ ...quota, resetDate: '2027-04-01' }), { used: 83.8, resetsAt: null });
  assert.deepEqual(normalize({ isUnlimitedEntitlement: true }), { unlimited: true });
  assert.equal(normalize({ ...quota, entitlementRequests: 0 }), null);
  assert.equal(normalize({ ...quota, remainingPercentage: 101 }), null);
  assert.equal(monthlyAllowance({ chat: quota }, now), null);
});

test('Copilot reads coalesce and a changed account clears monthly figures', async () => {
  let time = now, reads = 0;
  let response = { status: 'available', used: 83.8, resetsAt: reset, login: 'private' };
  const monitor = copilotQuotaMonitor(async () => { reads++; return response; }, () => time);
  await Promise.all([monitor.refresh(), monitor.refresh(true), monitor.refresh()]);
  assert.equal(reads, 1);
  assert.deepEqual(monitor.view(), { status: 'available', used: 83.8, unlimited: false, resetsAt: reset, at: new Date(now).toISOString() });
  response = { status: 'account-mismatch' };
  await monitor.refresh();
  assert.equal(reads, 1);
  time += 300_000;
  await monitor.refresh();
  assert.equal(reads, 2);
  assert.deepEqual(monitor.view(), { status: 'account-mismatch' });
});
