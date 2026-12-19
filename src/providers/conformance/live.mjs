import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { readTextFile, writeJsonAtomic } from '#core/fs.mjs';
import { CLI_ENTRY } from '#core/shell.mjs';
import { LOGIN_FILE_MAX_BYTES } from '#executor/constants.mjs';
import { probeSandbox } from '#executor/sandbox-probe.mjs';
import { buildGateConfig } from '#security/gate-settings.mjs';

import { accountCredential } from '../accounts.mjs';
import { checkLocalTools } from '../local/tools.mjs';
import { adapterRoleProblem } from '../roles.mjs';
import { check } from './launch.mjs';

/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Detector,ProviderAdapter} from '../types.d.ts' */
/** @import {Trial,Role} from './types.d.ts' */

/**
 * Use the review lending allowlist. Never point a disposable session at the
 * real orchestrator's config or allow the probe to replace its login.
 * @param {ModuleContext} ctx - Node
 * @param {ProviderAdapter} adapter - Provider under test
 * @param {string} root - Temporary root
 * @param {string|null} pinned - Selected account
 */
async function login(ctx, adapter, root, pinned) {
  const accounts = ctx.services.accounts;
  const picked = await accounts.pick(adapter.id, { pinned });
  if (!picked) {
    check(
      ['ollama', 'mlx'].includes(adapter.id),
      'Add an enabled account for this provider'
    );
    return null;
  }
  check(
    picked.authKind !== 'cli_login' || adapter.loginFiles.length > 0,
    'Select an API-key account. A global CLI login cannot be isolated for this check'
  );
  const account = await accountCredential(accounts, ctx.paths.home, picked);
  const home = join(root, 'scratch', 'account');
  await mkdir(home, { recursive: true });
  for (const name of adapter.loginFiles) {
    const text = await readTextFile(join(account.home, name), {
      maxBytes: LOGIN_FILE_MAX_BYTES,
    });
    if (text !== null) {
      await writeFile(join(home, name), text, { mode: 0o600 });
    }
  }
  return { ...account, home };
}

/**
 * @param {Role} role - Acceptance role
 * @param {string} id - Provider id
 * @param {{preferredModels:string[],model?:string|null}} settings - Provider defaults
 * @param {{provider:string,model:string|null}} target - Role defaults
 */
function modelFor(role, id, settings, target) {
  return (
    (role === 'job' ? settings.preferredModels[0] : null) ??
    (target.provider === id ? target.model : null) ??
    settings.model ??
    null
  );
}

/**
 * @param {ModuleContext} ctx - Node
 * @param {Trial} trial - Disposable target
 * @param {Detector} detector - Node detector
 * @param {Role} role - Acceptance role
 */
export async function configureLive(ctx, trial, detector, role) {
  const { adapter, opts } = trial;
  const id = adapter.id;
  check(
    !ctx.config.executor.agentUser,
    'Live acceptance needs a node without a separate agent launcher. Run offline here'
  );
  const all = await ctx.services.settings.getAll();
  const settings =
    all.providers[/** @type {keyof typeof all.providers} */ (id)];
  const current = role === 'orchestrator' && all.orchestrator.provider === id;
  const target = role === 'job' ? all.swarm : all.orchestrator;
  const model = modelFor(role, id, settings, target);
  const detected = await detector.detect(id, all.providers, { force: true });
  await checkLocalTools(detected, model);
  trial.mode = current ? all.orchestrator.mode : 'headless';
  const problem = adapterRoleProblem(
    adapter,
    {
      role: role === 'job' ? 'swarm' : 'orchestrator',
      mode: trial.mode,
      jobMode: 'rw',
      model,
      providers: all.providers,
    },
    detected
  );
  check(
    !problem,
    'Check provider enablement, mode and tool-calling model in providers ls'
  );
  check(detected.installed, 'Install the CLI and check the configured command');
  if (process.platform === 'linux') {
    const sandbox = await probeSandbox({ PATH: process.env.PATH ?? '' });
    check(
      sandbox.code === 0,
      'Enable Bubblewrap user namespaces and run vespiary doctor'
    );
  }
  const pinned = current ? all.orchestrator.account : null;
  const account = await login(ctx, adapter, opts.filesDir, pinned);
  trial.live = true;
  trial.home = ctx.paths.home;
  Object.assign(opts, {
    settings,
    model,
    account,
    detected,
    allProviders: all.providers,
    effort: target.provider === id ? target.effort : null,
  });
  if (id === 'claude' && all.security.gate.enabled) {
    await gate(ctx, trial, role);
  }
}

/**
 * @param {ModuleContext} ctx - Node
 * @param {Trial} trial - Disposable launch
 * @param {Role} role - Gate scope
 */
async function gate(ctx, { opts }, role) {
  const file = join(opts.filesDir, 'gate.json');
  const config = await buildGateConfig(ctx);
  await writeJsonAtomic(file, {
    ...config,
    auditLog: join(opts.filesDir, 'scratch', 'audit.log'),
  });
  opts.gateCommand = [
    process.execPath,
    CLI_ENTRY,
    'gate',
    '--scope',
    role,
    '--config',
    file,
  ];
}
