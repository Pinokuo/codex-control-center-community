import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { copilotAgentEvents, copilotAgentStatus, copilotJournal, copilotMonitor } from '../src/copilot.mjs';
import { groupThreads } from '../src/model.mjs';
import { settingsStore } from '../src/settings.mjs';

const id = '00000000-0000-4000-8000-000000000051';
const agent = { extensionId: { value: 'GitHub.copilot-chat' } };
const base = { kind: 0, v: { sessionId: id, requests: [] } };
const row = { agent, timestamp: 1000, modelState: { value: 1, completedAt: 2000 }, response: ['private-body'] };
const journal = (...entries) => [base, ...entries].map(entry => JSON.stringify(entry)).join('\n') + '\n';

test('Copilot journal checks provenance, selects the last request and only returns recorded terminal evidence', () => {
  const records = journal({ kind: 2, k: ['requests'], v: [row] });
  assert.deepEqual(copilotJournal(records, true), { id, name: 'Copilot conversation', status: 'completed', at: 2000 });
  assert.equal(copilotJournal(records + 'malformed', true), null);
  assert.equal(copilotJournal(journal({ kind: 2, k: ['requests'], v: [{ ...row, agent: null }] }), true), null);
  assert.equal(copilotJournal(journal({ kind: 2, k: ['requests'], v: [row, { agent }] }), true).status, 'unknown');
  assert.equal(copilotJournal(journal({ kind: 2, k: ['requests'], v: [{ ...row, modelState: { value: 4 } }] }), true).status, 'unknown');
  assert.equal(copilotJournal(records + JSON.stringify({ kind: 1, k: ['requests', 0, 'result'], v: { errorDetails: { message: 'private' } } }), true).status, 'error');
  assert.equal(copilotJournal(JSON.stringify({ sessionId: id, requests: [{ ...row, isCanceled: true }] }), false).status, 'interrupted');
  assert.equal(copilotJournal(JSON.stringify({ sessionId: id, requests: [{ ...row, result: { errorDetails: { code: 'canceled' } } }] }), false).status, 'interrupted');
});

test('Copilot usage projects recorded credit and token fields and separates quota from incomplete snapshots', () => {
  const history = request => journal({ kind: 2, k: ['requests'], v: [request] });
  const interruptedSnapshot = copilotJournal(history({ ...row, modelState: { value: 2 } }), true);
  assert.equal(interruptedSnapshot.status, 'unknown');
  const exhausted = copilotJournal(history({ ...row, result: { errorDetails: { isQuotaExceeded: true } },
    sessionCopilotCredits: 1.25, sessionCopilotCreditsStatus: 'partial', copilotCredits: .25,
    promptTokens: 1000, completionTokens: 0 }), true);
  assert.equal(exhausted.status, 'quota');
  assert.deepEqual(exhausted.usage, { sessionCopilotCredits: 1.25, sessionCopilotCreditsStatus: 'partial',
    copilotCredits: .25, promptTokens: 1000, completionTokens: 0 });
});

test('a saved Copilot model establishes draft provenance without inferring an outcome', () => {
  const model = { identifier: 'copilot/model', metadata: { vendor: 'copilot' } };
  const selection = { kind: 1, k: ['inputState', 'selectedModel'], v: model };
  assert.equal(copilotJournal(journal(selection), true).status, 'unknown');
  assert.equal(copilotJournal(journal(selection), true).draft, true);
  assert.equal(copilotJournal(journal({ ...selection, v: { ...model, metadata: { vendor: 'other' } } }), true), null);
  assert.equal(copilotJournal(journal(selection,
    { kind: 2, k: ['requests'], v: [{ agent: { extensionId: { value: 'another.provider' } } }] }), true), null);
});

