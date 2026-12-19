import { mkdtempDisposable, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { PROVIDER_IDS } from '#config/constants.mjs';
import { MINUTE_MS } from '#core/constants.mjs';
import { minimalEnv, runCommand } from '#core/process.mjs';

import { accountCredential } from './accounts.mjs';
import { writeInvocationFiles } from './invocation-files.mjs';
import { getProvider } from './registry.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { Detector } from './types.d.ts' */
/** @typedef {{ ctx: ModuleContext, detector: Detector, getProvider?: typeof getProvider }} ProbeContext */

/** @type {WeakMap<ModuleContext,Map<string,number>>} */
const probes = new WeakMap();

/**
 * Exercise the selected credential without exposing a project or MCP token.
 * @param {ProbeContext} runtime - Node environment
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
    home: runtime.ctx.paths.home,
    force: true,
  });
  if (!detected.installed || detected.authenticated === false) {
    return;
  }
  let account = null;
  if (selected) {
    account = await accountCredential(
      accounts,
      runtime.ctx.paths.home,
      selected
    );
  }
  await using dir = await mkdtempDisposable(join(tmpdir(), 'verification-'));
  const promptFile = join(dir.path, 'prompt.md');
  const prompt = 'Reply with OK without using any tools.';
  await writeFile(promptFile, prompt);
  const run = (runtime.getProvider ?? getProvider)(id).buildExec({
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
 * @param {ProbeContext} runtime - Node environment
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
 * Throttle failed probes per credential while queued work or a quota reset waits.
 * @param {ProbeContext} runtime - Node environment
 * @param {string} id - Provider
 * @param {string|null} pin - Requested credential
 */
export const probeCredential = async (runtime, id, pin) => {
  const { ctx } = runtime;
  const last = probes.get(ctx) ?? new Map();
  probes.set(ctx, last);
  const key = JSON.stringify([id, pin]);
  const now = ctx.clock.now();
  const provider = PROVIDER_IDS.find(name => name === id);
  if (!provider || now < (last.get(key) ?? 0)) {
    return;
  }
  last.set(key, now + 15 * MINUTE_MS);
  await probe(runtime, provider, pin).catch(error =>
    ctx.log.warn({ err: error }, 'verification probe failed')
  );
};

/** @param {(import('#providers/types.d.ts').ProviderEvent|null)[]} events - Parsed response */
const success = events =>
  events.some(
    e => e?.type === 'result' || (e?.type === 'text' && e.text?.trim() === 'OK')
  ) && !events.some(e => e?.type === 'error' || e?.isError);
