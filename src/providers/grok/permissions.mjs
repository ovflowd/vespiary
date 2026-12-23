import { join } from 'node:path';

import { z } from 'zod';

import { readJsonFile } from '#core/fs.mjs';

import { GROK_FLAGS } from './constants.mjs';

/** @import { BuildOptions, RunKind } from '../types.d.ts' */

const gitReads = [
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
 * Only infer known entry points. Script bodies in the checkout must never
 * become permission patterns.
 * @param {string} cwd - Checkout before any review export
 * @param {string[][]} checks - Effective project checks
 * @returns {Promise<string[]>} Literal check commands
 */
export async function grokChecks(cwd, checks) {
  const commands = new Set(
    checks
      .filter(
        argv => argv.length && argv.every(arg => /^[\w./:@+=-]+$/.test(arg))
      )
      .map(argv => argv.join(' '))
      .filter(command => command.length <= 2048)
  );
  const pkg = await readJsonFile(join(cwd, 'package.json')).catch(() => null);
  const scripts = manifest.safeParse(pkg).data?.scripts;
  for (const name of ['test', 'lint', 'typecheck']) {
    const script = scripts?.[name];
    if (!script) {
      continue;
    }
    commands.add(`npm run ${name}`);
    if (name === 'test') {
      commands.add('npm test');
    }
    if (/^node\s+--test(?:\s|$)/.test(script)) {
      commands.add('node --test');
    }
    if (/^(?:npx\s+)?tsc(?:\s|$)/.test(script)) {
      commands.add('npx tsc');
    }
  }
  return [...commands];
}

/**
 * Grok treats plain patterns as prefixes. A single-character glob forces
 * whole-command matching so npm run lint cannot also grant lint:fix.
 * @param {string} command - Literal command without glob characters
 * @returns {string} Exact Bash rule
 */
const exactCommand = command => `Bash([${command[0]}]${command.slice(1)})`;

const gitRules = gitReads.flatMap(name => [
  exactCommand(`git ${name}`),
  `Bash(git ${name} *)`,
]);

/**
 * @param {BuildOptions} opts - Provider invocation
 * @param {RunKind} kind - Job or orchestrator
 * @returns {string[]} Grok Build permissions
 */
export function permissionFlags(opts, kind) {
  const readOnly = opts.mode === 'ro' || opts.review || opts.reviewExport;
  /** @type {string[]} */
  const flags = [
    GROK_FLAGS.permissionMode,
    readOnly ? GROK_FLAGS.roPermissionMode : GROK_FLAGS.rwPermissionMode,
  ];
  if (readOnly) {
    flags.push(
      '--tools',
      'run_terminal_cmd,read_file,grep,list_dir',
      '--disallowed-tools',
      'search_replace,write,Delete,EditNotebook',
      '--deny',
      'Edit'
    );
    // Exported reviews already run inside Vespiary's sandbox.
    if (kind === 'exec' && !opts.reviewExport) {
      flags.push('--sandbox', 'read-only');
    }
  }
  const rules = new Set([
    'Read',
    'Grep',
    'list_dir',
    ...(opts.mcp ? ['MCPTool(vespiary__*)'] : []),
    ...(readOnly ? [] : ['Edit', 'Write']),
    ...gitRules,
    ...(opts.checkCommands ?? []).map(exactCommand),
    ...(opts.settings.allowRules ?? []),
  ]);
  for (const rule of rules) {
    flags.push('--allow', rule);
  }
  return flags;
}