test('local workspace and profile discovery stays namespaced through restart and provider failure', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ccc-copilot-'));
  try {
    const cwd = join(root, 'project');
    const workspace = join(root, 'profiles', 'example', 'workspaceStorage', 'workspace');
    await mkdir(join(workspace, 'chatSessions'), { recursive: true });
    await mkdir(cwd);
    await writeFile(join(workspace, 'workspace.json'), JSON.stringify({ folder: pathToFileURL(cwd).href }));
    await writeFile(join(workspace, 'chatSessions', id + '.jsonl'), journal({ kind: 2, k: ['requests'], v: [row] }));
    const monitor = copilotMonitor([root], null);
    await monitor.refresh(true);
    const [chat] = monitor.view().threads;
    assert.equal(chat.recordedStatus, 'completed');
    assert.equal(chat.availability, 'unknown');
    assert.equal(chat.cwd, cwd);
    const missing = copilotMonitor([join(root, 'absent')], null);
    await missing.refresh(true);
    assert.equal(missing.view().status, 'empty');
    const restarted = copilotMonitor([root], null);
    await restarted.refresh(true);
    assert.equal(restarted.view().threads[0].id, chat.id);
    const store = settingsStore(join(root, 'settings.json'));
    const codexKey = cwd.toLowerCase();
    const copilotKey = 'copilot:' + codexKey;
    await store.update(settings => {
      settings.names[copilotKey] = 'Custom Copilot name';
      settings.groups[chat.id] = codexKey;
      settings.hidden[copilotKey] = true;
      settings.layout.order = [copilotKey, codexKey];
    });
    const prefs = await store.read();
    const [codex, copilot] = groupThreads([{ id: chat.nativeId, cwd }, chat], prefs);
    assert.equal(codex.id, codexKey);
    assert.equal(copilot.id, copilotKey);
    assert.equal(copilot.name, 'Custom Copilot name');
    assert.deepEqual(prefs.layout.order, [copilotKey, codexKey]);
    assert.equal(prefs.hidden[copilotKey], true);
    await writeFile(join(root, 'workspaceStorage'), 'not a directory');
    await monitor.refresh(true);
    assert.equal(monitor.view().status, 'stale');
    assert.equal(monitor.view().threads[0].id, chat.id);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Copilot agent-host status requires explicit progress, input or a terminal outcome', () => {
  const now = 1796360000000;
  const row = (type, offset = 0, data = {}) => ({ type, timestamp: new Date(now + offset).toISOString(), data });
  const events = (...rows) => copilotAgentEvents(rows.map(item => JSON.stringify(item)).join('\n'));
  const start = row('assistant.turn_start');
  const pending = row('permission.requested', 1, { requestId: 'confirmation', promptRequest: { kind: 'shell' } });
  const resolved = row('permission.completed', 2, { requestId: 'confirmation' });
  assert.equal(events(row('user.message')).status, 'unknown');
  assert.equal(events(start, row('assistant.turn_end', 1)).status, 'running');
  assert.equal(events(start, row('permission.requested', 1, { requestId: 'automatic' })).status, 'running');
  const recorded = events(start, pending);
  assert.equal(copilotAgentStatus(recorded, now + 5).status, 'input');
  assert.equal(copilotAgentStatus(recorded, now + 121_000).status, 'unknown');
  assert.equal(events(start, pending, resolved, row('tool.execution_complete', 3)).status, 'running');
  assert.equal(copilotAgentStatus(events(start), now + 121_000).stale, true);
  assert.equal(copilotAgentStatus(events(start, row('assistant.message', 120_999)), now + 121_000).stale, false);
  assert.equal(events(start, pending, row('session.task_complete', 4)).status, 'completed');
  assert.equal(events(start, row('session.shutdown', 4)).status, 'unknown');
  assert.equal(events(start, row('abort', 4)).status, 'interrupted');
  assert.equal(events(start, row('session.idle', 4, { aborted: true })).status, 'interrupted');
  assert.equal(events(start, row('session.error', 4, { errorType: 'quota' })).status, 'quota');
  assert.equal(events(start, row('session.error', 4, { errorType: 'quota' }), row('session.idle', 5)).status, 'quota');
  assert.equal(events(start, row('session.error', 4, { errorType: 'billing' })).status, 'billing');
});

test('agent-host discovery verifies workspace and producer, reads a bounded tail, and never gives Copilot Codex account scope', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ccc-agent-host-'));
  try {
    const session = join(root, id);
    await mkdir(session);
    const cwd = join(root, 'workspace');
    const metadata = join(session, 'workspace.yaml');
    const workspace = 'id: ' + id + '\ncwd: ' + cwd + '\nhost_type: github\nclient_name: ';
    const now = new Date().toISOString();
    const start = { type: 'session.start', timestamp: now, data: { sessionId: id, context: { cwd } } };
    const noOutcome = { type: 'assistant.turn_end', timestamp: now, data: { private: 'private-body' } };
    const progress = { type: 'tool.execution_complete', timestamp: now };
    await writeFile(metadata, workspace + 'vscode-agent-host');
    const journal = join(session, 'events.jsonl');
    const content = [start, { payload: 'x'.repeat(4 * 1024 * 1024 + 128) }, noOutcome, progress]
      .map(row => JSON.stringify(row)).join('\n') + '\n{"incomplete":';
    await writeFile(journal, content);
    const monitor = copilotMonitor([], root);
    await monitor.refresh(true);
    const [thread] = monitor.view().threads;
    assert.equal(thread.cwd, cwd);
    assert.equal(thread.availability, 'unknown');
    assert.equal(thread.agentRecord.status, 'running');
    assert.doesNotMatch(JSON.stringify(thread), /private-body/);
    await writeFile(metadata, workspace + 'github/cli');
    await monitor.refresh(true);
    assert.equal(monitor.view().status, 'empty');
  } finally { await rm(root, { recursive: true, force: true }); }
});
