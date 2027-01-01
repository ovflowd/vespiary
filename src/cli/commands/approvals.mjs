import { changeLines } from '#web/lib/landing-change.mjs';
import { visibleText } from '#web/lib/visible-text.mjs';

import { choice, enc, intArg } from '../arguments.mjs';
import { APPROVAL_STATES } from '../constants.mjs';
import { bind, clientOptions } from '../context.mjs';
import { formatTime } from '../format.mjs';
import { listViewOf } from '../jobs.mjs';
import { passkeyOptions } from '../passkey-session.mjs';

/** @import { Command } from 'commander' */
/** @import { Column, Io } from '../types.d.ts' */

const APPROVAL_REF = 'approval ref, e.g. K7Q2';

const DECISIONS = /** @type {const} */ ([
  ['approve', 'approved'],
  ['deny', 'denied'],
  ['cancel', 'cancelled'],
  ['dismiss', 'dismissed'],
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
  { key: 'summary', max: 70, format: 'said' },
];

/** @param {{ref:string,landingDenied?:string,approveDenied?:string}[]} rows - Listed approvals
 * @returns {string[]} Why some of them cannot be approved from here */
const deniedLines = rows =>
  rows.flatMap(({ ref, landingDenied, approveDenied }) => {
    const reason = landingDenied ?? approveDenied;

    return reason ? [`${ref}: ${reason}`] : [];
  });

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
      view: listViewOf(ctx),
      state: ctx.opts.all ? undefined : (ctx.opts.state ?? 'pending'),
      jobId: ctx.opts.job,
      fromExpiry: ctx.opts.fromExpiry,
      before: ctx.opts.before,
      limit: ctx.opts.limit,
    });

    ctx.out.result(body, data => {
      ctx.out.table(data.approvals, APPROVAL_COLUMNS, {
        empty: 'no approvals',
      });
      deniedLines(data.approvals).forEach(line => ctx.out.line(line));
    });
  });

  const show = approvals
    .command('show')
    .argument('<ref>', APPROVAL_REF)
    .description('show one approval');

  bind(io, clientOptions(show), async (ctx, ref) => {
    const client = await ctx.client();
    const approval = await client.get(`/approvals/${enc(ref)}`);

    ctx.out.result(approval, data => {
      // A yes may follow, so nothing in it may be hidden.
      ctx.out.yaml(data, visibleText);

      for (const line of changeLines(data)) {
        ctx.out.line(line);
      }
    });
  });

  registerChoose(io, approvals);
  registerDecisions(io, approvals);
  registerStandingRules(io, approvals);
  registerBulk(io, approvals);
};

/** @param {Io} io - Streams
 * @param {Command} approvals - Approval commands */
function registerBulk(io, approvals) {
  const decide = approvals
    .command('bulk-decide')
    .argument('<action>', 'deny, cancel, dismiss, review, land or choose')
    .argument('<ids...>', 'approval ids or references')
    .option('--review-choice <choice>', 'another, three, sweep or land')
    .option('--option <label>', 'shared decision option')
    .option('--note <text>', 'note for each decision option')
    .option(
      '--session <source>',
      'for land, fresh passkey session from -, @file or env:NAME'
    )
    .description('apply one explicit decision to selected requests');
  bind(io, clientOptions(decide), async (ctx, action, ids) => {
    const client = await ctx.client();
    const { reviewChoice, option, note } = ctx.opts;
    let options;
    const lands =
      action === 'land' && !('token' in client.target && client.target.token);
    if (lands || (action === 'review' && reviewChoice === 'land')) {
      options = await passkeyOptions(ctx, client);
    }
    const result = await client.post(
      '/approvals/bulk-decide',
      {
        ids,
        action,
        reviewChoice,
        option,
        note,
      },
      options
    );
    ctx.out.result(result);
  });
  const bulk = approvals
    .command('bulk-approve')
    .argument('<ids...>', 'approval ids or references')
    .description('approve selected requests using their defaults');
  bind(io, clientOptions(bulk), async (ctx, ids) => {
    const client = await ctx.client();
    const result = await client.post('/approvals/bulk-approve', { ids });
    ctx.out.result(result);
  });
}

/** @param {Io} io - Streams
 * @param {Command} approvals - Approval commands */
function registerDecisions(io, approvals) {
  for (const [name, past] of DECISIONS) {
    const command = approvals
      .command(name)
      .argument('<ref>', APPROVAL_REF)
      .description(
        name === 'dismiss'
          ? 'close a pending approval without answering it'
          : `${name} a pending approval`
      );

    if (name === 'approve') {
      command
        .option(
          '--session <source>',
          'for --land-as-is, fresh passkey session from -, @file or env:NAME'
        )
        .option('--three-rounds', 'allow three more review rounds')
        .option('--class-sweep', 'authorize a review class sweep')
        .option(
          '--land-as-is',
          'accept findings, file follow-ups and queue this commit with --session'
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
      let options;
      let confirm;
      const path = `/approvals/${enc(ref)}`;
      if (reviewAction === 'land') {
        options = await passkeyOptions(ctx, client);
        const pending = await client.request('GET', path, options);
        confirm = pending.ref;
      }
      const approval = await client.post(
        `${path}/${name}`,
        reviewAction
          ? { reviewChoice: reviewAction, ...(options && { confirm }) }
          : undefined,
        options
      );

      ctx.out.result(approval, () =>
        ctx.out.success(`${approval.ref} ${past}: ${approval.summary}`)
      );
    });
  }
}

/** @param {Io} io - Streams
 * @param {Command} approvals - Approval commands */
function registerStandingRules(io, approvals) {
  const standing = approvals
    .command('standing')
    .description('manage owner standing approvals');
  const list = standing.command('list').description('list standing approvals');
  bind(io, clientOptions(list), async ctx => {
    const client = await ctx.client();
    const result = await client.get('/standing-approvals');
    ctx.out.result(result);
  });

  for (const action of ['create', 'edit']) {
    const command = standing
      .command(action)
      .description(`${action} a standing approval`);
    if (action === 'edit') {
      command.argument('<id>', 'rule id');
    }
    command
      .requiredOption('--owner <id>', 'authorizing owner id')
      .requiredOption(
        '--kind <kind>',
        'review escalation',
        choice(['reviewer-failed', 'structured-invalid', 'round-limit'], 'kind')
      )
      .requiredOption('--projects <ids>', 'comma-separated project ids')
      .requiredOption(
        '--rounds <n>',
        'total review attempt ceiling',
        intArg({ min: 1, max: 1000 })
      )
      .requiredOption('--until <time>', 'expiration as an ISO timestamp');
    bind(io, clientOptions(command), async (ctx, id) => {
      const client = await ctx.client();
      const path = id
        ? `/standing-approvals/${enc(id)}`
        : '/standing-approvals';
      const result = await client.post(path, {
        ownerId: ctx.opts.owner,
        kind: ctx.opts.kind,
        projectIds: ctx.opts.projects.split(','),
        maxRounds: ctx.opts.rounds,
        expiresAt: Date.parse(ctx.opts.until),
      });
      ctx.out.result(result);
    });
  }

  const revoke = standing
    .command('revoke')
    .argument('<id>', 'rule id')
    .description('revoke a standing approval');
  bind(io, clientOptions(revoke), async (ctx, id) => {
    const client = await ctx.client();
    const result = await client.request(
      'DELETE',
      `/standing-approvals/${enc(id)}`
    );
    ctx.out.result(result);
  });
}
