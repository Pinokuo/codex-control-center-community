import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';

let pending = Promise.resolve();
const exec = promisify(execFile);

async function windowHelper(script, vars, timeout) {
  const source = await readFile(new URL(script, import.meta.url), 'utf8');
  const encoded = Buffer.from(source, 'utf16le').toString('base64');
  const { stdout } = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
    windowsHide: true, timeout, env: { ...process.env, ...vars },
  });
  return JSON.parse(stdout);
}

export async function focusWorkspace(directory) {
  if (process.platform !== 'win32') return { focused: false };
  try {
    return await windowHelper('./workspace-focus.ps1', { CCC_WORKSPACE_DIRECTORY: directory }, 4000);
  } catch {
    return { focused: false, reason: 'Windows focus helper unavailable' };
  }
}

export function arrangeWorkspace(directory, layout, display) {
  const job = pending.then(async () => {
    if (process.platform !== 'win32') return { arranged: false, reason: 'Arrangement requires Windows.' };
    try {
      return await windowHelper('./workspace-arrange.ps1', { CCC_WORKSPACE_DIRECTORY: directory,
        CCC_WORKSPACE_SIDE: layout.side, CCC_WORKSPACE_PERCENT: String(layout.percent),
        CCC_WORKSPACE_DISPLAY: JSON.stringify(display) }, 12_000);
    } catch (error) {
      return { arranged: false, reason: error.killed
        ? 'the Windows positioning helper timed out. Wait for the target VS Code window to open and try again'
        : 'the Windows positioning helper could not run. Check whether Windows PowerShell is available' };
    }
  });
  pending = job.catch(() => {});
  return job;
}
