import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { monthlyAllowance } from './copilot-quota.mjs';

const data = new URL('../data/', import.meta.url);
const binding = new URL('copilot-quota.json', data);
const loginHash = login => createHash('sha256').update('github.com:' + login.toLowerCase()).digest('hex');
const tokenVariables = new Set(['COPILOT_GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN']);
for (const name of Object.keys(process.env)) {
  if (tokenVariables.has(name.toUpperCase()) || /^(OTEL_|COPILOT_OTEL_)/i.test(name)) delete process.env[name];
}
process.env.OTEL_SDK_DISABLED = 'true';

async function accountQuota(expected) {
  let sdk;
  try { sdk = await import('@microsoft/copilot-sdk'); } catch { return { status: 'sdk-unavailable' }; }
  const client = new sdk.CopilotClient({ mode: 'empty', github: { useLoggedInUser: true },
    observability: { logLevel: 'none' }, runtime: sdk.RuntimeConnection.forSpawnedStdio({ baseDirectory: fileURLToPath(new URL('copilot-sdk/', data)) }) });
  async function matches() {
    const auth = await client.getAuthStatus();
    return auth.isAuthenticated === true && auth.authType === 'gh-cli' && typeof auth.login === 'string' && loginHash(auth.login) === expected;
  }
  try {
    await client.start();
    if (!await matches()) return { status: 'account-mismatch' };
    const reply = await client.rpc.account.getQuota({});
    if (!await matches()) return { status: 'account-mismatch' };
    const quota = monthlyAllowance(reply.quotaSnapshots);
    return quota ? { status: 'available', ...quota } : { status: 'quota-unavailable' };
  } finally { await client.stop(); }
}

async function readBinding() {
  try {
    const { account } = JSON.parse(await readFile(binding, 'utf8'));
    return typeof account === 'string' && /^[a-f0-9]{64}$/.test(account) ? account : null;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function bind() {
  const input = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const login = (await input.question('GitHub login selected for Copilot in VS Code: ')).trim();
    if (!/^[a-z0-9][a-z0-9-]{0,38}$/i.test(login)) throw new Error('Invalid GitHub login.');
    const account = loginHash(login);
    const quota = await accountQuota(account);
    if (quota.status !== 'available') { console.log('Copilot quota could not be verified (' + quota.status + ').'); return; }
    console.log(quota.unlimited ? 'SDK reports unlimited monthly allowance.' : 'SDK reports ' + quota.used + '% used' +
      (quota.resetsAt ? ', resetting ' + new Date(quota.resetsAt).toISOString() : '') + '.');
    if ((await input.question('Does this agree with the VS Code Copilot status panel? Type yes to save: ')).trim().toLowerCase() !== 'yes') return;
    await mkdir(data, { recursive: true });
    const temp = new URL('copilot-quota.' + randomUUID() + '.tmp', data);
    try { await writeFile(temp, JSON.stringify({ account }) + '\n', { flag: 'wx' }); await rename(temp, binding); }
    finally { await unlink(temp).catch(() => {}); }
    console.log('Verified Copilot account saved locally. Refresh Control Center.');
  } finally { input.close(); }
}

try {
  if (process.argv[2] === '--read') {
    const account = await readBinding();
    console.log(JSON.stringify(account ? await accountQuota(account) : { status: 'unconfigured' }));
  } else if (process.argv[2] === '--bind') await bind();
} catch {
  if (process.argv[2] === '--read') console.log(JSON.stringify({ status: 'unavailable' }));
  else { console.error('Copilot verification did not complete. Check the existing GitHub CLI sign-in and SDK installation.'); process.exitCode = 1; }
}
