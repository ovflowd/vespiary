import { mkdtempDisposable, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { z } from 'zod';

import { runCommand } from '#core/process.mjs';

import { buildGrokCli } from './cli.mjs';
import { parseGrokLine } from './parser.mjs';

/** @import {ObservedWindow} from '../types.d.ts' */

const plan = z.object({
  kind: z
    .string()
    .regex(/^[a-z][a-z0-9_]{0,39}$/)
    .default('session'),
  usedPercent: z.number().min(0).max(1000),
  resetsAt: z.number().int().positive(),
  windowMinutes: z.number().int().positive().nullable().default(null),
});

/**
 * Read only percentage windows. Session token counts cannot tell us a plan limit.
 * @param {Record<string,string>} env - Account paths
 * @param {string} [command] - Grok Build binary
 * @returns {Promise<ObservedWindow[]>} Empty for unsupported plans
 */
export const grokWindows = async (env, command = 'grok') => {
  if (!env.GROK_HOME) {
    return [];
  }
  const result = await runCommand(command, ['usage', '--json'], {
    env: { PATH: process.env.PATH, HOME: env.HOME, GROK_HOME: env.GROK_HOME },
    cwd: env.GROK_HOME,
    timeoutMs: 5000,
  });
  if (result.code !== 0) {
    return [];
  }
  try {
    const raw = JSON.parse(result.stdout);
    const windows = z.array(plan).parse(raw.windows ?? [raw]);
    return windows.map(w => ({
      ...w,
      resetsAt: w.resetsAt < 1e12 ? w.resetsAt * 1000 : w.resetsAt,
      observedAt: Date.now(),
    }));
  } catch {
    return [];
  }
};

/**
 * Exercise the file prompt and stream in an empty directory without inheriting
 * daemon credentials, MCP tools or repository settings.
 * @param {NodeJS.ProcessEnv} env - Doctor's environment
 * @param {string} [command] - Local CLI
 * @returns {Promise<'success'|'auth'|'limit'|'failed'>} Probe verdict
 */
export const probeGrok = async (env, command = 'grok') => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'grok-probe-'));
  const file = join(dir.path, 'prompt.md');
  await writeFile(file, 'Reply with OK without using any tools.', {
    mode: 0o600,
  });
  const run = buildGrokCli(
    {
      cwd: dir.path,
      promptFile: file,
      mode: 'ro',
      settings: {
        command,
        env: {},
        extraArgs: ['--max-turns', '1', '--tools', ''],
      },
      account: {
        id: 'probe',
        authKind: 'api_key',
        home: dir.path,
        secret: env.XAI_API_KEY ?? null,
      },
    },
    'exec'
  );
  const result = await runCommand(run.command, run.args, {
    cwd: dir.path,
    env: {
      PATH: env.PATH,
      HOME: dir.path,
      ...run.env,
    },
    timeoutMs: 10000,
  });
  const events = result.stdout.split('\n').map(parseGrokLine);
  const error =
    events.find(event => event?.type === 'error')?.message ?? result.stderr;
  if (/not signed in|unauthorized|invalid api key/i.test(error)) {
    return 'auth';
  }
  if (/usage limit|quota exceeded|rate limit/i.test(error)) {
    return 'limit';
  }
  return result.code === 0 &&
    events.some(event => event?.type === 'result' && !event.isError) &&
    !events.some(event => event?.type === 'error')
    ? 'success'
    : 'failed';
};
