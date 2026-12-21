import { minimalEnv } from '#core/process.mjs';

import { SETUP_ENV } from './constants.mjs';

/** Prepare configured checks and a continuation of the original provider invocation.
 * @param {string[][]} commands - Project checks
 * @param {string[]} continuation - Provider continuation template
 * @param {NodeJS.ProcessEnv} env - Executor environment
 * @param {string} root - Trusted worktree root */
export function gateSpec(commands, continuation, env, root) {
  return {
    commands,
    root,
    resumeArgs: continuation,
    env: [...Object.keys(minimalEnv(env)), ...SETUP_ENV, 'HOME'],
  };
}

/** Avoid treating a session identifier as a command-line option.
 * @param {string[]} args - Provider continuation template
 * @param {string|null} session - Provider session identifier */
export function resumeArgs(args, session) {
  if (
    !session ||
    !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,199}$/.test(session) ||
    !args.some(arg => arg.includes('VESPIARY_RESUME_SESSION'))
  ) {
    return null;
  }
  return args.map(arg => arg.replace('VESPIARY_RESUME_SESSION', session));
}
