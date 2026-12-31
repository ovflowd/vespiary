import { isVendorUrl } from '#core/net.mjs';
import { scrubText } from '#core/scrub.mjs';

import { LOGIN_URL_MAX_LENGTH } from './constants.mjs';

/**
 * @import {
 *   LoginFlow,
 *   LoginOutput,
 *   LoginSessionView,
 *   LoginState,
 * } from './types.d.ts'
 */
/** @import { LoginSession } from './login-sessions.mjs' */
/** @import { LoginAnswer } from './primary-logins.mjs' */

/** States a sign-in does not leave. */
export const FINAL_STATES = new Set(['done', 'failed', 'expired', 'cancelled']);

/** How long the CLI may take to exit after it said it succeeded. */
const SUCCESS_EXIT_GRACE_MS = 5_000;

/**
 * Keep terminal strings private across reads, including split ESC pairs.
 * An unfinished or corrupt string hides the rest of that stream.
 *
 * @returns {(chunk: string) => string} Visible output for each chunk
 */
export const stripTerminalStrings = () => {
  let hidden = false;
  let osc = false;
  let escape = false;
  let corrupt = false;

  return chunk => {
    let visible = '';
    for (const char of chunk) {
      if (corrupt) {
        break;
      }
      if (hidden) {
        corrupt = char === '\ufffd';
        if (
          char === '\u009c' ||
          (osc && char === '\u0007') ||
          (escape && char === '\\')
        ) {
          hidden = false;
        }
      } else if (escape && 'PX]^_'.includes(char)) {
        hidden = true;
        osc = char === ']';
      } else if ('\u0090\u0098\u009d\u009e\u009f\ufffd'.includes(char)) {
        hidden = true;
        osc = char === '\u009d';
      } else {
        if (escape) {
          visible += '\u001b';
        }
        if (char !== '\u001b') {
          visible += char;
        }
      }
      escape = char === '\u001b';
    }

    return visible;
  };
};

// oxlint-disable-next-line no-control-regex
const ANSI_PATTERN = /(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]|\u001b[@-_]/g;

// oxlint-disable-next-line no-control-regex
const CONTROL_PATTERN = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

