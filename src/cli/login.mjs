import { setTimeout as sleep } from 'node:timers/promises';

import { enc } from './arguments.mjs';
import { LOGIN_POLL_MS } from './constants.mjs';
import { readSecret } from './input.mjs';
import { onInterrupt } from './interrupt.mjs';
import { isInteractive } from './io.mjs';
import { CliExit } from './prompts.mjs';
import { printSignInQr } from './sign-in-qr.mjs';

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

/** States in which a sign-in waits for the person. */
const WAITING_STATES = new Set(['waiting_for_user', 'waiting_for_code']);

/**
 * Shows the link to open in a browser and the code to enter there, if any.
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
  }
};

/**
 * Says what the sign-in waits for: a code to paste, or the person finishing
 * in the browser.
 *
 * @param {CommandContext} ctx - The command context
 * @param {string} state - A waiting state
 * @returns {void}
 */
const showWaiting = (ctx, state) => {
  if (state === 'waiting_for_code') {
    tell(ctx, 'Sign in, then paste the code the page shows.');
  } else {
    tell(ctx, ctx.out.style('dim', 'Waiting for you to finish there…'));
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
 * Reads a pasted code and sends it. A code the daemon rejects as malformed is
 * asked for again on a terminal; from a pipe there is no second line to read,
 * so the error ends the sign-in.
 *
 * @param {CommandContext} ctx - The command context
 * @param {Client} client - The daemon
 * @param {{ path: string, session: any }} target - The session's path and
 * its state
 * @returns {Promise<any>} The sign-in after the code, or unchanged when the
 * code was rejected
 */
const sendCode = async (ctx, client, { path, session }) => {
  const code = await readCode(ctx);

  try {
    const next = await client.post(`${path}/code`, { code });
    tell(ctx, ctx.out.style('dim', 'Checking the code…'));

    return next;
  } catch (error) {
    const retry =
      /** @type {any} */ (error)?.code === 'E_INVALID' &&
      ctx.io.stdin.isTTY &&
      isInteractive(ctx.io);

    if (!retry) {
      throw error;
    }

    ctx.out.warn(/** @type {Error} */ (error).message);

    return session;
  }
};

/**
 * Follows a sign-in until it ends: shows the link and code once each (and
 * with `--qr` the link's QR code), says what it waits for whenever that
 * changes (a paste flow shows its link before the CLI asks for the code),
 * takes a pasted code, polls the state.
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
  let told = '';
  /** @type {string | null} */
  let drawn = null;

  while (!FINAL_STATES.has(session.state)) {
    const steps = `${session.url}\n${session.userCode}`;

    if (session.url && steps !== shown) {
      shown = steps;
      told = '';
      showSteps(ctx, session);
    }

    if (ctx.opts.qr && session.url && session.url !== drawn) {
      drawn = session.url;
      await printSignInQr(ctx, client, `${path}/qr`);
    }

    const waiting = WAITING_STATES.has(session.state);

    if (session.url && waiting && session.state !== told) {
      told = session.state;
      showWaiting(ctx, session.state);
    }

    if (session.state === 'waiting_for_code') {
      session = await sendCode(ctx, client, { path, session });
      continue;
    }

    await sleep(LOGIN_POLL_MS, undefined, { signal });
    session = await client.get(path);
  }

  return session;
};

/**
 * Cancels a sign-in this command stops following, so it does not hold the
 * account until it times out. One that ended meanwhile is fine.
 *
 * @param {Client} client - The daemon
 * @param {string} id - The session id
 * @returns {Promise<void>}
 */
const abandon = async (client, id) => {
  try {
    await client.delete(`/login-sessions/${enc(id)}`);
  } catch {
    // It ended, expired or the daemon went away: nothing is left to stop.
  }
};

/**
 * Cancels whatever sign-in of an account is running, whoever started it.
 *
 * @param {CommandContext} ctx - The command context
 * @param {Client} client - The daemon
 * @param {string} id - The account
 * @returns {Promise<void>}
 */
export const cancelLogin = async (ctx, client, id) => {
  const session = await client.delete(`/accounts/${enc(id)}/login`);

  ctx.out.result(session, () => {
    ctx.out.success(`cancelled the sign-in of ${id}`);
  });
};

/**
 * Signs an account in through the daemon, which runs the provider's own login
 * on its node. Opens nothing: the person opens the link wherever they like.
 * Any way out before the end (Ctrl-C, a cancelled prompt, an error) cancels
 * the sign-in.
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
    await abandon(client, started.id);

    if (!interrupt.signal.aborted) {
      throw error;
    }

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
