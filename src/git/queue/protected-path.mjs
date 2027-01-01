// What decides how work is checked and who may change it. Work that Vespiary
// started by itself needs a person to change any of it: instructions and
// settings of agents, pipelines, hooks, ownership and what the checks run.

import { posix } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { isInstruction } from '#executor/review-instructions.mjs';

import { isNamed, wordsOf } from './named-files.mjs';

/** Folders, and files in one, that count wherever in the repository they are. */
const PLACES = [
  // Agents that `isInstruction` does not know.
  '.clinerules',
  '.continue',
  '.gemini',
  '.windsurf',
  '.windsurfrules',
  // Where checks and agents run.
  '.devcontainer',
  '.vscode/tasks.json',
  // What the stories run in.
  '.storybook',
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

/** Files that say how to check or build, and name the code that does it. */
const RECIPES = new Set([
  '.envrc',
  '.justfile',
  '.mise.toml',
  '.pre-commit-config.yaml',
  'build.gradle',
  'build.gradle.kts',
  'bunfig.toml',
  'cargo.toml',
  'composer.json',
  'deno.json',
  'deno.jsonc',
  'gnumakefile',
  'justfile',
  'makefile',
  'mise.toml',
  'noxfile.py',
  'pom.xml',
  'pyproject.toml',
  'rakefile',
  'setup.cfg',
  'setup.py',
  'taskfile.yaml',
  'taskfile.yml',
  'tox.ini',
]);

/** Files that count wherever they are, in any spelling. */
const NAMES = new Set([
  ...RECIPES,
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
  '.pre-commit-hooks.yaml',
  // Ownership.
  'codeowners',
  'owners',
  // What the checks run, and settings that change how it runs.
  '.gitattributes',
  '.gitmodules',
  '.npmrc',
  '.pnpmfile.cjs',
  '.pnpmfile.mjs',
  '.yarnrc',
  '.yarnrc.yml',
  'conftest.py',
  // Failures that a check lets pass.
  'known-failures.json',
  // What gets installed or built, and so what code a check runs.
  'bun.lock',
  'bun.lockb',
  'cargo.lock',
  'composer.lock',
  'deno.lock',
  'gemfile',
  'gemfile.lock',
  'go.mod',
  'go.sum',
  // A program every build runs, and which build tool is fetched and run.
  'build.rs',
  'gradle-wrapper.properties',
  'maven-wrapper.properties',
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
  'settings.gradle',
  'settings.gradle.kts',
  'uv.lock',
  'yarn.lock',
]);

/** Settings of hook runners, and files that make and just include. */
const NAMED_LIKE =
  /^(?:\.?lefthook(?:-local)?\.(?:ya?ml|toml|jsonc?)|\.lintstagedrc(?:\..+)?|lint-staged\.config\.[cm]?[jt]s|requirements(?:[-_.].+)?\.txt|.+\.(?:mk|just))$/;

/** Settings of tests, linters, formatters and builds, which decide what a check
 * that passes has proven, and the runtimes and images they run in. */
const CONFIGURES = [
  /\.(?:config|workspace)\.(?:[cm]?[jt]sx?|json)$/,
  /^\.(?:eslintrc|prettierrc|babelrc|mocharc|nycrc|c8rc|swcrc|stylelintrc|oxlintrc|oxfmtrc|markdownlint(?:-cli2)?|browserslistrc|coveragerc|flake8)(?:\..+)?$/,
  /^(?:[tj]sconfig(?:\..+)?\.json|biome\.jsonc?|turbo\.json|nx\.json|phpunit\.xml(?:\.dist)?)$/,
  /^(?:pytest\.ini|mypy\.ini|\.?ruff\.toml|\.?rustfmt\.toml|\.?clippy\.toml|\.golangci\.ya?ml|\.rubocop\.yml)$/,
  /^\.(?:nvmrc|node-version|python-version|ruby-version|tool-versions|devcontainer\.json)$/,
  /^(?:.+\.)?(?:dockerfile|containerfile)$/,
  /^(?:dockerfile|containerfile)\.(?!(?:md|mdx|markdown)$)/,
  /^(?:docker-)?compose(?:\..+)?\.ya?ml$/,
  /^(?:karma|wdio|protractor)\.conf\.[cm]?[jt]s$/,
  /^\.(?:eslintignore|prettierignore|oxlintignore|stylelintignore|markdownlintignore|taprc|pylintrc)$/,
  /^(?:\.?codecov\.ya?ml|phpstan\.neon(?:\.dist)?)$/,
];

/** The parts of a `package.json` that set up its tools. */
const TOOLS = [
  'lint-staged',
  'simple-git-hooks',
  'husky',
  'pre-commit',
  'jest',
  'mocha',
  'c8',
  'nyc',
  'ava',
  'tap',
  'eslintConfig',
  'prettier',
];

/** The parts of a `package.json` that say what runs or gets installed. */
const RUNS = [
  ...TOOLS,
  'scripts',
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

/** @param {string} path - Repository path
 * @returns {boolean} Whether it is or lies in one of the places */
const isPlaced = path => {
  const own = `/${path.toLowerCase()}/`;
  return (
    PLACES.some(place => own.includes(`/${place}/`)) ||
    PARENTS.has(posix.basename(path).toLowerCase())
  );
};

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

/** @param {string} text - A `package.json`
 * @returns {string[]} The words of its tool settings that could name a file,
 * none where it cannot be read */
export function toolWordsOf(text) {
  try {
    const manifest = parsed(text);
    return TOOLS.flatMap(key =>
      manifest?.[key] === undefined
        ? []
        : wordsOf(JSON.stringify(manifest[key]))
    );
  } catch {
    return [];
  }
}

/** Settings also list data and generated files, such as ones to leave alone. */
const CODE = /\.(?:[cm]?[jt]sx?|sh|bash|zsh|ps1|py|rb|pl)$/i;

/** @param {string} path - Settings or a recipe
 * @param {string} text - Its content
 * @returns {string[]} The words that could name code of a check: all of a
 * recipe, which holds commands, else only names of code */
export const codeNamedIn = (path, text) => {
  const words = wordsOf(text);
  return RECIPES.has(posix.basename(path).toLowerCase())
    ? words
    : words.filter(word => CODE.test(word));
};

/** @param {string} path - Repository path
 * @returns {boolean} Whether it is settings or a recipe of a tool, and so may
 * name the code that decides a check */
export const namesCode = path => {
  const name = posix.basename(path).toLowerCase();
  return (
    RECIPES.has(name) ||
    NAMED_LIKE.test(name) ||
    CONFIGURES.some(pattern => pattern.test(name))
  );
};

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
  return (
    NAMES.has(name) ||
    NAMED_LIKE.test(name) ||
    CONFIGURES.some(pattern => pattern.test(name))
  );
}
