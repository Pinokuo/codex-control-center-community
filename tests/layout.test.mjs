import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { appendProjects, defaults, moveProject, sortProjects } from '../src/public/layout.mjs';
import { settingsStore, validLayoutPatch } from '../src/settings.mjs';
import { editorUri } from '../src/vscode.mjs';

function project(id, props = {}) {
  return { id, name: id, status: 'completed', prefs: { priority: 'normal', hold: false },
    recovery: { readyForReview: false }, ...props };
}

test('the VS Code folder link preserves Windows paths and requests a separate window for closed folders', { skip: process.platform !== 'win32' }, () => {
  const uri = new URL(editorUri('C:\\Fixture\\Team #1 %'));
  assert.equal(uri.protocol, 'vscode:');
  assert.equal(uri.hostname, 'file');
  assert.equal(decodeURIComponent(uri.pathname), '/C:/Fixture/Team #1 %/');
  assert.equal(uri.hash, '');
  assert.equal(uri.search, '?windowId=_blank');
});

test('manual order survives filtered moves, hidden rows, renaming and new discovery', () => {
  const ids = ['A', 'hidden', 'B', 'C'];
  const order = moveProject(ids, 'C', 'A', 'after');
  assert.deepEqual(order, ['A', 'C', 'hidden', 'B']);
  assert.deepEqual(appendProjects(order, ['B', 'new']), ['A', 'C', 'hidden', 'B', 'new']);
  const cards = [project('B'), project('A', { name: 'Renamed' }), project('C'), project('hidden', { hidden: true })];
  assert.deepEqual(sortProjects(cards.filter(card => !card.hidden), { ...defaults, order }).map(card => card.id), ['A', 'C', 'B']);
  assert.deepEqual(sortProjects(cards, { ...defaults, order }).map(card => card.id), order);
  assert.deepEqual(ids, ['A', 'hidden', 'B', 'C']);
});

test('automatic sorts use stable manual ties and leave both order and recovery preferences intact', () => {
  const projects = [project('Z', { status: 'input' }), project('M', { status: 'error' }),
    project('C', { status: 'quota', updatedAt: 9, prefs: { priority: 'high', hold: false } }),
    project('B', { name: 'Equal', updatedAt: 10 }), project('A', { name: 'equal', updatedAt: 10 })];
  const order = ['B', 'A', 'C', 'M', 'Z'];
  const sorted = sort => sortProjects(projects, { ...defaults, sort, order }).map(card => card.id);
  assert.deepEqual(sorted('attention'), ['Z', 'M', 'C', 'B', 'A']);
  assert.deepEqual(sorted('status'), ['Z', 'B', 'A', 'C', 'M']);
  assert.deepEqual(sorted('activity'), ['B', 'A', 'C', 'M', 'Z']);
  assert.deepEqual(sorted('priority'), ['C', 'B', 'A', 'M', 'Z']);
  assert.deepEqual(sorted('alphabetical'), ['C', 'B', 'A', 'M', 'Z']);
  projects[0].reviewUpdate = projects[2].reviewUpdate = { id: 'update' };
  assert.deepEqual(sorted('unreviewed'), ['C', 'Z', 'B', 'A', 'M']);
  assert.deepEqual(sorted('manual'), order);
  assert.equal(projects[2].prefs.priority, 'high');
});

test('attention sort ranks Copilot work without Codex recovery metadata', () => {
  const cards = [project('finished'), project('copilot', { provider: 'copilot', recovery: null, status: 'running' }),
    project('review', { recovery: { readyForReview: true }, status: 'quota' })];
  assert.deepEqual(sortProjects(cards, { ...defaults, sort: 'attention' }).map(card => card.id), ['review', 'copilot', 'finished']);
});

test('layout and order survive settings reload independently of existing preferences', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'codex-layout-test-'));
  const file = join(directory, 'settings.json');
  try {
    const settings = settingsStore(file);
    assert.deepEqual((await settings.read()).layout, defaults);
    assert.equal(validLayoutPatch({ sort: 'attention', columns: '6', density: 'compact' }), true);
    for (const patch of [{ sort: ['manual'] }, { sort: '__proto__' }, { order: ['A'] }, { columns: '1' }, { density: 'dense' }]) {
      assert.equal(validLayoutPatch(patch), false);
    }
    await settings.update(value => {
      value.layout = { sort: 'activity', columns: '5', density: 'compact', order: ['A', 'B'] };
      value.names.A = 'Friendly';
      value.hidden.B = true;
    });
    const saved = await settingsStore(file).read();
    assert.deepEqual(saved.layout, { sort: 'activity', columns: '5', density: 'compact', order: ['A', 'B'] });
    assert.equal(saved.names.A, 'Friendly');
    assert.equal(saved.hidden.B, true);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
