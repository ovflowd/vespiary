import { glob, realpath } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { stripVTControlCharacters } from 'node:util';

import { EXIT_CANNOT_START, EXIT_NOT_EXECUTABLE } from '#core/constants.mjs';
import { pathExists } from '#core/file-entry.mjs';
import { scrubText } from '#core/scrub.mjs';

/** @import {ChildExit} from './types.d.ts' */

/** What sh, bash, dash, busybox, env and make print about a command they cannot run. */
const REFUSED =
  /(?<![\w@.+/-])([\w@.+/-]{1,100})['’]?: (?:(?:command )?not found|No such file or directory|(Permission denied))$/gm;
/** The same from a shell or env, not from a program that misses its input. */
const SHELL =
  /^(?:\S+: line \d+|(?:\S*\/)?(?:env|(?:ba|da|a|k)?sh)(?:: \d+)?): ['‘]?[\w@.+/-]+['’]?: (?:(?:command )?not found|No such file or directory|Permission denied)$/;
/** Runners that end with a code of their own and print the one of the command. */
const RUNNER =
  /^(?:make(?:\[\d+\])?: \*\*\* .*\bError|npm (?:error|ERR!) code|\s*\[?ELIFECYCLE\]? .*\bexit code) (12[67])\.?$/;
/** What pnpm and Yarn print about a command that no package brings. */
const NO_COMMAND =
  /^(?:\s*×|\s*ERR_PNPM_\w+|error)\s+Command "([^"]{1,100})" not found\.?$/;
/** How many lines a runner may add below its message. */
const LAST_LINES = 10;

/** What Node.js, TypeScript and bundlers print about a missing package. */
const NO_PACKAGE = /Cannot find (?:module|package) ['"][^'"./]/;
/** Which file asked for it. */
const IMPORTER = /(?:imported from ['"]?|Require stack:\r?\n- )(\/[^'"\r\n]+)/g;

/** @param {string} dir - Folder
 * @returns {Promise<boolean>} Whether packages are installed in it */
const holdsPackages = async dir => {
  const modules = await pathExists(join(dir, 'node_modules'));
  return modules || pathExists(join(dir, '.pnp.cjs'));
};

/** @param {string} from - Folder in the checkout
 * @param {string} root - Checkout
 * @returns {Promise<boolean>} Whether Node.js finds packages from there */
const reachesPackages = async (from, root) => {
  for (let dir = from; ; dir = dirname(dir)) {
    const found = await holdsPackages(dir);
    if (found) {
      return true;
    }
    if (dir === root || dir === dirname(dir)) {
      return false;
    }
  }
};

/** A check can work in another folder than it started in, for example with
 * `npm --prefix`. If the output does not name that folder, installed packages
 * anywhere make it a normal failure.
 * @param {string} output - What the check printed
 * @param {{cwd:string,root:string}} place - Where it ran
 * @returns {Promise<boolean>} Whether nobody installed the packages it needs */
const lacksPackages = async (output, place) => {
  const root = await realpath(place.root);
  const cwd = await realpath(place.cwd);
  const folders = [...output.matchAll(IMPORTER)]
    .map(([, file]) => dirname(file))
    .filter(dir => !/^\.\.(?:\/|$)/.test(relative(root, dir)));
  for (const dir of new Set(folders)) {
    const found = await reachesPackages(dir, root);
    if (!found) {
      return true;
    }
  }
  if (folders.length) {
    return false;
  }
  const found = await reachesPackages(cwd, root);
  if (found) {
    return false;
  }
  const manifests = glob('**/package.json', {
    cwd: root,
    exclude: ['**/node_modules', '**/.git'],
  });
  for await (const file of manifests) {
    const installed = await holdsPackages(join(root, dirname(file)));
    if (installed) {
      return false;
    }
  }
  return true;
};

/** Recognize the command failure hidden behind a runner's exit status.
 * @param {string} line - A line near the end of the output
 * @returns {{ code: number; name?: undefined; } | { code: number; name: string; } | undefined}
 * The failing command's exit code and its name when it could not start.
 */
const problemInLine = line => {
  const code = RUNNER.exec(line)?.[1];
  if (code) {
    return { code: Number(code) };
  }
  const name = NO_COMMAND.exec(line)?.[1];
  if (name) {
    return { code: EXIT_CANNOT_START, name };
  }
};

/** Make, `node --run` and `pnpm exec` hide the exit code of the command. Only
 * the last lines count, because a test may print the same text.
 * @param {string[]} streams - The end of each output
 * @returns {{code:number,name?:string}|undefined} The hidden exit code, and the command if the line names it */
const hidden = streams => {
  for (const stream of streams) {
    const lines = stream.trimEnd().split('\n').slice(-LAST_LINES);
    for (const line of lines) {
      const problem = problemInLine(line);
      if (problem) {
        return problem;
      }
    }

    if (SHELL.test(lines.at(-1) ?? '')) {
      return { code: EXIT_CANNOT_START };
    }
  }
};

/** @param {string} name - Command or file
 * @param {boolean} denied - Whether it exists
 * @returns {string} What is wrong and what to do */
const advice = (name, denied) => {
  if (denied) {
    return `${name} is not executable in the check job. Change the mode of the file`;
  }
  return name.includes('/')
    ? `${name} does not exist in the check job. Add a step before it that creates the file`
    : `${name} is not installed in the check job. Add an install step before it`;
};

/** @param {string[]} check - Program and arguments
 * @param {string[]} streams - The end of each output
 * @param {number} exitCode - Of a shell or of a runner
 * @returns {string|undefined} What is missing and what to do, if a command could not start */
const missingCommand = (check, streams, exitCode) => {
  const direct = [EXIT_CANNOT_START, EXIT_NOT_EXECUTABLE].includes(exitCode);
  const found = direct ? { code: exitCode } : hidden(streams);
  if (!found) {
    return;
  }
  if (found.name) {
    return advice(scrubText(found.name, 100), false);
  }
  const printed = [...streams.join('\n').matchAll(REFUSED)].at(-1);
  if (!printed && !direct) {
    return `A command of ${scrubText(check.join(' '), 100)} could not start in the check job. Add an install step before it`;
  }
  return advice(
    scrubText(printed?.[1] ?? check[0], 100),
    found.code === EXIT_NOT_EXECUTABLE || Boolean(printed?.[2])
  );
};

/** A check whose command or packages are missing says nothing about the commit,
 * so its failure must not pass for one that the target has as well.
 * @param {string[]} check - Program and arguments
 * @param {ChildExit} exit - How it ended
 * @param {string[]} streams - The end of standard output and of standard error
 * @param {{cwd:string,root:string}} place - Where it ran
 * @returns {Promise<string|undefined>} What is missing and what to do, if it could not run */
export async function checkProblem(check, exit, streams, place) {
  const { code, spawnError } = exit;
  const refused = /\b(ENOENT|EACCES)$/.exec(spawnError ?? '')?.[1];
  if (refused) {
    return advice(scrubText(check[0], 100), refused === 'EACCES');
  }
  if (!code) {
    return;
  }
  const plain = streams.map(text =>
    stripVTControlCharacters(text).replaceAll('\r\n', '\n')
  );
  const problem = missingCommand(check, plain, code);
  const output = plain.join('\n');
  if (problem || !NO_PACKAGE.test(output)) {
    return problem;
  }
  const missing = await lacksPackages(output, place);
  return missing
    ? `The packages of the project are not installed in the check job. Add an install step before ${scrubText(check.join(' '), 100)}`
    : undefined;
}
