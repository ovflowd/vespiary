import { InvalidArgumentError } from 'commander';

import { SESSION_COOKIE, SESSION_COOKIE_INSECURE } from '#api/constants.mjs';
import { invalid } from '#core/errors.mjs';
import { cutText } from '#core/text.mjs';
import { agoInWords } from '#core/time.mjs';

import { enc, intArg } from '../arguments.mjs';
import { LOOPBACK_URL_HOSTS } from '../constants.mjs';
import { bind, clientOptions } from '../context.mjs';
import { readSecret } from '../input.mjs';

/** @import { Tries, Work } from '#git/queue/entry-work.mjs' */
/** @import {Command} from 'commander' */
/** @import {Io,Client,CommandContext} from '../types.d.ts' */
/**
 * Registers `vespiary merge-queue`: jobs in every state.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} program - The root command
 * @returns {void}
 */
export const registerMerge = (io, program) => {
  const merge = program
    .command('merge-queue')
    .description(
      'manage reviewed work (approve or grant with a passkey on the dashboard)'
    );
  registerPolicy(io, merge);
  registerReconcile(io, merge);
  registerGrant(io, merge);
  registerListing(io, merge);
  for (const action of MERGE_ACTIONS) {
    const cmd = merge
      .command(action)
      .description(DESCRIPTIONS[action] ?? `${action} merge queue`)
      .argument('<id>', 'job or project ID');
    if (action === 'add') {
      cmd.option('--confirm-base', 'acknowledge the branch warning for --base');
    }
    cmd
      .option('--base <branch>', 'configured target branch')
      .option(
        '--priority <number>',
        'higher goes first',
        intArg({ min: -1000, max: 1000 })
      )
      .option('--depends <ids>', 'comma-separated job IDs');
    bind(io, clientOptions(cmd), async (ctx, id) => {
      const client = await ctx.client();
      const response = await client.post('/merge-queue', {
        id,
        action,
        priority: ctx.opts.priority,
        depends: ctx.opts.depends?.split(','),
        base: ctx.opts.base,
        confirmBase: ctx.opts.confirmBase,
      });
      ctx.out.result(response, data =>
        ctx.out.line(JSON.stringify(data, null, 2))
      );
    });
  }
};

/** @param {Io} io - Streams
 * @param {Command} merge - Queue command */
function registerListing(io, merge) {
  const cmd = merge
    .command('ls')
    .description('ls merge queue')
    .option('--base <branch>', 'configured target branch')
    .option(
      '--priority <number>',
      'higher goes first',
      intArg({ min: -1000, max: 1000 })
    )
    .option('--depends <ids>', 'comma-separated job IDs')
    .option(
      '--grant-project <id>',
      'preview a landing grant with --base and an owner --session'
    )
    .option(
      '--session <source>',
      'owner passkey session from -, @file or env:NAME'
    );
  bind(io, clientOptions(cmd), async ctx => {
    const queues = await listQueues(ctx);
    ctx.out.result(queues, data => {
      for (const line of compact(data)) {
        ctx.out.line(line);
      }
    });
  });
}

/** Preview eligibility as the same owner who can submit the grant.
 * @param {CommandContext} ctx - Listing and preview options
 * @returns {Promise<any>} Queue listing and optional preview
 */
async function listQueues(ctx) {
  const { grantProject, base, session } = ctx.opts;
  if (grantProject && !session) {
    throw invalid(
      'Provide --session with an owner passkey session to preview a landing grant'
    );
  }
  const query =
    grantProject && base ? { grantProject, grantBase: base } : undefined;
  const client = await ctx.client();
  if (!session) {
    return client.get('/merge-queue', query);
  }
  const options = await passkeyOptions(ctx, client);
  return client.request('GET', '/merge-queue', { ...options, query });
}
/** @param {Io} io - Streams
 * @param {Command} merge - Queue command */
