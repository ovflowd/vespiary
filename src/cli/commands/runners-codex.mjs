import { setTimeout as sleep } from 'node:timers/promises';

import { unavailable } from '#core/errors.mjs';

import { enc, examples, intArg } from '../arguments.mjs';
import { LOGIN_POLL_MS } from '../constants.mjs';
import { bind, clientOptions } from '../context.mjs';

/** @import { Command } from 'commander' */
/** @import { CommandContext, Io } from '../types.d.ts' */

const INSTANCE = 'pool name or id, or <pool>/<n> for one instance';

/** Sign-in states that do not change any more. */
const FINAL = new Set(['done', 'failed', 'none']);

/** How long `runners login` follows a sign-in: Codex's code lasts 15 min. */
const LOGIN_FOLLOW_MS = 16 * 60 * 1000;

/**
 * Splits `<pool>/<n>` into its parts.
 *
 * @param {string} target - The pool, or pool and instance
 * @returns {{ pool: string, slot: number | undefined }} The parts
 */
const parseInstance = target => {
  const match = /^(.+)\/(\d+)$/.exec(target);

  return match
    ? { pool: String(match[1]), slot: Number(match[2]) }
    : { pool: target, slot: undefined };
};

/**
 * Writes a line that is not the result: to stderr under `--json`, so stdout
 * stays one JSON document.
 *
 * @param {CommandContext} ctx - The command context
 * @param {string} text - The line
 * @returns {void}
 */
const tell = (ctx, text) => {
  if (ctx.out.json) {
    ctx.io.stderr.write(`${text}\n`);
  } else {
    ctx.out.line(text);
  }
};

/**
 * Registers `runners pair`: a short-lived code to pair a device with one
 * Codex instance, shown once.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} runners - The `runners` command
 * @returns {void}
 */
const registerPair = (io, runners) => {
  const pair = runners
    .command('pair')
    .argument('<target>', INSTANCE)
    .description(
      'show a short-lived code that pairs a device with a Codex instance (experimental; shown once)'
    );

  examples(pair, ['vespiary runners pair codex-gpu/1']);
  bind(io, clientOptions(pair), async (ctx, target) => {
    const { pool, slot } = parseInstance(target);
    const client = await ctx.client();
    const body = await client.post(`/runners/${enc(pool)}/pair`, { slot });

    ctx.out.result(body, data => {
      ctx.out.line(
        `Pairing code for ${data.pool}/${data.slot}: ${ctx.out.style('bold', data.code)}`
      );
      ctx.out.line(
        ctx.out.style(
          'dim',
          `Enter it in the Codex app signed in to the same ChatGPT account, before ${new Date(data.expiresAt).toLocaleTimeString()}. It is not shown again.`
        )
      );
    });
  });
};

/**
 * Follows a sign-in until it is done or failed, showing its link and code
 * once.
 *
 * @param {CommandContext} ctx - The command context
 * @param {{ path: string, slot: number | undefined, view: any }} started - The
 * sign-in's route, instance and first view
 * @returns {Promise<any>} The last view
 */
const follow = async (ctx, started) => {
  const client = await ctx.client();
  const deadline = Date.now() + (ctx.opts.timeout ?? LOGIN_FOLLOW_MS);
  let view = started.view;
  let shown = false;

  while (!FINAL.has(view.state) && Date.now() < deadline) {
    if (!shown && view.url) {
      shown = true;
      tell(ctx, 'Open this link in a browser, on any device:');
      tell(ctx, `  ${view.url}`);
      tell(ctx, 'and enter this code:');
      tell(ctx, `  ${ctx.out.style('bold', view.userCode ?? '')}`);
      tell(ctx, ctx.out.style('dim', 'Waiting for you to finish there…'));
    }

    await sleep(LOGIN_POLL_MS);
    view = await client.get(started.path, { slot: started.slot });
  }

  return view;
};

/**
 * Registers `runners login`: signs one Codex instance in to ChatGPT with a
 * device code, into that instance's own CODEX_HOME.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} runners - The `runners` command
 * @returns {void}
 */
const registerLogin = (io, runners) => {
  const login = runners
    .command('login')
    .argument('<target>', INSTANCE)
    .option('--status', 'only show where its sign-in is')
    .option(
      '--timeout <ms>',
      'how long to wait for you to finish',
      intArg({ min: 1000, max: LOGIN_FOLLOW_MS })
    )
    .description(
      'sign a Codex instance in to its ChatGPT account with a device code (experimental; one login per instance)'
    );

  examples(login, [
    'vespiary runners login codex-gpu/1',
    'vespiary runners login codex-gpu/1 --status',
  ]);
  bind(io, clientOptions(login), async (ctx, target) => {
    const { pool, slot } = parseInstance(target);
    const client = await ctx.client();
    const path = `/runners/${enc(pool)}/login`;

    if (ctx.opts.status) {
      const view = await client.get(path, { slot });

      ctx.out.result(view, data =>
        ctx.out.line(`${data.pool}/${data.slot}: ${data.state}`)
      );

      return;
    }

    const view = await client.post(path, { slot });
    const last = await follow(ctx, { path, slot, view });

    if (last.state === 'failed') {
      throw unavailable(`the sign-in failed: ${last.detail ?? 'unknown'}`);
    }

    ctx.out.result(last, data =>
      data.state === 'done'
        ? ctx.out.success(
            `${data.pool}/${data.slot} is signed in; if it was running, restart its pool to use the login`
          )
        : ctx.out.warn(
            `still ${data.state}: run vespiary runners login ${target} again to check`
          )
    );
  });
};

/**
 * Registers the Codex-only runner commands: `pair` and `login`.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} runners - The `runners` command
 * @returns {void}
 */
export const registerCodexRunnerCommands = (io, runners) => {
  registerPair(io, runners);
  registerLogin(io, runners);
};
