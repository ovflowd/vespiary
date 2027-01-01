// One ACP session for one turn of a job: what is asked of the adapter, what of
// its answers goes into the job's output, and what ends the run.

import { readFile } from 'node:fs/promises';

import { z } from 'zod';

import { unavailable } from '#core/errors.mjs';
import { claudeFailed } from '#web/lib/provider-lines.mjs';

import { FALLBACK_RECORD, MODE_REACH, RAW_MESSAGES } from './constants.mjs';

/** @import { createAcpClient } from './client.mjs' */
/** @import { Session } from './flags.mjs' */
/** @typedef {ReturnType<typeof createAcpClient>} Client */
/** @typedef {(record: Record<string, unknown>) => void} Print */

const initialized = z.looseObject({ protocolVersion: z.literal(1) });
const opened = z.looseObject({ sessionId: z.string().min(1) });
const moded = z.looseObject({
  modes: z.looseObject({ currentModeId: z.string() }),
});
const ended = z.looseObject({ stopReason: z.string() });

/**
 * Whether a record of the adapter goes into the job's output. The CLI does not
 * print back its own prompt, and only the bridge says that it fell back.
 *
 * @param {any} message - The SDK message
 * @returns {boolean} True for one the CLI would print
 */
const printed = message =>
  Boolean(message) &&
  message.type !== FALLBACK_RECORD &&
  !(message.type === 'user' && message.isReplay);

/**
 * Nobody can be asked, so a call that needs approval is refused, as in
 * `claude -p`. Never picks an option that allows.
 *
 * @param {string} method - A request of the adapter
 * @param {any} params - Its parameters
 * @returns {unknown} The refusal, or undefined for any other request
 */
const refuse = (method, params) => {
  if (method !== 'session/request_permission') {
    return undefined;
  }
  const refusal = params?.options?.find(
    (/** @type {any} */ option) => option?.kind === 'reject_once'
  );

  return {
    outcome: refusal
      ? { outcome: 'selected', optionId: refusal.optionId }
      : { outcome: 'cancelled' },
  };
};

/**
 * What the run prints and what may end it early, from what the adapter sends.
 *
 * @param {Session} session - What the run may have
 * @param {Print} print - Writes one record of the job's output
 * @returns {{ sessionId: string | null, reported: string | null,
 * result: Record<string, any> | null, widen: (error: Error) => void,
 * onNotification: (method: string, params: any) => void,
 * onRequest: (method: string, params: any) => unknown }} The turn
 */
export const createTurn = (session, print) => {
  let stopped = false;

  const ceiling = /** @type {number} */ (MODE_REACH.get(session.mode));

  /**
   * Ends the run when the agent says it may do more than the run may. It may
   * narrow its own mode, as the CLI does for a model without `auto`.
   *
   * @param {string} mode - The mode the agent says it is in
   * @returns {boolean} Whether the run goes on
   */
  const allowed = mode => {
    const reach = MODE_REACH.get(mode);
    if (reach === undefined || reach > ceiling) {
      stopped = true;
      turn.widen(
        unavailable(`the agent changed its permission mode to ${mode}`)
      );
    }
    return !stopped;
  };

  /** @param {any} update - A `session/update` of the adapter */
  const modeUpdate = update => {
    if (update?.sessionUpdate !== 'current_mode_update') {
      return;
    }
    turn.reported = update.currentModeId;
    if (turn.sessionId) {
      allowed(update.currentModeId);
    }
  };

  /** @param {any} params - A `_claude/sdkMessage` of the adapter */
  const record = params => {
    const { sessionId, message } = params ?? {};
    const ours = !stopped && turn.sessionId && sessionId === turn.sessionId;
    if (!ours || !printed(message)) {
      return;
    }
    if (message.type === 'system' && message.permissionMode) {
      if (!allowed(message.permissionMode)) {
        return;
      }
    }
    if (message.type === 'result') {
      turn.result = message;
    }
    print(message);
  };

  const turn = {
    /** @type {string | null} */
    sessionId: null,
    /** @type {string | null} */
    reported: null,
    /** @type {Record<string, any> | null} */
    result: null,
    /** @type {(error: Error) => void} */
    widen: () => {},
    /**
     * @param {string} method - The notification
     * @param {any} params - Its parameters
     */
    onNotification(method, params) {
      if (method === 'session/update') {
        modeUpdate(params?.update);
      } else if (method === '_claude/sdkMessage') {
        record(params);
      }
    },
    onRequest: refuse,
  };

  return turn;
};

