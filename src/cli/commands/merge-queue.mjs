import { InvalidArgumentError } from 'commander';

import { SESSION_COOKIE, SESSION_COOKIE_INSECURE } from '#api/constants.mjs';
import { invalid } from '#core/errors.mjs';

import { enc, intArg } from '../arguments.mjs';
import { LOOPBACK_URL_HOSTS } from '../constants.mjs';
import { bind, clientOptions } from '../context.mjs';
import { readSecret } from '../input.mjs';
/** @import {Command} from 'commander' */
/** @import {Io} from '../types.d.ts' */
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
  for (const action of MERGE_ACTIONS) {
    const cmd = merge.command(action).description(`${action} merge queue`);
    if (action !== 'ls') {
      cmd.argument('<id>', 'job or project ID');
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
      let response;
      if (action === 'ls') {
        response = await client.get('/merge-queue');
      } else {
        response = await client.post('/merge-queue', {
          id,
          action,
          priority: ctx.opts.priority,
          depends: ctx.opts.depends?.split(','),
          base: ctx.opts.base,
        });
      }
      ctx.out.result(response, data => {
        if (action !== 'ls') {
          ctx.out.line(JSON.stringify(data, null, 2));
          return;
        }
        for (const line of compact(data)) {
          ctx.out.line(line);
        }
      });
    });
  }
};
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

const MERGE_ACTIONS = [
  'ls',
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
];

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
    const { target } = client;
    if (target.kind !== 'http' || target.token) {
      throw invalid('Use --url with a fresh passkey session and no API token');
    }
    const url = new URL(target.url);
    const secure = url.protocol === 'https:';
    if (!secure && !LOOPBACK_URL_HOSTS.has(url.hostname)) {
      throw invalid('Use HTTPS for remote passkey sessions');
    }
    const session = await readSecret({
      io,
      out: ctx.out,
      flag: '--session',
      value: ctx.opts.session,
      label: 'passkey session',
    });
    const cookie = `${
      secure ? SESSION_COOKIE : SESSION_COOKIE_INSECURE
    }=${encodeURIComponent(session)}`;
    const result = await client.post(
      '/merge-queue',
      {
        id,
        action: outcome ? 'reconcile' : 'inspect',
        outcome,
        candidate: ctx.opts.candidate,
        base: ctx.opts.base,
      },
      { headers: { cookie, origin: url.origin } }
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
/** @typedef {{batchWith?:string[],attempt?:number,limit?:number,gate?:{attempts:number,limit?:number}}} Progress */
/** @param {string} label - What repeats
 * @param {number} count - Used attempts
 * @param {number|undefined} max - Budget */
const used = (label, count, max) =>
  `[${label} ${count}${max ? ` of ${max}` : ''}]`;
/** @param {Progress} entry - Queue entry
 * @returns {string[]} Other members of its batch and used attempts */
function notes({ batchWith, attempt, limit, gate }) {
  return [
    batchWith?.length ? `[batch with ${batchWith.join(', ')}]` : '',
    attempt ? used('attempt', attempt, limit) : '',
    gate?.attempts ? used('check repair', gate.attempts, gate.limit) : '',
  ].filter(Boolean);
}
/** @param {Array<{name:string,base:string,paused:boolean,pauseReason?:string,landingLock?:{owner:string},entries:Array<{id:string,state:string,title?:string,category:string,status:string} & Progress>}>} lanes - Dashboard response */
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
        .replaceAll(/\s+/g, ' ')
        .slice(0, 160);
      return [line, ...notes(e)].join('  ');
    });
    const reason = lane.pauseReason ? `: ${lane.pauseReason}` : '';
    const paused = lane.paused ? ` (paused${reason})` : '';
    return [
      `${lane.name} → ${lane.base}${paused} · ${live.length} active · ${lane.entries.length - live.length} retired`,
      ...lines,
    ];
  });
}
