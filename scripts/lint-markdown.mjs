#!/usr/bin/env node
// Checks the structure of Markdown files with markdownlint and the rules in
// .markdownlint.yaml: every Markdown file Git tracks (`node --run lint:md`),
// or the files given (`node
// scripts/lint-markdown.mjs <file>...`, as lint-staged runs it). Prints one
// line per problem and fails when there is any.
import { execFile } from 'node:child_process';
import { access, readFile } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';

import { lint } from 'markdownlint/promise';
import { parse } from 'yaml';

import { minimalEnv } from '#core/process.mjs';

/** @import { LintResults } from 'markdownlint' */

const run = promisify(execFile);

/** The repository. */
const ROOT = join(import.meta.dirname, '..');

/** The rules, which editors' markdownlint extensions read as well. */
export const CONFIG_FILE = '.markdownlint.yaml';

/** Vendored files, which are not ours to fix. */
const VENDORED = 'web/vendor/';

const GIT_TIMEOUT_MS = 30_000;

/**
 * Lists the Markdown files Git tracks in a repository, staged ones included,
 * but not vendored ones, nor one deleted and not yet staged as deleted.
 * Untracked files, such as an editor's or an agent's notes, are left out.
 *
 * @param {string} [root] - Directory containing the files
 * @param {string} [repo] - Checkout providing the index
 * @returns {Promise<string[]>} Their paths below it, with `/`, sorted
 */
export const markdownFiles = async (root = ROOT, repo = root) => {
  const { stdout } = await run(
    'git',
    ['-c', `safe.directory=${resolve(repo)}`, 'ls-files', '-z', '--', '*.md'],
    {
      cwd: repo,
      env: minimalEnv(process.env),
      timeout: GIT_TIMEOUT_MS,
    }
  );
  const listed = stdout
    .split('\0')
    .filter(path => path && !path.startsWith(VENDORED));
  const present = await Promise.all(
    listed.map(path =>
      access(join(root, path)).then(
        () => true,
        () => false
      )
    )
  );

  return listed.filter((_, index) => present[index]).toSorted();
};

/**
 * One line per problem, as `file:line[:column] rule description [detail]`.
 *
 * @param {LintResults} results - What markdownlint found, by file
 * @param {string} root - The folder the paths are shown relative to
 * @returns {string[]} The lines
 */
export const formatProblems = (results, root) =>
  Object.entries(results).flatMap(([file, errors]) =>
    errors.map(error => {
      const column = error.errorRange ? `:${error.errorRange[0]}` : '';
      const detail = error.errorDetail ? ` [${error.errorDetail}]` : '';

      return `${relative(root, file)}:${error.lineNumber}${column} ${error.ruleNames.join('/')} ${error.ruleDescription}${detail}`;
    })
  );

/**
 * Lints Markdown files with the repository's rules.
 *
 * @param {{ root?: string, files: string[] }} what - The repository, and
 * the files, relative to it or absolute
 * @returns {Promise<string[]>} The problems, one line each
 */
export const lintMarkdown = async ({ root = ROOT, files }) => {
  const text = await readFile(join(root, CONFIG_FILE), 'utf8');
  const results = await lint({
    files: files.map(file => resolve(root, file)),
    config: parse(text),
  });

  return formatProblems(results, root);
};

if (import.meta.main) {
  const given = process.argv.slice(2);
  let files = given;

  if (files.length === 0) {
    files = await markdownFiles(ROOT, process.env.VESPIARY_GATE_REPO || ROOT);
  }

  const problems = await lintMarkdown({ files });

  if (problems.length > 0) {
    process.stderr.write(`${problems.join('\n')}\n`);
    process.exitCode = 1;
  }
}