function registerPolicy(io, merge) {
  const settings = merge
    .command('settings')
    .description('read or patch merge queue defaults or project overrides')
    .option('--project <id>', 'Git project')
    .argument('[json]', 'settings patch as JSON');
  bind(io, clientOptions(settings), async (ctx, raw) => {
    const client = await ctx.client();
    const patch = raw === undefined ? undefined : JSON.parse(raw);
    if (
      raw !== undefined &&
      (!patch || typeof patch !== 'object' || Array.isArray(patch))
    ) {
      throw new InvalidArgumentError('Expected a JSON object');
    }
    let value;
    if (ctx.opts.project) {
      const url = `/projects/${enc(ctx.opts.project)}`;
      const project = await client.get(url);
      const overrides = project.providerOverrides;
      value = overrides.mergeQueue ?? {};
      if (patch) {
        value = { ...value, ...patch };
        await client.patch(url, {
          providerOverrides: { ...overrides, mergeQueue: value },
        });
      }
    } else {
      let entry;
      if (patch) {
        entry = await client.patch('/settings/mergeQueue', patch);
      } else {
        entry = await client.get('/settings/mergeQueue');
      }
      value = entry.value;
    }
    ctx.out.result(value, data => ctx.out.line(JSON.stringify(data, null, 2)));
  });
}

/** @param {CommandContext} ctx - Command with a session source
 * @param {Client} client - Explicit dashboard URL
 * @returns {Promise<{headers:{cookie:string,origin:string}}>} Owner session headers */
export async function passkeyOptions(ctx, client) {
  const { target } = client;
  if (target.kind !== 'http' || target.token) {
    throw invalid('Use --url with a fresh passkey session and no API token');
  }
  const url = new URL(target.url);
  const secure = url.protocol === 'https:';
  if (!secure && !LOOPBACK_URL_HOSTS.has(url.hostname)) {
    throw invalid('Use HTTPS for remote passkey sessions');
  }
  if (!ctx.opts.session) {
    throw invalid('Provide --session with a fresh owner passkey session');
  }
  const session = await readSecret({
    io: ctx.io,
    out: ctx.out,
    flag: '--session',
    value: ctx.opts.session,
    label: 'passkey session',
  });
  const cookie = `${
    secure ? SESSION_COOKIE : SESSION_COOKIE_INSECURE
  }=${encodeURIComponent(session)}`;
  return { headers: { cookie, origin: url.origin } };
}

/** @param {Io} io - Streams
 * @param {Command} merge - Queue command */
function registerGrant(io, merge) {
  const cmd = merge
    .command('grant')
    .argument('<project>', 'Git project ID or name')
    .description('authorize the saved landing policy with an owner passkey')
    .requiredOption(
      '--scope <digest>',
      'scope from merge-queue ls --json, or waitingScope with --include-waiting'
    )
    .requiredOption(
      '--session <source>',
      'fresh owner passkey session from -, @file or env:NAME'
    )
    .option('--base <branch>', 'configured target branch')
    .option('--include-waiting', 'also authorize the listed earlier reviews')
    .option(
      '--review-keys <keys>',
      'comma-separated review keys to include from the grant preview'
    );
  bind(io, clientOptions(cmd), async (ctx, id) => {
    const client = await ctx.client();
    const options = await passkeyOptions(ctx, client);
    const { base, scope, includeWaiting } = ctx.opts;
    const result = await client.post(
      '/merge-queue',
      {
        id,
        base,
        scope,
        includeWaiting,
        reviewKeys: ctx.opts.reviewKeys?.split(',').filter(Boolean),
        action: 'grant',
      },
      options
    );
    ctx.out.result(result);
  });
}

const MERGE_ACTIONS = [
  'add',
  'up',
  'down',
  'priority',
  'remove',
  'retry',
  'pause',
  'resume',
  'revoke',
  'automatic',
  'manual',
  'fix',
  'retry-failed',
  'remove-failed',
];
/** @type {Record<string,string>} */
const DESCRIPTIONS = {
  'retry-failed': 'retry every failed entry of a project queue',
  'remove-failed': 'remove every failed entry from a project queue',
};

