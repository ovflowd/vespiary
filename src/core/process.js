import { execFile } from "node:child_process";

/**
 * @typedef {object} CommandResult
 * @property {number | null} code     exit code; null when the command could not start or timed out
 * @property {string} stdout
 * @property {string} stderr
 * @property {string} [error]          why it did not run: the spawn error's message, or the timeout
 * @property {string} [errorCode]      ENOENT, EACCES, ETIMEDOUT, ...
 */

/**
 * @typedef {object} RunOptions
 * @property {Record<string, string | undefined>} [env]   defaults to `minimalEnv(process.env)`, never the whole env
 * @property {string} [cwd]
 * @property {number} [timeoutMs]
 */

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

/**
 * Runs a command without a shell and collects its output. Never throws.
 * @param {string} command
 * @param {string[]} args
 * @param {RunOptions} [options]
 * @returns {Promise<CommandResult>}
 */
export function runCommand(command, args, options = {}) {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      {
        env: options.env ?? minimalEnv(process.env),
        cwd: options.cwd,
        timeout: timeoutMs,
        maxBuffer: MAX_OUTPUT_BYTES,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        const out = { stdout: String(stdout ?? ""), stderr: String(stderr ?? "") };
        if (!error) {
          resolve({ code: 0, ...out });
          return;
        }
        const failure = /** @type {NodeJS.ErrnoException & { code?: unknown, killed?: boolean }} */ (error);
        if (failure.killed) {
          resolve({ code: null, ...out, error: `timed out after ${timeoutMs} ms`, errorCode: "ETIMEDOUT" });
          return;
        }
        if (typeof failure.code === "number") {
          resolve({ code: failure.code, ...out });
          return;
        }
        resolve({ code: null, ...out, error: failure.message, errorCode: String(failure.code ?? "EUNKNOWN") });
      },
    );
  });
}

/**
 * Why a run did not succeed, for an error message: the reason it could not start or finish, else its stderr, else its
 * exit code.
 * @param {CommandResult} result
 */
export function commandFailure(result) {
  return result.error ?? (result.stderr.trim() || `exit code ${result.code}`);
}

const PASSTHROUGH_ENV = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LANGUAGE",
  "TZ",
  "TERM",
  "TMPDIR",
  "TMUX_TMPDIR",
  "XDG_RUNTIME_DIR",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "XDG_STATE_HOME",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
];

/**
 * The non-secret part of an environment: locale, paths, proxies. Credentials are added per provider and account,
 * never inherited.
 * @param {NodeJS.ProcessEnv} env
 * @returns {Record<string, string>}
 */
export function minimalEnv(env) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (PASSTHROUGH_ENV.includes(name) || name.startsWith("LC_")) out[name] = value;
  }
  return out;
}
