import { isVendorUrl } from '#core/net.mjs';

import { LOGIN_URL_MAX_LENGTH } from './constants.mjs';

/** @import { LoginFlow, LoginOutput, LoginSessionView } from './types.d.ts' */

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

/** @import { LoginSession } from './login-sessions.mjs' */

/**
 * The session as its owner reads it. The link and code show only while the
 * sign-in waits for them; the token never shows.
 *
 * @param {LoginSession} session - The session
 * @returns {LoginSessionView} The view
 */
export const viewOf = session => {
  const waiting =
    session.state === 'waiting_for_user' ||
    session.state === 'waiting_for_code';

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
