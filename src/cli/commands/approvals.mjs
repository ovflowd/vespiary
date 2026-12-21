import { choice, enc, intArg } from '../arguments.mjs';
import { APPROVAL_STATES } from '../constants.mjs';
import { bind, clientOptions } from '../context.mjs';
import { formatTime } from '../format.mjs';

/** @import { Command } from 'commander' */
/** @import { Column, Io } from '../types.d.ts' */

const APPROVAL_REF = 'approval ref, e.g. K7Q2';

const DECISIONS = /** @type {const} */ ([
  ['approve', 'approved'],
  ['deny', 'denied'],
  ['cancel', 'cancelled'],
]);

/**
 * When a pending approval expires.
 *
 * @param {any} row - The approval
 * @returns {string} The relative time, or `-` once decided
 */
const expiresCell = row =>
  row.state === 'pending' ? formatTime(row.expiresAt) : '-';

/** @type {Column[]} */
const APPROVAL_COLUMNS = [
  { key: 'ref' },
  { key: 'state' },
  { key: 'kind' },
  { key: 'by', from: 'requestedBy' },
  { key: 'job', from: 'jobId' },
  { key: 'expires', get: expiresCell },
  { key: 'summary', max: 70 },
];

/** @param {Io} io - Streams and environment
 * @param {Command} approvals - Parent command */
const registerChoose = (io, approvals) => {
  const choose = approvals
    .command('choose')
    .argument('<ref>', APPROVAL_REF)
    .argument('<option>', 'exact option label')
    .option('--note <text>', 'return a note with the choice')
    .description('answer a decision request');
  bind(io, clientOptions(choose), async (ctx, ref, option) => {
    const client = await ctx.client();
    const approval = await client.post(`/approvals/${enc(ref)}/choose`, {
      option,
      note: ctx.opts.note,
    });
    ctx.out.result(approval);
  });
};

/**
 * Registers `vespiary approvals`: approvals agents asked humans for.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} program - The root command
 * @returns {void}
 */
export const registerApprovalCommands = (io, program) => {
  const approvals = program
    .command('approvals')
    .description('approvals agents asked humans for');
  const ls = approvals
    .command('ls')
    .alias('list')
    .option(
      '--state <state>',
      'pending (default) or approved, denied, expired, cancelled',
      choice(APPROVAL_STATES, 'state')
    )
    .option('--all', 'every state')
    .option('--job <id>', 'one job')
    .option(
      '--from-expiry <ms>',
      'earliest deadline first, starting at this timestamp',
      intArg({ min: 0 })
    )
    .option('--before <id>', 'entries older than this id')
    .option('--limit <n>', 'how many', intArg({ min: 1, max: 1000 }))
    .description('list approvals');

  bind(io, clientOptions(ls), async ctx => {
    const client = await ctx.client();
    const body = await client.get('/approvals', {
      state: ctx.opts.all ? undefined : (ctx.opts.state ?? 'pending'),
      jobId: ctx.opts.job,
      fromExpiry: ctx.opts.fromExpiry,
      before: ctx.opts.before,
      limit: ctx.opts.limit,
    });

    ctx.out.result(body, data =>
      ctx.out.table(data.approvals, APPROVAL_COLUMNS, {
        empty: 'no approvals',
      })
    );
  });

  const show = approvals
    .command('show')
    .argument('<ref>', APPROVAL_REF)
    .description('show one approval');

  bind(io, clientOptions(show), async (ctx, ref) => {
    const client = await ctx.client();
    const approval = await client.get(`/approvals/${enc(ref)}`);

    ctx.out.result(approval);
  });

  registerChoose(io, approvals);
  registerDecisions(io, approvals);
};

/** @param {Io} io - Streams
 * @param {Command} approvals - Approval commands */
function registerDecisions(io, approvals) {
  for (const [name, past] of DECISIONS) {
    const command = approvals
      .command(name)
      .argument('<ref>', APPROVAL_REF)
      .description(`${name} a pending approval`);

    if (name === 'approve') {
      command
        .option('--three-rounds', 'allow three more review rounds')
        .option('--class-sweep', 'authorize a review class sweep')
        .option(
          '--land-as-is',
          'authorize this review head with MINOR follow-ups'
        );
    }
    bind(io, clientOptions(command), async (ctx, ref) => {
      const client = await ctx.client();
      const flags = /** @type {const} */ ([
        ['landAsIs', 'land'],
        ['threeRounds', 'three'],
        ['classSweep', 'sweep'],
      ]);
      const reviewAction = flags.find(([flag]) => ctx.opts[flag])?.[1];
      const approval = await client.post(
        `/approvals/${enc(ref)}/${name}`,
        reviewAction ? { reviewChoice: reviewAction } : undefined
      );

      ctx.out.result(approval, () =>
        ctx.out.success(`${approval.ref} ${past}: ${approval.summary}`)
      );
    });
  }
}
