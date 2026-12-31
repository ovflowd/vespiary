import { basename, dirname, join, normalize } from 'node:path';

import { pathExists } from '#core/file-entry.mjs';
import { missingLockEntry } from '#core/lockfile.mjs';
import { shellJoin } from '#core/shell.mjs';
import { policyFor as queuePolicy } from '#git/queue/policy.mjs';

/** @import { Job, Project } from '#services/types.d.ts' */
/** @import { ExecutorRuntime, Workspace } from './types.d.ts' */

/** `npm ci` refuses the lockfile a regeneration still has to update. The rule
 * runs again with the others, which report how each command ended.
 * @param {string} command - Project setup
 * @param {Job['metadata']} [metadata] - Merge queue inputs
 * @returns {string} Setup that starts with a conflicted lockfile */
export const lockfileFirst = (
  command,
  { generateFrom, regenerate, prior } = {}
) => {
  if (!generateFrom || !regenerate || !prior) {
    return command;
  }
  const [candidate] = lockfileCandidates(
    command,
    regenerate,
    (path, manager) => manager === 'npm' && prior.files.includes(path)
  );
  return candidate
    ? `${shellJoin(candidate.rule.command)} || exit; ${command}`
    : command;
};

/** A frozen install would fail before the writer could repair the lock.
 * Run only a current project rule and still require normal setup.
 * @param {ExecutorRuntime} runtime - Worker
 * @param {{job:Job,project:Project,workspace:Workspace}} input - Writable fix
 * @param {string} command - Normal setup
 * @returns {Promise<string>} Setup with any lockfile regeneration first */
export async function prepareLock(
  runtime,
  { job, project, workspace },
  command
) {
  const repair =
    (job.createdBy === 'review-autopilot' ||
      typeof job.metadata?.recoveryCopy === 'string') &&
    job.metadata?.repairLockfile === true;
  if (
    job.mode !== 'rw' ||
    job.kind !== 'agent' ||
    job.createdBy === 'merge-queue' ||
    !(repair || missingLockEntry(job.error))
  ) {
    return command;
  }
  const policy = await queuePolicy(runtime.ctx, project);
  const candidates = lockfileCandidates(
    command,
    policy.enabled ? policy.regenerate : []
  );
  for (const { rule, path } of candidates) {
    const exists = await pathExists(join(workspace.cwd, path));
    if (exists) {
      return `${shellJoin(rule.command)} || exit; ${command}`;
    }
  }
  return command;
}

/** Prefer explicit directories, named paths, then the manager's root lockfile.
 * @param {string} command - Project setup script
 * @param {{paths:string[],command:string[]}[]} rules - Regeneration rules
 * @param {(path:string,manager:string)=>boolean} [allows] - Eligible outputs
 * @returns {{rule:{paths:string[],command:string[]},path:string,rank:number}[]} Ranked lockfile outputs */
function lockfileCandidates(command, rules, allows = () => true) {
  const words = command.split(/[\s'";&|]+/);
  const scopes = lockfileScopes(command);
  const candidates = rules.flatMap(rule =>
    rule.paths.flatMap(path => {
      const manager = lockfileManager(path);
      if (!manager || !allows(path, manager)) {
        return [];
      }
      const directory = dirname(path);
      const directories = scopes.get(manager);
      if (directories && !directories.has(directory)) {
        return [];
      }
      const named =
        words.includes(path) ||
        (directory !== '.' &&
          (words.includes(directory) || words.includes(`./${directory}`)));
      return [
        {
          rule,
          path,
          rank: directories
            ? 8
            : Number(named) * 4 +
              Number(words.includes(manager)) * 2 +
              Number(directory === '.'),
        },
      ];
    })
  );
  return candidates.toSorted((a, b) => b.rank - a.rank);
}

const directoryFlags = new Map([
  ['npm', ['--prefix']],
  ['pnpm', ['--dir', '-C']],
  ['yarn', ['--cwd']],
  ['bun', ['--cwd']],
]);

/** Match literal package-manager directory options within each setup command.
 * @param {string} command - Project setup script
 * @returns {Map<string, Set<string>>} Explicit install directories by manager */
function lockfileScopes(command) {
  /** @type {Map<string, Set<string>>} */
  const scopes = new Map();
  const tokens = (
    command.match(
      /(?:[^\s'"\\;&|]+|\\[\s\S]|'[^']*'|"(?:[^"\\]|\\[\s\S])*")+|[\n;&|]/g
    ) ?? []
  ).filter(token => !/^(?:\\\n)+$/.test(token));
  let flags;
  let manager = '';
  let directory;
  for (const [index, token] of [...tokens, ';'].entries()) {
    if (/^[\n;&|]$/.test(token)) {
      if (directory) {
        const directories = scopes.get(manager) ?? new Set();
        directories.add(directory);
        scopes.set(manager, directories);
      }
      directory = undefined;
      flags = undefined;
      continue;
    }
    const word = literalWord(token);
    if (!flags) {
      manager = basename(word);
      flags = directoryFlags.get(manager);
      continue;
    }
    const equal = word.indexOf('=');
    const flag = equal < 0 ? word : word.slice(0, equal);
    if (!flags.includes(flag)) {
      continue;
    }
    const next = tokens[index + 1];
    const value =
      equal >= 0
        ? word.slice(equal + 1)
        : next && !/^[\n;&|]$/.test(next) && literalWord(next);
    if (value) {
      // Repeating a directory option changes the scope of this invocation.
      directory = normalize(value).replace(/\/$/, '');
    }
  }
  return scopes;
}

/** Decode literal shell quoting without expanding substitutions.
 * @param {string} token - One shell word
 * @returns {string} Unquoted word */
function literalWord(token) {
  return token.replaceAll(
    /'([^']*)'|"((?:[^"\\]|\\[\s\S])*)"|\\([\s\S])/g,
    (_, single, double, escaped) =>
      single ??
      double?.replaceAll(/\\(?:([$`"\\])|\n)/g, '$1') ??
      (escaped === '\n' ? '' : escaped)
  );
}

/** @param {string} path - Configured generation output
 * @returns {string|undefined} Package manager that owns this lockfile */
function lockfileManager(path) {
  switch (basename(path)) {
    case 'package-lock.json':
      return 'npm';
    case 'pnpm-lock.yaml':
      return 'pnpm';
    case 'yarn.lock':
      return 'yarn';
    case 'bun.lock':
    case 'bun.lockb':
      return 'bun';
  }
}
