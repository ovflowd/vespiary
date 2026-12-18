/**
 * The guided sign-ins each CLI supports, and how to read them. Every pattern
 * matches only what Vespiary needs (a link on the vendor's hosts, a code, a
 * prompt, a success line); the rest of the CLI's output is never shown. The
 * texts come from the CLIs' docs and builds (docs/providers.md, "Signing in
 * on a headless server").
 */

/** @import { LoginFlow } from './types.d.ts' */

/** What Claude Code's sign-in page shows to paste back: `code#state`. */
const CLAUDE_PASTE_CODE =
  /^[A-Za-z0-9._~-]{8,1024}(?:#[A-Za-z0-9._~-]{1,1024})?$/;

const CLAUDE_HOSTS = ['claude.com', 'claude.ai', 'anthropic.com'];

const CLAUDE_FAILURES = [
  {
    pattern: /OAuth error|invalid[ _]grant|Invalid code/i,
    message:
      'Claude did not accept the code: start again and paste the newest code',
  },
];

/**
 * A Claude Code `auth login` flow: the link opens the sign-in page, which
 * shows a code to paste back since the browser cannot reach the server.
 *
 * @param {string} method - The method name
 * @param {string} label - What people see
 * @param {string} flag - `--claudeai` or `--console`
 * @returns {LoginFlow} The flow
 */
const claudeLogin = (method, label, flag) => ({
  method,
  label,
  args: ['auth', 'login', flag],
  kind: 'paste',
  authKind: 'cli_login',
  tty: true,
  urlHosts: CLAUDE_HOSTS,
  pastePrompt: /Paste code here/i,
  pasteCode: CLAUDE_PASTE_CODE,
  success: /Login successful/i,
  failures: CLAUDE_FAILURES,
});

/** @type {readonly LoginFlow[]} */
export const CLAUDE_LOGIN_FLOWS = Object.freeze([
  claudeLogin('claudeai', 'Claude subscription (claude.ai)', '--claudeai'),
  claudeLogin('console', 'Claude Console (API billing)', '--console'),
  {
    method: 'setup-token',
    label: 'Long-lived OAuth token (claude setup-token)',
    args: ['setup-token'],
    kind: 'token',
    authKind: 'oauth_token',
    tty: true,
    urlHosts: CLAUDE_HOSTS,
    pastePrompt: /Paste code here/i,
    pasteCode: CLAUDE_PASTE_CODE,
    success: /Long-lived authentication token created|Your OAuth token/i,
    token: /(?<![\w-])(sk-ant-oat01-[\w-]{20,500})(?![\w-])/,
    failures: CLAUDE_FAILURES,
  },
]);

/** @type {readonly LoginFlow[]} */
export const CODEX_LOGIN_FLOWS = Object.freeze([
  {
    method: 'device',
    label: 'ChatGPT, with a device code',
    args: ['login', '--device-auth'],
    kind: 'device',
    authKind: 'cli_login',
    tty: false,
    urlHosts: ['auth.openai.com'],
    userCodeAfter: /one-time code/i,
    userCode: /\b[A-Z0-9]{4,8}-[A-Z0-9]{4,8}\b/,
    success: /Successfully logged in/i,
    failures: [
      {
        pattern:
          /device code (?:request failed|login is not enabled)|failed to request device code/i,
        message:
          'Codex could not get a device code: turn on device code login in your ChatGPT security settings, or ask your workspace admin',
      },
      {
        pattern: /device code exchange failed|code expired/i,
        message: 'the device code expired or was refused: start again',
      },
    ],
  },
]);

/** A Grok device code: see GROK_LOGIN_FLOWS. */
const GROK_USER_CODE =
  /(?<![\w-])(?:(?=[A-Za-z0-9-]*\d)[A-Za-z0-9]{4,12}(?:-[A-Za-z0-9]{4,12})?|[A-Z]{4,12}(?:-[A-Z]{4,12})?)(?![\w-])/;

/** @type {readonly LoginFlow[]} */
export const GROK_LOGIN_FLOWS = Object.freeze([
  {
    method: 'device',
    label: 'xAI account, with a device code',
    args: ['login', '--device-auth'],
    kind: 'device',
    authKind: 'cli_login',
    tty: false,
    urlHosts: ['x.ai', 'grok.com'],
    // Grok publishes no sample output. The label is the word "code" on its
    // own, never inside a link or a flag such as --device-code; the code is
    // 4-12 letters or digits with an optional dash, with a digit or in
    // capitals so an ordinary word after the label never counts.
    userCodeAfter: /(?<![\w/.=?&-])code\b(?![-/=.&])/i,
    userCode: GROK_USER_CODE,
    success: /Successfully (?:logged|signed) in|Login successful/i,
    failures: [],
  },
]);

/**
 * `copilot login --device-code` prints "To authenticate, visit
 * https://github.com/login/device and enter code XXXX-XXXX." and "Signed in
 * successfully as <user>." (github/copilot-cli#2165). Without a system
 * keychain it asks before saving the token in COPILOT_HOME/config.json; an
 * account's home is Vespiary's own 0700 directory, and isolated jobs get
 * their login from that file, so the sign-in says yes. It asks on a terminal,
 * hence tmux.
 *
 * @type {readonly LoginFlow[]}
 */
export const COPILOT_LOGIN_FLOWS = Object.freeze([
  {
    method: 'device',
    label: 'GitHub account, with a device code',
    args: ['login', '--device-code'],
    kind: 'device',
    authKind: 'cli_login',
    tty: true,
    urlHosts: ['github.com'],
    userCodeAfter: /enter code/i,
    userCode: /\b[A-Z0-9]{4}-[A-Z0-9]{4}\b/,
    consent: {
      prompt: /Store token in plaintext config file\?/i,
      reply: 'y',
    },
    success: /Signed in successfully/i,
    failures: [],
  },
]);
