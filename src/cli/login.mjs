import { setTimeout as sleep } from 'node:timers/promises';

import { enc } from './arguments.mjs';
import { LOGIN_POLL_MS } from './constants.mjs';
import { readSecret } from './input.mjs';
import { onInterrupt } from './interrupt.mjs';
import { CliExit } from './prompts.mjs';

/** @import { Client, CommandContext } from './types.d.ts' */

/** States a sign-in does not leave. */
const FINAL_STATES = new Set(['done', 'failed', 'expired', 'cancelled']);

/** Exit code of a command stopped with Ctrl-C. */
const INTERRUPTED = 130;

/**
 * Prints a line meant for the person signing in: stdout normally, stderr with
 * `--json` so stdout stays one JSON document.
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
 * Shows what the person has to do in their browser, once per link and code.
 *
 * @param {CommandContext} ctx - The command context
 * @param {any} session - The sign-in
 * @returns {void}
 */
const showSteps = (ctx, session) => {
  tell(ctx, 'Open this link in a browser, on any device:');
  tell(ctx, `  ${session.url}`);

  if (session.userCode) {
    tell(ctx, 'and enter this code:');
    tell(ctx, `  ${ctx.out.style('bold', session.userCode)}`);
    tell(ctx, ctx.out.style('dim', 'Waiting for you to finish there…'));
  } else {
    tell(ctx, 'Sign in, then paste the code the page shows.');
  }
};

/**
 * Reads the code the sign-in page showed: a hidden prompt on a terminal, else
 * a line on stdin.
 *
 * @param {CommandContext} ctx - The command context
 * @returns {Promise<string>} The code
 */
const readCode = ctx =>
  readSecret({
    io: ctx.io,
    out: ctx.out,
    flag: 'the code',
    value: '-',
    label: 'Code from the sign-in page',
  });

/**
 * Follows a sign-in until it ends: shows the link and code, takes a pasted
 * code, polls the state.
 *
 * @param {CommandContext} ctx - The command context
 * @param {Client} client - The daemon
 * @param {any} started - The new sign-in
 * @param {AbortSignal} signal - Aborts on Ctrl-C
 * @returns {Promise<any>} The ended sign-in
 */
const follow = async (ctx, client, started, signal) => {
  const path = `/login-sessions/${enc(started.id)}`;
  let session = started;
  let shown = '';

  while (!FINAL_STATES.has(session.state)) {
    const steps = `${session.url}\n${session.userCode}`;

    if (session.url && steps !== shown) {
      shown = steps;
      showSteps(ctx, session);
    }

    if (session.state === 'waiting_for_code') {
      const code = await readCode(ctx);
      session = await client.post(`${path}/code`, { code });
      tell(ctx, ctx.out.style('dim', 'Checking the code…'));
      continue;
    }

    await sleep(LOGIN_POLL_MS, undefined, { signal });
    session = await client.get(path);
  }

  return session;
};

/**
 * Signs an account in through the daemon, which runs the provider's own login
 * on its node. Opens nothing: the person opens the link wherever they like.
 * Ctrl-C cancels the sign-in.
 *
 * @param {CommandContext} ctx - The command context
 * @param {Client} client - The daemon
 * @param {{ id: string, method?: string }} target - The account and method
 * @returns {Promise<void>}
 */
export const runGuidedLogin = async (ctx, client, { id, method }) => {
  const started = await client.post(
    `/accounts/${enc(id)}/login`,
    method ? { method } : {}
  );
  tell(
    ctx,
    ctx.out.style(
      'dim',
      `Signing ${id} in on ${client.describe()} (${started.method})…`
    )
  );
  using interrupt = onInterrupt();
  let session;

  try {
    session = await follow(ctx, client, started, interrupt.signal);
  } catch (error) {
    if (!interrupt.signal.aborted) {
      throw error;
    }

    await client.delete(`/login-sessions/${enc(started.id)}`);
    tell(ctx, 'Sign-in cancelled.');
    throw new CliExit(INTERRUPTED);
  }

  ctx.out.result(session, data => {
    const detail = data.detail ? `: ${data.detail}` : '';

    if (data.state === 'done') {
      ctx.out.success(`${id} is signed in${detail}`);
    } else {
      ctx.out.error(`sign-in ${data.state}${detail}`);
    }
  });

  if (session.state !== 'done') {
    throw new CliExit(1);
  }
};
