import { spawn } from 'node:child_process';
import { realpath, stat } from 'node:fs/promises';
import { delimiter, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { projectKey } from './model.mjs';

const active = new Map();

export function editorUri(directory) {
  // VS Code focuses an exact open folder before applying the new-window flag.
  return 'vscode://file' + pathToFileURL(directory).pathname.replace(/\/$/, '') + '/?windowId=_blank';
}

async function editorExecutable() {
  const configured = process.env.CONTROL_CENTER_VSCODE;
  const programRoots = [process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Programs'),
    process.env.ProgramFiles, process.env['ProgramFiles(x86)']].filter(Boolean);
  const pathRoots = (process.env.PATH ?? '').split(delimiter).filter(Boolean);
  const candidates = configured ? [configured] : [
    ...programRoots.map(root => join(root, 'Microsoft VS Code', 'Code.exe')),
    ...pathRoots.flatMap(root => [join(root, 'Code.exe'), resolve(root, '..', 'Code.exe')]),
  ];
  for (const candidate of candidates) {
    if (await stat(candidate).then(info => info.isFile()).catch(() => false)) return realpath(candidate).catch(() => resolve(candidate));
  }
  return null;
}

function nativeOpen(executable, uri, env) {
  return new Promise(resolveResult => {
    const child = spawn(executable, ['--new-window', '--folder-uri', uri], { env, detached: true, stdio: 'ignore' });
    child.once('error', () => resolveResult(false));
    child.once('spawn', () => { child.unref(); resolveResult(true); });
  });
}

async function activate(directory) {
  const executable = await editorExecutable();
  if (!executable) return { activation: 'unavailable', diagnostic: 'VS Code executable not found. Set CONTROL_CENTER_VSCODE to its Code.exe path.' };
  const uri = pathToFileURL(directory).href;
  const env = { ...process.env };
  for (const name of ['ELECTRON_RUN_AS_NODE', 'ELECTRON_NO_ATTACH_CONSOLE', 'VSCODE_CLI', 'VSCODE_IPC_HOOK_CLI']) delete env[name];
  return await nativeOpen(executable, uri, env)
    ? { activation: 'requested' }
    : { activation: 'unavailable', diagnostic: 'Windows could not start the VS Code executable.' };
}

export function activateProject(directory) {
  const key = projectKey(directory);
  if (active.has(key)) return active.get(key);
  const job = activate(directory).finally(() => active.delete(key));
  active.set(key, job);
  return job;
}
