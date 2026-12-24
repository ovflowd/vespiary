import { invalid } from '#core/errors.mjs';

import { intArg } from '../arguments.mjs';
import { DEFAULT_AUDIT_TAIL, MAX_AUDIT_TAIL } from '../constants.mjs';
import { bind, clientOptions } from '../context.mjs';
import { formatTime } from '../format.mjs';

/** @import { Command } from 'commander' */
/**
 * @import {
 *   Column,
 *   CommandContext,
 *   Io,
 *   Output,
 *   StyleFormat,
 * } from '../types.d.ts'
 */

/** @type {Record<string, StyleFormat>} */
const DECISION_COLORS = { deny: 'red', ask: 'yellow' };

/**
 * When the gate decided, from its ISO timestamp.
 *
 * @param {any} row - The audit entry
 * @returns {string} The relative time, or empty
 */
const atCell = row => (row.t ? formatTime(Date.parse(row.t)) : '');

/**
 * The approval an audit entry refers to.
 *
 * @param {any} row - The audit entry
 * @returns {string} The ref and approval, or empty
 */
const refCell = row =>
  row.ref ? `${row.ref} ${row.approval ?? ''}`.trim() : '';

/** @type {Column[]} */
const AUDIT_COLUMNS = [
  { key: 't', label: 'at', get: atCell },
  { key: 'scope' },
  { key: 'decision' },
  { key: 'ref', get: refCell },
  { key: 'why', max: 70, format: 'said' },
  { key: 'cmd', label: 'call', max: 80, format: 'said' },
];

/**
 * Prints a gate decision, colored by how strict it is.
 *
 * @param {Output} out - The output
 * @param {any} verdict - The gate's verdict
 * @returns {void}
 */
const printVerdict = (out, verdict) => {
  const decision = verdict.decision ?? 'allow';
  const color = DECISION_COLORS[decision] ?? 'green';
  const why = verdict.why ? `  ${verdict.why}` : '';

  out.line(`${out.style(color, decision)}${why}`);
};

/**
 * Asks the gate which rules a command or a file access matches.
 *
 * @param {CommandContext} ctx - The command context
 * @param {string[]} words - The shell command's words
 * @returns {Promise<void>}
 */
const checkCommand = async (ctx, words) => {
  const command = words.join(' ').trim();

  if (!command && !(ctx.opts.tool && ctx.opts.path)) {
    throw invalid('give a command, or --tool and --path');
  }

  const client = await ctx.client();
  const verdict = await client.post(
    '/security/gate/check',
    command ? { command } : { tool: ctx.opts.tool, path: ctx.opts.path }
  );

  ctx.out.result(verdict, data => printVerdict(ctx.out, data));
};

/**
 * Registers `vespiary security`: the command gate's rules, a dry run of a
 * command, and the gate's decisions.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} program - The root command
 * @returns {void}
 */
export const registerSecurityCommands = (io, program) => {
  const security = program
    .command('security')
    .enablePositionalOptions()
    .description("the command gate agents' tool calls go through");
  const rules = security
    .command('rules')
    .description("the gate's configuration and rules");

  bind(io, clientOptions(rules), async ctx => {
    const client = await ctx.client();
    const body = await client.get('/security/gate');

    ctx.out.result(body);
  });

  const check = security
    .command('check')
    .argument('[command...]', 'a shell command, as an agent would run it')
    .option('--tool <name>', 'a file tool instead (Read, Edit, Write, ...)')
    .option('--path <path>', 'the file the tool would touch')
    .passThroughOptions()
    .description(
      'which gate rules a command or a file access matches (options go before the command)'
    );

  bind(io, clientOptions(check), checkCommand);

  const log = security
    .command('log')
    .option(
      '-n, --tail <n>',
      'how many recent decisions',
      intArg({ min: 1, max: MAX_AUDIT_TAIL })
    )
    .description('recent gate decisions (asks and denials)');

  bind(io, clientOptions(log), async ctx => {
    const client = await ctx.client();
    const body = await client.get('/security/gate/audit', {
      tail: ctx.opts.tail ?? DEFAULT_AUDIT_TAIL,
    });

    ctx.out.result(body, data =>
      ctx.out.table(data.entries, AUDIT_COLUMNS, {
        empty: 'no gate decisions yet',
      })
    );
  });
};
