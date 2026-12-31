// What decides how work is checked and who may change it. Work that Vespiary
// started by itself needs a person to change any of it: instructions and
// settings of agents, pipelines, hooks, ownership and what the checks run.

import { posix } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { isInstruction } from '#executor/review-instructions.mjs';

/** Folders, and files in one, that count wherever in the repository they are. */
const PLACES = [
  // Agents that `isInstruction` does not know.
  '.clinerules',
  '.continue',
  '.gemini',
  '.windsurf',
  '.windsurfrules',
  // Pipelines, and what they run by convention.
  '.buildkite',
  '.circleci',
  '.forgejo/workflows',
  '.gitea/workflows',
  '.github/actions',
  '.github/scripts',
  '.github/workflows',
  '.gitlab/ci',
  '.woodpecker',
  // Hooks.
  '.githooks',
  '.husky',
  '.lefthook',
  // Ownership and branch rules.
  '.github/settings.yml',
  // What the checks run.
  '.cargo/config',
  '.cargo/config.toml',
  '.github/dependabot.yml',
  '.vespiary',
  '.yarn/plugins',
  '.yarn/releases',
];

/** A link or a file in place of such a folder's parent. */
const PARENTS = new Set(
  PLACES.filter(place => place.includes('/')).map(place => place.split('/')[0])
);

/** Files that count wherever they are, in any spelling. */
const NAMES = new Set([
  // Pipelines.
  '.appveyor.yml',
  '.drone.yml',
  '.gitlab-ci.yml',
  '.travis.yml',
  '.woodpecker.yaml',
  '.woodpecker.yml',
  'action.yaml',
  'action.yml',
  'appveyor.yml',
  'azure-pipelines.yml',
  'bitbucket-pipelines.yml',
  'jenkinsfile',
  // Hooks.
  '.pre-commit-config.yaml',
  '.pre-commit-hooks.yaml',
  // Ownership.
  'codeowners',
  'owners',
  // What the checks run, and settings that change how it runs.
  '.envrc',
  '.gitattributes',
  '.gitmodules',
  '.justfile',
  '.mise.toml',
  '.npmrc',
  '.pnpmfile.cjs',
  '.pnpmfile.mjs',
  '.yarnrc',
  '.yarnrc.yml',
  'composer.json',
  'conftest.py',
  'deno.json',
  'deno.jsonc',
  'gnumakefile',
  'justfile',
  'makefile',
  'mise.toml',
  'noxfile.py',
  'pyproject.toml',
  'rakefile',
  'taskfile.yaml',
  'taskfile.yml',
  'tox.ini',
  // What gets installed or built, and so what code a check runs.
  'build.gradle',
  'build.gradle.kts',
  'bun.lock',
  'bun.lockb',
  'bunfig.toml',
  'cargo.lock',
  'cargo.toml',
  'composer.lock',
  'deno.lock',
  'gemfile',
  'gemfile.lock',
  'go.mod',
  'go.sum',
  'gradlew',
  'gradlew.bat',
  'mvnw',
  'mvnw.cmd',
  'npm-shrinkwrap.json',
  'package-lock.json',
  'pipfile',
  'pipfile.lock',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'poetry.lock',
  'pom.xml',
  'settings.gradle',
  'settings.gradle.kts',
  'setup.cfg',
  'setup.py',
  'uv.lock',
  'yarn.lock',
]);

/** Settings of hook runners, and files that make and just include. */
const NAMED_LIKE =
  /^(?:\.?lefthook(?:-local)?\.(?:ya?ml|toml|jsonc?)|\.lintstagedrc(?:\..+)?|lint-staged\.config\.[cm]?[jt]s|requirements(?:[-_.].+)?\.txt|.+\.(?:mk|just))$/;

/** The parts of a `package.json` that say what runs or gets installed. */
const RUNS = [
  'scripts',
  'lint-staged',
  'simple-git-hooks',
  'husky',
  'pre-commit',
  'packageManager',
  'workspaces',
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
  'overrides',
  'resolutions',
  'pnpm',
];

/** Where one word of a command ends. */
const BETWEEN = /[\s;&|()<>=,"'`]+/;

/** @param {string} path - Repository path
 * @returns {boolean} Whether it is or lies in one of the places */
const isPlaced = path => {
  const own = `/${path.toLowerCase()}/`;
  return (
    PLACES.some(place => own.includes(`/${place}/`)) ||
    PARENTS.has(posix.basename(path).toLowerCase())
  );
};

/** A word that looks like a file also names one further down, as after `cd`.
 * @param {string} path - Repository path
 * @param {string[]} commands - Check and setup commands, or their arguments
 * @returns {boolean} Whether one of them names the file */
const isNamed = (path, commands) =>
  commands
    .flatMap(command => command.split(BETWEEN))
    .map(word => word.replace(/^(?:\.{1,2}\/)+/, ''))
    .some(
      word => path === word || (/[./]/.test(word) && path.endsWith(`/${word}`))
    );

/** npm reads past a byte order mark.
 * @param {string} text - A `package.json`
 * @returns {Record<string,unknown>|null} Its content */
const parsed = text => JSON.parse(text.replace(/^\uFEFF/, ''));

/** @param {string|undefined} text - A `package.json`, undefined if there is none
 * @returns {unknown[]} What it says runs */
const runsIn = text => {
  const manifest = text === undefined ? {} : parsed(text);
  return RUNS.map(key => manifest?.[key]);
};

/** @param {string} text - A `package.json`
 * @returns {string[]} The commands of its scripts, none where npm could not
 * read it either */
export function scriptsOf(text) {
  try {
    const scripts = Object.values(parsed(text)?.scripts ?? {});
    return scripts.filter(script => typeof script === 'string');
  } catch {
    return [];
  }
}

/** @param {Versions|undefined} manifest - A `package.json` in both versions
 * @returns {boolean} Whether it changes what runs, or cannot tell */
const changesRuns = manifest => {
  if (!manifest) {
    return true;
  }
  try {
    return !isDeepStrictEqual(runsIn(manifest.before), runsIn(manifest.after));
  } catch {
    return true;
  }
};

/** @typedef {{before?:string,after?:string}} Versions The text of a file before and after a change, undefined where it is not there */

/**
 * A change that moves or deletes a file counts under its old path, so ask about
 * both paths of it.
 *
 * @param {string} path - Repository path of a changed file
 * @param {{commands?:string[],manifest?:Versions}} [context] - The commands of
 * the project's checks and setup, and both versions of a `package.json`,
 * without which each change of one counts
 * @returns {boolean} Whether it is protected
 */
export function isProtectedPath(path, { commands = [], manifest } = {}) {
  if (isInstruction(path) || isPlaced(path) || isNamed(path, commands)) {
    return true;
  }
  const name = posix.basename(path).toLowerCase();
  if (name === 'package.json') {
    return changesRuns(manifest);
  }
  return NAMES.has(name) || NAMED_LIKE.test(name);
}
