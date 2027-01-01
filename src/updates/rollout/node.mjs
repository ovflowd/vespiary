import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { z } from 'zod';

import { smokeLease } from '#cluster/lease-routes.mjs';
import { getRemoteQueue } from '#cluster/queue.mjs';
import { writeFileAtomic } from '#core/atomic-write.mjs';
import { conflict } from '#core/errors.mjs';
import { pathExistsSync } from '#core/file-entry.mjs';
import { readJson } from '#core/fs.mjs';
import { currentUserName, runCommand } from '#core/process.mjs';
import { cutText } from '#core/text.mjs';
import { VERSION } from '#core/version.mjs';

import {
  KV_NAMESPACE,
  SUPERVISOR,
  SYSTEM_UPDATE_FILES,
  SYSTEM_UPDATE_UNIT,
} from '../constants.mjs';
import { RELEASE } from '../package-release.mjs';
import { HELPER_PROTOCOL } from '../system-helper.mjs';
import {
  helperChecksProvenance,
  installCommand,
  requestPath,
} from '../system-updates.mjs';

/** @import {rolloutReport} from '../schemas.mjs' */
/** @import {ModuleContext} from '#src/types.d.ts' */
const command = z.strictObject({
  id: z.uuid(),
  from: z.string().max(64),
  version: z.string().max(64).regex(RELEASE),
});
/** @typedef {z.infer<typeof command>} ReleaseCommand */
/** @typedef {z.infer<typeof rolloutReport>} ReleaseReport */

/** Identifies the deployment before accepting work.
 * @param {string} [helper] - The root helper's package module
 * @returns {ReleaseReport['channel']} Supported installer
 */
export const channel = (helper = SYSTEM_UPDATE_FILES.packageRelease) => {
  if (
    process.env.CODER_AGENT_TOKEN ||
    process.env.CODER_WORKSPACE_NAME ||
    pathExistsSync('/etc/systemd/system/coder-agent.service')
  ) {
    return 'coder';
  }
  if (process.env.VESPIARY_SUPERVISED && process.send) {
    return 'docker';
  }
  return pathExistsSync(helper) ? 'systemd' : 'unavailable';
};

/**
 * @param {string} path - A file
 * @returns {Promise<string>} Its text
 */
const readText = path => readFile(path, 'utf8');

/**
 * Refuses an installer that would not check the release's build provenance.
 * An update leaves the root helper and the container image as they were.
 * @param {ModuleContext} ctx - Node
 * @param {ReleaseReport['channel']} kind - Installer
 * @param {string} [helper] - The root helper's package module
 */
const assertChecksProvenance = async (ctx, kind, helper) => {
  if (kind === 'docker') {
    if (process.env.VESPIARY_SUPERVISED !== SUPERVISOR) {
      throw conflict(
        'This image does not check build provenance: pull a newer image'
      );
    }
    return;
  }
  const checks = await helperChecksProvenance({ readText }, helper);
  if (!checks) {
    const install = installCommand(currentUserName(), ctx.paths.home);
    throw conflict(
      `The system update helper does not check build provenance: run \`${install}\` on this node, then update again`
    );
  }
};

/**
 * Checks the running package through the node's own CLI and transport.
 * @param {ModuleContext} ctx - Node
 */
const health = async ctx => {
  const client = getRemoteQueue(ctx);
  const doctor = await runCommand(
    process.execPath,
    [
      join(import.meta.dirname, '../../../bin/vespiary.mjs'),
      'doctor',
      '--json',
      '--home',
      ctx.paths.home,
      '--config',
      ctx.config.configFile,
    ],
    { env: process.env, timeoutMs: 90000 }
  );
  if (doctor.code !== 0) {
    throw conflict('vespiary doctor failed');
  }
  if (!client) {
    await smokeLease(ctx, ctx.nodeId);
    return;
  }
  if (client.tunnel && !client.tunnel.connected()) {
    throw conflict('Tunnel disconnected');
  }
  const result = await client.smokeLease();
  if (!result.smoke) {
    throw conflict('Smoke lease failed');
  }
};

