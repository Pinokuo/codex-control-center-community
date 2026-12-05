import assert from 'node:assert/strict';
import test from 'node:test';
import { readSnapshot } from '../src/native.mjs';

const account = { userId: 'fixture-user', account: { type: 'chatgpt', email: 'fixture@example.invalid' },
  workspaceRouting: { chatgptAccountId: 'fixture-workspace' } };
const rate = { ordinaryUsageAllowed: true, accountId: 'fixture-workspace', rateLimits: { spendControlReached: false,
  primary: { windowDurationMins: 300, usedPercent: 75 }, secondary: { windowDurationMins: 10080, usedPercent: 30 } } };

function transport({ listFailure = false, quotaFailure = false, accounts = [account, account] } = {}) {
  const methods = [];
  let closed = false;
  const read = options => readSnapshot({
    connectNative: () => ({
      close: () => { closed = true; }, notify: () => {},
      async request(method, params) {
        methods.push(method);
        if (method === 'account/read') return accounts.shift();
        if (method === 'account/rateLimits/read') {
          if (quotaFailure) throw new Error('test timeout');
          return rate;
        }
        if (method === 'thread/list') {
          if (listFailure) throw new Error('test timeout');
          return { data: [{ id: 'fixture-thread', cwd: 'C:/Fixture', updatedAt: 100 }] };
        }
        if (method === 'thread/loaded/list' || method === 'thread/turns/list') return { data: [] };
        assert.equal(method, 'initialize');
        return {};
      },
    }),
    ...options,
  });
  return { read, methods, closed: () => closed };
}

test('a failed quota read preserves fresh account and thread activity and labels the failed RPC phase', async () => {
  const native = transport({ quotaFailure: true });
  const trace = [];
  const view = await native.read({ trace: event => trace.push(event) });
  assert.equal(view.rate, null);
  assert.equal(view.quotaAt, null);
  assert.equal(view.threads[0].availability, 'current');
  assert.ok(view.accountAt);
  assert.ok(view.refreshedAt);
  assert.equal(trace.find(event => event.stage === 'quota').result, 'failed');
  assert.equal(native.closed(), true);
});

test('a failed thread listing preserves the freshly verified quota and account', async () => {
  const native = transport({ listFailure: true });
  const view = await native.read();
  assert.equal(view.rate.fiveHours.used, 75);
  assert.equal(view.rate.ordinary, true);
  assert.ok(view.quotaAt);
  assert.ok(view.activityProblem);
  assert.equal(view.threads, undefined);
  assert.equal(native.methods.includes('thread/turns/list'), false);
});

test('an account switch invalidates quota and withholds scoped turn reads', async () => {
  const native = transport({ accounts: [account, { ...account, workspaceRouting: { chatgptAccountId: 'changed' } }] });
  const view = await native.read();
  assert.equal(view.scopeChanged, true);
  assert.equal(view.account, null);
  assert.equal(view.rate, null);
  assert.equal(native.methods.includes('thread/turns/list'), false);
});

test('Windows npm launcher is discovered without invoking a command shell', async () => {
  const { mkdir, mkdtemp, rm, writeFile } = await import('node:fs/promises');
  const { join, dirname } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { codexCommand } = await import('../src/native.mjs');
  const folder = await mkdtemp(join(tmpdir(), 'ccc-npm-discovery-'));
  try {
    const launcher = join(folder, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
    await mkdir(dirname(launcher), { recursive: true });
    await writeFile(launcher, '');
    assert.deepEqual(codexCommand('codex.exe', folder), ['codex.exe']);
    await writeFile(join(folder, 'codex.cmd'), '');
    assert.deepEqual(codexCommand('codex.exe', folder), [process.execPath, launcher]);
    await writeFile(join(folder, 'codex.exe'), '');
    assert.deepEqual(codexCommand('codex.exe', folder), [join(folder, 'codex.exe')]);
  } finally { await rm(folder, { recursive: true, force: true }); }
});