/** An https link; the characters are RFC 3986's, nothing else. */
const URL_PATTERN =
  /https:\/\/[A-Za-z0-9.-]+(?::\d{1,5})?\/[\w\-.~:/?#[\]@!$&'()*+,;=%]*/g;

/** Punctuation a sentence puts after a link, not part of it. */
const TRAILING_PUNCTUATION = /[.,;:!?'")\]]+$/;

/** How far after the code's label a device code may be. */
const CODE_WINDOW = 200;

/**
 * The CLI's output as plain text: no escape sequences, no control characters
 * but newlines, and carriage returns as newlines.
 *
 * @param {string} text - What the CLI printed
 * @returns {string} The plain text
 */
export const plainText = text =>
  stripTerminalStrings()(text)
    .replaceAll(ANSI_PATTERN, '')
    .replaceAll('\r\n', '\n')
    .replaceAll('\r', '\n')
    .replaceAll(CONTROL_PATTERN, '');

/**
 * The last link in the output that points at one of the flow's hosts. A TUI
 * redraws, so the newest one counts; any other link is ignored, so a CLI
 * that was tampered with cannot send people elsewhere.
 *
 * @param {string} text - The plain output
 * @param {LoginFlow} flow - The allowed hosts and matching rule
 * @returns {string | null} The link, or null when there is none
 */
const verificationUrl = (text, flow) => {
  let found = null;

  for (const match of text.matchAll(URL_PATTERN)) {
    const candidate = match[0].replace(TRAILING_PUNCTUATION, '');

    if (candidate.length > LOGIN_URL_MAX_LENGTH) {
      continue;
    }

    const url = URL.parse(candidate);

    if (url && isVendorUrl(url, flow.urlHosts, { exact: flow.exactHost })) {
      found = url.href;
    }
  }

  return found;
};

/**
 * The device code that follows the flow's label, such as Codex's "one-time
 * code", within a short window so a code-like word elsewhere never counts.
 *
 * @param {string} text - The plain output
 * @param {LoginFlow} flow - The flow
 * @returns {string | null} The code, or null when none is shown yet
 */
const deviceCode = (text, flow) => {
  if (!flow.userCode || !flow.userCodeAfter) {
    return null;
  }

  const label = flow.userCodeAfter.exec(text);

  if (!label) {
    return null;
  }

  const start = label.index + label[0].length;
  const match = flow.userCode.exec(text.slice(start, start + CODE_WINDOW));

  return match ? match[0] : null;
};

/**
 * The message of the first known failure the output shows.
 *
 * @param {string} text - The plain output
 * @param {LoginFlow} flow - The flow
 * @returns {string | null} The message, or null
 */
const knownFailure = (text, flow) =>
  flow.failures.find(failure => failure.pattern.test(text))?.message ?? null;

/**
 * Reads what a sign-in's CLI printed so far: the link, the code, whether it
 * waits for a pasted code, success, a token and
 * known failures. Nothing else is taken from the text.
 *
 * @param {LoginFlow} flow - The flow being run
 * @param {string} raw - Everything the CLI printed
 * @returns {LoginOutput} What it showed
 */
export const readLoginOutput = (flow, raw) => {
  const text = plainText(raw);
  const token = flow.token ? (flow.token.exec(text)?.[1] ?? null) : null;

  return {
    url: verificationUrl(text, flow),
    userCode: deviceCode(text, flow),
    wantsCode: flow.pastePrompt ? flow.pastePrompt.test(text) : false,
    succeeded: flow.success?.test(text) ?? false,
    token,
    failure: knownFailure(text, flow),
  };
};

/**
 * Why a CLI that exited without succeeding failed.
 *
 * @param {{ code: number | null }} exit - How it exited
 * @returns {string} The reason
 */
export const exitDetail = exit =>
  exit.code === null
    ? 'the CLI could not start or was killed'
    : `the CLI exited with code ${exit.code} before the sign-in finished`;

/**
 * What a session that shows its link waits for. A device link shows even
 * before its code is read: device links often carry the code, and a code
 * printed in an unexpected shape must not hide the link for the whole
 * sign-in. A flow that takes a pasted code waits for it only once the CLI
 * asks for it, since a code typed before its input field is drawn is lost;
 * until then the person can already open the link.
 *
 * @param {LoginFlow} flow - The flow
 * @param {LoginOutput} output - What the CLI showed
 * @returns {LoginState} `waiting_for_user` or `waiting_for_code`
 */
const waitingState = (flow, output) => {
  if (flow.kind === 'device' || (flow.pastePrompt && !output.wantsCode)) {
    return 'waiting_for_user';
  }

  return 'waiting_for_code';
};

/**
 * Moves a waiting session on with what the CLI showed. Once it waits for a
 * code it keeps waiting: each tick reads only the screen as drawn now, and a
 * redraw or a partly captured frame can hide the CLI's prompt for a moment.
 *
 * @param {LoginSession} session - The session
 * @param {LoginOutput} output - What it showed
 * @returns {void}
 */
export const advance = (session, output) => {
  session.url = output.url ?? session.url;
  session.userCode = output.userCode ?? session.userCode;

  if (
    session.codeSent ||
    !session.url ||
    session.state === 'waiting_for_code'
  ) {
    return;
  }

  session.state = waitingState(session.flow, output);
};

/**
 * Whether the CLI is through: it said it succeeded (a `token` flow: printed
 * its token) and exited, or had a moment to exit, since it may still be
 * writing its login when it prints success.
 *
 * @param {LoginSession} session - The session
 * @param {LoginOutput} output - What it showed
 * @param {{ now: number, exited: boolean }} at - The time, and whether the
 * CLI exited
 * @returns {boolean} True when the sign-in can be checked
 */
export const settled = (session, output, { now, exited }) => {
  session.token = output.token ?? session.token;
  const succeeded =
    session.flow.kind === 'token' ? Boolean(session.token) : output.succeeded;

  if (succeeded && session.succeededAt === null) {
    session.succeededAt = now;
  }

  return (
    session.succeededAt !== null &&
    (exited || now - session.succeededAt >= SUCCESS_EXIT_GRACE_MS)
  );
};

/**
 * Whether a sign-in waits for the person, so its link and code show.
 *
 * @param {LoginState} state - Where the sign-in is
 * @returns {boolean} True while it waits
 */
export const isWaiting = state =>
  state === 'waiting_for_user' || state === 'waiting_for_code';

/**
 * The session as its owner reads it. The link and code show only while the
 * sign-in waits for them; the token never shows.
 *
 * @param {LoginSession} session - The session
 * @returns {LoginSessionView} The view
 */
export const viewOf = session => {
  const waiting = isWaiting(session.state);

  return {
    id: session.id,
    accountId: session.account.id,
    provider: session.account.provider,
    method: session.flow.method,
    kind: session.flow.kind,
    state: session.state,
    url: waiting ? session.url : null,
    userCode: waiting ? session.userCode : null,
    startedAt: session.startedAt,
    expiresAt: session.expiresAt,
    detail: session.detail,
  };
};

/** Longest text of a node shown to a person. */
const NODE_TEXT_MAX = 500;

/**
 * What a node says about a sign-in, as text a terminal or a page can show:
 * no control characters, and no link, since a person signing in expects one.
 *
 * @param {string} text - The node's words
 * @returns {string} The text
 */
export const safeText = text =>
  scrubText(
    plainText(text)
      // Invisible characters could hide a link or turn the text around.
      .replaceAll(/\p{Cf}/gu, '')
      .replaceAll(/\b[a-z][a-z0-9+.-]*:\/\/\S*/gi, '[link removed]')
      .replaceAll(/\s+/g, ' ')
      .trim(),
    NODE_TEXT_MAX
  );

/**
 * Why an answer of a node is not shown: a person would follow its link or
 * type its code, so both must be what this provider's sign-in gives.
 *
 * @param {LoginFlow} flow - The flow the node was asked to run
 * @param {LoginAnswer} answer - What it answered
 * @returns {string | null} The reason, or null when it is fine
 */
export const objection = (flow, { state, url, userCode }) => {
  const link = url === null ? null : URL.parse(url);

  if (
    url !== null &&
    !(link && isVendorUrl(link, flow.urlHosts, { exact: flow.exactHost }))
  ) {
    return `sent a sign-in link that is not on ${flow.urlHosts.join(' or ')}`;
  }

  if (userCode !== null && flow.userCode?.exec(userCode)?.[0] !== userCode) {
    return 'sent a code of an unexpected shape';
  }

  return state === 'waiting_for_code' && !flow.pasteCode
    ? 'asked for a code this sign-in does not use'
    : null;
};
