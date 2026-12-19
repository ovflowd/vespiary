import { mkdtempDisposable, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { PROVIDER_IDS } from '#config/constants.mjs';
import { MINUTE_MS } from '#core/constants.mjs';
import { minimalEnv, runCommand } from '#core/process.mjs';
import { accountCredential } from '#providers/accounts.mjs';
import { writeInvocationFiles } from '#providers/invocation-files.mjs';
import { getProvider } from '#providers/registry.mjs';

/** @import { ExecutorRuntime } from './types.d.ts' */

/** @type {WeakMap<ExecutorRuntime,Map<string,number>>} */
const probes = new WeakMap();

/**
 * Exercise the selected credential without exposing a project or MCP token.
 * @param {ExecutorRuntime} runtime - Node environment
 * @param {typeof PROVIDER_IDS[number]} id - Provider
 * @param {string|null} pin - Requested credential
 */
const probe = async (runtime, id, pin) => {
  const { settings, accounts } = runtime.ctx.services;
  const providers = await settings.get('providers');
  if (!providers[id].enabled) {
    return;
  }
  const free = await accounts.candidates(id);
  const selected = free.find(a => !pin || a.id === pin);
  if (!selected) {
    const configured = await accounts.list({ provider: id });
    if (pin || configured.length) {
      return;
    }
  }
  const { detected } = await runtime.detector.status(id, providers, {
    accounts: selected ? [selected] : [],
    selectedOnly: true,
    home: runtime.paths.home,
    force: true,
  });
  if (!detected.installed || detected.authenticated === false) {
    return;
  }
  let account = null;
  if (selected) {
    account = await accountCredential(accounts, runtime.paths.home, selected);
  }
  await using dir = await mkdtempDisposable(join(tmpdir(), 'verification-'));
  const promptFile = join(dir.path, 'prompt.md');
  const prompt = 'Reply with OK without using any tools.';
  await writeFile(promptFile, prompt);
  const run = getProvider(id).buildExec({
    cwd: dir.path,
    filesDir: dir.path,
    promptFile,
    resultFile: join(dir.path, 'result.md'),
    settings: providers[id],
    allProviders: providers,
    account,
    detected,
    mode: 'ro',
  });
  await writeInvocationFiles(run.files);
  const result = await runCommand(run.command, run.args, {
    cwd: dir.path,
    timeoutMs: 10000,
    env: { ...minimalEnv(process.env), ...providers[id].env, ...run.env },
    input: run.stdin === 'prompt' ? prompt : undefined,
  });
  const events = result.stdout
    .split('\n')
    .map(getProvider(run.parser).parseOutputLine);
  if (result.code === 0 && success(events)) {
    await restore(runtime, id, selected);
  }
};

/**
 * @param {ExecutorRuntime} runtime - Node environment
 * @param {string} id - Provider
 * @param {import('#services/types.d.ts').Account|undefined} selected - Probed account
 */
const restore = async (runtime, id, selected) => {
  const { accounts } = runtime.ctx.services;
  if (selected) {
    const current = await accounts.get(selected.id);
    if (current.secret.fingerprint !== selected.secret.fingerprint) {
      return;
    }
  }
  await accounts.verifyRun(id, selected?.id ?? null, true);
};

/**
 * A node's login belongs to that node. Probe only after a lease poll finds waiting work.
 * @param {ExecutorRuntime} runtime - Node environment
 * @param {Map<string,{id:string,pin:string|null}>} due - Credentials needed by waiting jobs
 */
export const probeWaiting = async (runtime, due) => {
  const last = probes.get(runtime) ?? new Map();
  probes.set(runtime, last);
  for (const [key, { id, pin }] of due) {
    const now = runtime.ctx.clock.now();
    const provider = PROVIDER_IDS.find(name => name === id);
    if (!provider || now < (last.get(key) ?? 0)) {
      continue;
    }
    last.set(key, now + 15 * MINUTE_MS);
    await probe(runtime, provider, pin).catch(error =>
      runtime.log.warn({ err: error }, 'verification probe failed')
    );
  }
};

/** @param {(import('#providers/types.d.ts').ProviderEvent|null)[]} events - Parsed response */
const success = events =>
  events.some(
    e => e?.type === 'result' || (e?.type === 'text' && e.text?.trim() === 'OK')
  ) && !events.some(e => e?.type === 'error' || e?.isError);
