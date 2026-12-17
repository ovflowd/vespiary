import { LOGIN_URL_MAX_LENGTH } from './constants.mjs';

/** @import { LoginFlow, LoginOutput } from './types.d.ts' */

// CSI and OSC sequences, then any other two-byte escape. A TUI's colours and
// cursor moves would otherwise split a link or a code.
const ANSI_PATTERN =
  // oxlint-disable-next-line no-control-regex
  /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-_]/g;

// oxlint-disable-next-line no-control-regex
const CONTROL_PATTERN = /[\u0000-\u0008\u000b-\u001f\u007f]/g;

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
  text
    .replaceAll(ANSI_PATTERN, '')
    .replaceAll('\r\n', '\n')
    .replaceAll('\r', '\n')
    .replaceAll(CONTROL_PATTERN, '');

/**
 * Whether a host is one of the allowed hosts or a subdomain of one.
 *
 * @param {string} host - The link's host name
 * @param {string[]} hosts - The allowed hosts
 * @returns {boolean} True when the link may be shown
 */
const allowedHost = (host, hosts) =>
  hosts.some(allowed => host === allowed || host.endsWith(`.${allowed}`));

/**
 * The last link in the output that points at one of the flow's hosts. A TUI
 * redraws, so the newest one counts; any other link is ignored, so a CLI
 * that was tampered with cannot send people elsewhere.
 *
 * @param {string} text - The plain output
 * @param {string[]} hosts - The allowed hosts
 * @returns {string | null} The link, or null when there is none
 */
const verificationUrl = (text, hosts) => {
  let found = null;

  for (const match of text.matchAll(URL_PATTERN)) {
    const candidate = match[0].replace(TRAILING_PUNCTUATION, '');

    if (candidate.length > LOGIN_URL_MAX_LENGTH) {
      continue;
    }

    let url;

    try {
      url = new URL(candidate);
    } catch {
      continue;
    }

    if (
      url.protocol === 'https:' &&
      !url.username &&
      !url.password &&
      allowedHost(url.hostname, hosts)
    ) {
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
 * waits for a pasted code, success, a token and known failures. Nothing else
 * is taken from the text.
 *
 * @param {LoginFlow} flow - The flow being run
 * @param {string} raw - Everything the CLI printed
 * @returns {LoginOutput} What it showed
 */
export const readLoginOutput = (flow, raw) => {
  const text = plainText(raw);
  const token = flow.token ? (flow.token.exec(text)?.[1] ?? null) : null;

  return {
    url: verificationUrl(text, flow.urlHosts),
    userCode: deviceCode(text, flow),
    wantsCode: flow.pastePrompt ? flow.pastePrompt.test(text) : false,
    succeeded: flow.success.test(text),
    token,
    failure: knownFailure(text, flow),
  };
};
