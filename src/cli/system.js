import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { delimiter, join } from "node:path";

import { runCommand } from "../core/process.js";

/**
 * First executable named `name` on `PATH` (or `name` itself when it contains a slash and is executable).
 * @param {string} name
 * @param {NodeJS.ProcessEnv} env
 * @returns {Promise<string | null>}
 */
export async function which(name, env) {
  const candidates = name.includes("/")
    ? [name]
    : (env.PATH ?? "")
        .split(delimiter)
        .filter(Boolean)
        .map((dir) => join(dir, name));
  for (const candidate of candidates) {
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {
      // not here, keep looking
    }
  }
  return null;
}

/**
 * The first line of `<binary> --version` (or null).
 * @param {string} binary
 * @param {NodeJS.ProcessEnv} env
 */
export async function versionOf(binary, env) {
  const result = await runCommand(binary, ["--version"], { env, timeoutMs: 15_000 });
  if (result.code !== 0) return null;
  return (result.stdout || result.stderr).trim().split("\n")[0] ?? null;
}