/**
 * Hands a fixed release to the local supervisor only once, across restarts.
 * @param {ModuleContext} ctx - Node
 * @param {ReleaseCommand} task - Bound command
 * @param {string} path - Request
 * @param {string} [helper] - The root helper's package module
 */
const dispatch = async (ctx, task, path, helper) => {
  if (task.from !== VERSION) {
    throw conflict('Running version changed since preview');
  }
  const kind = channel(helper);
  if (kind === 'coder' || kind === 'unavailable') {
    throw conflict('No local release channel');
  }
  await assertChecksProvenance(ctx, kind, helper);
  const request = {
    id: task.id,
    vespiary: task.version,
    version: HELPER_PROTOCOL,
  };
  await writeFileAtomic(path, JSON.stringify(request), { mode: 0o600 });
  await ctx.services.kv.set(KV_NAMESPACE, 'dispatched', task.id);
  if (kind === 'docker') {
    process.send?.('release');
    return;
  }
  const result = await runCommand(
    'systemctl',
    ['start', '--no-block', SYSTEM_UPDATE_UNIT],
    { timeoutMs: 15000 }
  );
  if (result.code !== 0) {
    throw conflict('Cannot start system update helper');
  }
};

/**
 * @param {string} file - Supervisor result
 * @param {boolean} changing - Install requested
 * @returns {Promise<{id?: string, ok?: boolean, rolledBack?: boolean, error?:
 * string} | null>}
 * The saved supervisor outcome, or null when no change is in progress.
 */
const supervisorResult = async (file, changing) =>
  changing ? readJson(file, null) : null;

/**
 * Reports success only after the watchdog has committed the installation.
 * @param {ModuleContext} ctx - Node
 * @param {ReleaseCommand} task - Current attempt
 * @param {string} [helper] - The root helper's package module
 * @returns {Promise<ReleaseReport>} Progress
 */
const perform = async (ctx, task, helper) => {
  const base = { channel: channel(helper), version: VERSION, id: task.id };
  const path = requestPath(ctx.paths.home);
  const sent = await ctx.services.kv.get(KV_NAMESPACE, 'dispatched');
  const changing = task.version !== task.from;
  if (changing && sent !== task.id) {
    await dispatch(ctx, task, path, helper);
    return { ...base, state: 'installing' };
  }
  const file =
    base.channel === 'docker' ? `${path}.result` : SYSTEM_UPDATE_FILES.result;
  const result = await supervisorResult(file, changing);
  if (result?.id === task.id) {
    if (result.rolledBack && VERSION === task.from) {
      await health(ctx);
      return { ...base, state: 'rolled-back', detail: result.error };
    }
    if (!result.ok || VERSION !== task.version) {
      return {
        ...base,
        state: 'failed',
        detail: result.error || 'Version mismatch',
      };
    }
    return { ...base, state: 'healthy' };
  }
  if (VERSION !== task.version) {
    return { ...base, state: 'installing' };
  }
  try {
    await health(ctx);
  } catch (error) {
    if (!changing) {
      throw error;
    }
    await writeFileAtomic(`${path}.${task.id}.failed`, '', { mode: 0o600 });
    return { ...base, state: 'checking', detail: cutText(String(error), 500) };
  }
  if (!changing) {
    return { ...base, state: 'healthy' };
  }
  await writeFileAtomic(`${path}.${task.id}.ok`, '', { mode: 0o600 });
  return { ...base, state: 'checking' };
};

/**
 * Converts local failures into terminal reports for the primary.
 * @param {ModuleContext} ctx - Node
 * @param {unknown} input - Command from the primary
 * @param {string} [helper] - The root helper's package module
 * @returns {Promise<ReleaseReport>} Status
 */
export const runRelease = async (ctx, input, helper) => {
  const task = command.parse(input);
  try {
    return await perform(ctx, task, helper);
  } catch (error) {
    return {
      channel: channel(helper),
      version: VERSION,
      id: task.id,
      state: 'failed',
      detail: cutText(String(error), 500),
    };
  }
};