/** @param {Io} io - Streams
 * @param {Command} merge - Queue command */
function registerReconcile(io, merge) {
  const cmd = merge
    .command('reconcile')
    .argument('<id>', 'reviewed job ID')
    .argument(
      '[outcome]',
      'omit to inspect the remote and see the eligible outcome'
    )
    .description('inspect or confirm a landing with an owner passkey')
    .requiredOption('--candidate <sha>', 'tested commit')
    .requiredOption(
      '--session <source>',
      'fresh owner passkey session ID from -, @file or env:NAME'
    )
    .option('--base <branch>', 'configured target branch');
  bind(io, clientOptions(cmd), async (ctx, id, outcome) => {
    const client = await ctx.client();
    const options = await passkeyOptions(ctx, client);
    const result = await client.post(
      '/merge-queue',
      {
        id,
        action: outcome ? 'reconcile' : 'inspect',
        outcome,
        candidate: ctx.opts.candidate,
        base: ctx.opts.base,
      },
      options
    );
    ctx.out.result(result, data => {
      if (outcome) {
        ctx.out.line('Merge queue reconciled');
      } else {
        ctx.out.line(`Remote tip ${data.tip}`);
        ctx.out.line(`${data.outcome} — ${data.explanation}`);
      }
    });
  });
}
/** @typedef {{landingDenied?:string,batchWith?:string[],work?:Work,tries?:Tries}} Progress */
/** @param {NonNullable<Progress['work']>} work - Job of the queue
 * @returns {string} What it is, how far it got and which job it is */
function job({ job: id, text, since, note }) {
  const ms = since === undefined ? 0 : Date.now() - since;
  const age = ms < 60_000 ? '' : agoInWords(ms);
  const time = age && `, ${age.replace(/ ago$/, '')}`;
  return `[${text}${time} · ${id}]${note ? ` ${note}` : ''}`;
}
/** @param {Progress} entry - Queue entry
 * @returns {string[]} Other members of its batch, the job that works on it, used tries and who has to approve it */
function notes({ batchWith, work, tries, landingDenied }) {
  const limit = tries?.limit ? ` of ${tries.limit}` : '';
  return [
    batchWith?.length ? `[batch with ${batchWith.join(', ')}]` : '',
    tries ? `[try ${tries.used}${limit}]` : '',
    work ? job(work) : '',
    landingDenied ?? '',
  ].filter(Boolean);
}
/**
 * @param {Array<{name:string,base:string,approvalMode?:string,grant?:{until:number},paused:boolean,pauseReason?:string,landingLock?:{owner:string},entries:Array<{id:string,state:string,title?:string,category:string,status:string,branchWarning?:string} & Progress>}>} lanes - Dashboard response
 * @returns {string[]} Queue lines in display order.
 */
export function compact(lanes) {
  if (!lanes.length) {
    return ['No merge queues'];
  }
  return lanes.flatMap(lane => {
    const live = lane.entries.filter(e => e.category !== 'Retired');
    const lines = live.map(e => {
      const line = [
        e.status || e.state,
        e.state === 'landing' ? lane.landingLock?.owner : e.id,
        e.title,
      ]
        .filter(Boolean)
        .join('  ')
        .replaceAll(/\s+/g, ' ');
      return [cutText(line, 160), ...notes(e), e.branchWarning]
        .filter(Boolean)
        .join('  ');
    });
    const reason = lane.pauseReason ? `: ${lane.pauseReason}` : '';
    const paused = lane.paused ? ` (paused${reason})` : '';
    const automatic =
      lane.approvalMode === 'automatic'
        ? ` · automatic landing ${(lane.grant?.until ?? 0) > Date.now() ? 'on' : 'off'}`
        : '';
    return [
      `${lane.name} → ${lane.base}${paused}${automatic} · ${live.length} active · ${lane.entries.length - live.length} retired`,
      ...lines,
    ];
  });
}