/**
 * The parameters that give the adapter's Claude Code what the CLI's flags gave
 * it. Settings and MCP go as paths: a server given the ACP way has its token
 * in the adapter's hands, and it has put it on the command line.
 *
 * @param {Session} session - What the run asks for
 * @returns {Promise<Record<string, unknown>>} For `session/new` or `resume`
 */
const sessionParams = async session => {
  const texts = [];
  for (const file of session.promptFiles) {
    const text = await readFile(file, 'utf8');
    texts.push(text);
  }
  const options = {
    settingSources: ['user'],
    strictMcpConfig: true,
    extraArgs: {
      ...(session.settings && { settings: session.settings }),
      ...(session.mcpConfig && { 'mcp-config': session.mcpConfig }),
    },
    ...(session.model && { model: session.model }),
    ...(session.effort && { effort: session.effort }),
    allowDangerouslySkipPermissions: session.mode === 'bypassPermissions',
    askWhenAutoModeCannotCheck: false,
  };

  return {
    cwd: process.cwd(),
    mcpServers: [],
    additionalDirectories: session.addDirs,
    _meta: {
      ...(texts.length && { systemPrompt: { append: texts.join('\n\n') } }),
      claudeCode: { emitRawSDKMessages: RAW_MESSAGES, options },
    },
  };
};

/**
 * Starts or continues the session and puts it in the run's permission mode.
 *
 * @param {Client} client - The adapter
 * @param {Session} session - What the run asks for
 * @param {ReturnType<typeof createTurn>} turn - Hears what mode it reports
 * @returns {Promise<string>} The session id
 */
export const openSession = async (client, session, turn) => {
  const hello = await client.request('initialize', {
    protocolVersion: 1,
    clientCapabilities: {
      fs: { readTextFile: false, writeTextFile: false },
      terminal: false,
    },
  });
  initialized.parse(hello);
  const params = await sessionParams(session);
  const [method, extra] = session.resume
    ? ['session/resume', { sessionId: session.resume }]
    : ['session/new', {}];
  const started = await client.request(method, { ...params, ...extra });
  moded.parse(started);
  const sessionId = session.resume ?? opened.parse(started).sessionId;

  turn.reported = null;
  await client.request('session/set_mode', {
    sessionId,
    modeId: session.mode,
  });
  if (turn.reported !== null && turn.reported !== session.mode) {
    throw unavailable(`the adapter cannot use the mode ${session.mode}`);
  }

  return sessionId;
};

/**
 * Sends the prompt and follows the turn. From here on nothing runs twice: a
 * failure is the job's.
 *
 * @param {Client} client - The adapter
 * @param {ReturnType<typeof createTurn>} turn - The turn, its session open
 * @param {{ prompt: string, print: Print }} io - The prompt and the output
 * @returns {Promise<number>} The exit code, as the CLI would give it
 */
export const runTurn = async (client, turn, { prompt, print }) => {
  const { sessionId } = turn;
  /** @type {PromiseWithResolvers<never>} */
  const widened = Promise.withResolvers();
  turn.widen = widened.reject;

  try {
    const answer = await Promise.race([
      client.request('session/prompt', {
        sessionId,
        prompt: [{ type: 'text', text: prompt }],
      }),
      widened.promise,
    ]);
    const { stopReason } = ended.parse(answer);
    if (!turn.result) {
      throw unavailable(`the turn ended (${stopReason}) without a result`);
    }

    return claudeFailed(turn.result) || stopReason === 'cancelled' ? 1 : 0;
  } catch (error) {
    client.notify('session/cancel', { sessionId });
    if (!turn.result || !claudeFailed(turn.result)) {
      print({ type: 'error', message: /** @type {Error} */ (error).message });
    }

    return 1;
  }
};
