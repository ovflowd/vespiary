import { join } from 'node:path';

import { z } from 'zod';

import { readJsonFile } from '#core/fs.mjs';

import { GROK_FLAGS } from './constants.mjs';

/** @import { BuildOptions, RunKind } from '../types.d.ts' */

const GIT_READS = [
  'log',
  'show',
  'diff',
  'status',
  'rev-parse',
  'ls-files',
  'grep',
  'cat-file',
  'merge-base',
  'blame',
  'describe',
];

const manifest = z.object({ scripts: z.record(z.string(), z.string()) });

/**
 * Only infer known check entry points. Never copy a checkout's script bodies
 * into permissions, even when they happen to look like shell commands.
 *
 * @param {string} cwd - Checkout before a review export is made
 * @param {string[][]} checks - Project check argument vectors
 * @returns {Promise<string[]>} Literal check commands
 */
export const grokChecks = async (cwd, checks) => {
  const commands = new Set(
    checks
      .filter(argv => argv.every(arg => /^[\w./:@+=-]+$/.test(arg)))
      .map(argv => argv.join(' '))
      .filter(command => command.length <= 2048)
  );
  const pkg = await readJsonFile(join(cwd, 'package.json')).catch(() => null);
  const scripts = manifest.safeParse(pkg).data?.scripts ?? {};
  for (const name of ['test', 'lint', 'typecheck']) {
    const script = scripts[name];
    if (!script) {
      continue;
    }
    commands.add(`npm run ${name}`);
    if (name === 'test') {
      commands.add('npm test');
    }
    if (/^node\s+--test\b/.test(script)) {
      commands.add('node --test');
    }
    if (/^(?:npx\s+)?tsc\b/.test(script)) {
      commands.add('npx tsc');
    }
  }
  return [...commands];
};

/**
 * Plain Bash patterns are prefixes, even without a wildcard. Use a single
 * character class to force whole-command glob matching (lint vs lint:fix).
 *
 * @param {string} command - Literal command with no glob metacharacters
 * @returns {string} Exact rule
 */
const exactCommand = command => `Bash([${command[0]}]${command.slice(1)})`;

/**
 * Grok has no Vespiary command gate. Keep shell grants separate from
 * acceptEdits and confine repository scripts even under dontAsk. Parent
 * reviews already run in a write-confined disposable export.
 *
 * @param {BuildOptions} opts - Run options
 * @param {RunKind} kind - Invocation kind
 * @returns {string[]} Grok Build permission flags
 */
export const permissionFlags = (opts, kind) => {
  const readOnly = opts.mode === 'ro' || opts.review || opts.reviewExport;
  const rules = new Set([
    'Read',
    'Grep',
    'list_dir',
    ...(opts.mcp ? ['MCPTool(vespiary__*)'] : []),
    ...(readOnly ? [] : ['Edit', 'Write']),
    ...GIT_READS.flatMap(name => [
      exactCommand(`git ${name}`),
      `Bash(git ${name} *)`,
    ]),
    ...(opts.checkCommands ?? []).map(exactCommand),
    ...(opts.settings.allowRules ?? []),
  ]);
  return [
    GROK_FLAGS.permissionMode,
    readOnly ? GROK_FLAGS.roPermissionMode : GROK_FLAGS.rwPermissionMode,
    ...(readOnly
      ? [
          '--tools',
          'run_terminal_cmd,read_file,grep,list_dir',
          '--disallowed-tools',
          'search_replace,write,Delete,EditNotebook',
          '--deny',
          'Edit',
        ]
      : []),
    ...(readOnly && kind === 'exec' && !opts.reviewExport
      ? ['--sandbox', 'read-only']
      : []),
    ...[...rules].flatMap(rule => ['--allow', rule]),
  ];
};
