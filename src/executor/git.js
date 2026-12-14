import { VespiaryError } from "../core/errors.js";
import { commandFailure, runCommand } from "../core/process.js";

/** Variables git itself needs for authenticated pushes and fetches; kept when the rest of the env is reduced. */
export const GIT_AUTH_ENV = ["SSH_AUTH_SOCK", "GIT_SSH_COMMAND", "GIT_SSH", "GIT_ASKPASS", "SSH_ASKPASS"];

/**
 * The environment git runs with: the caller's, minus every `GIT_*` variable (an inherited GIT_DIR or
 * GIT_COMMON_DIR makes git write into the wrong repository, the incident the legacy guards were written for) except
 * the ones that only choose how to authenticate, and never prompting for credentials.
 * @param {Record<string, string | undefined>} env
 * @returns {Record<string, string>}
 */
export function gitEnv(env) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const [name, value] of Object.entries(env)) {
    if (value !== undefined && (!name.startsWith("GIT_") || GIT_AUTH_ENV.includes(name))) out[name] = value;
  }
  out.GIT_TERMINAL_PROMPT = "0";
  return out;
}

/**
 * git configuration passed through the environment (`GIT_CONFIG_COUNT`, `GIT_CONFIG_KEY_<n>`, `GIT_CONFIG_VALUE_<n>`),
 * for git commands run by a process we do not control the arguments of.
 * @param {[string, string][]} pairs
 * @returns {Record<string, string>}
 */
export function gitConfigEnv(pairs) {
  if (pairs.length === 0) return {};
  /** @type {Record<string, string>} */
  const out = { GIT_CONFIG_COUNT: String(pairs.length) };
  for (const [index, [key, value]] of pairs.entries()) {
    out[`GIT_CONFIG_KEY_${index}`] = key;
    out[`GIT_CONFIG_VALUE_${index}`] = value;
  }
  return out;
}

/**
 * @typedef {object} GitOptions
 * @property {string} [cwd]
 * @property {Record<string, string>} env
 * @property {number} [timeoutMs]
 */

/**
 * Runs git with an argument array. Throws E_INTERNAL (with git's stderr) on a non-zero exit.
 * @param {string[]} args
 * @param {GitOptions} options
 * @returns {Promise<string>} stdout
 */
export async function git(args, options) {
  const result = await runCommand("git", args, {
    cwd: options.cwd,
    env: options.env,
    timeoutMs: options.timeoutMs ?? 120_000,
  });
  if (result.code === 0) return result.stdout;
  throw new VespiaryError("E_INTERNAL", `git ${args[0] ?? ""} failed: ${commandFailure(result).slice(0, 2000)}`);
}

/**
 * Like `git`, but resolves to null instead of throwing (probes such as `rev-parse --verify`).
 * @param {string[]} args
 * @param {GitOptions} options
 * @returns {Promise<string | null>}
 */
export async function gitTry(args, options) {
  try {
    const out = await git(args, options);
    return out;
  } catch {
    return null;
  }
}
