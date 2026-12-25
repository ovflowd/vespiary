import { constants } from 'node:fs';
import { access, mkdtempDisposable, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

import { INSTALL_TIMEOUT_MS } from '#cli/constants.mjs';
import { versionOf, which } from '#cli/system.mjs';
import { invalid } from '#core/errors.mjs';
import { isRoot, othersOnTheWay } from '#core/owners.mjs';
import { npmEnv, runCommand } from '#core/process.mjs';

/** @import { CommandResult } from '#core/types.d.ts' */
/**
 * @import {
 *   AgentName,
 *   AgentRequest,
 *   InstallMethod,
 *   InstallResult,
 *   InstallStep,
 * } from '#cli/types.d.ts'
 */

const EXACT_VERSION = /^\d+\.\d+\.\d+[\w.-]*$/;

/**
 * Official distribution of each agent CLI (checked against the vendors'
 * install docs and the npm registry publishers, December 2026). npm is the
 * default everywhere because it needs no shell pipe and works the same on
 * every target; `native` runs the vendor's install script (downloaded to a
 * file, then run with bash). `nativeVersionFlag` is how that script takes a
 * version: null for a positional argument. The npm step allows the agent
 * package's own install script and no other: npm 12 blocks install scripts
 * unless allowed, and Claude Code, Grok and OpenCode fetch their native binary
 * in theirs, leaving a placeholder that fails with ENOEXEC without it.
 */
export const AGENTS = Object.freeze({
  claude: {
    label: 'Claude Code',
    binary: 'claude',
    npm: '@anthropic-ai/claude-code',
    tags: ['latest', 'stable'],
    native: 'https://claude.ai/install.sh',
    nativeBin: '.local/bin',
    nativeVersionFlag: null,
    login:
      'run `claude` once and log in, or add a separate login: `vespiary accounts add claude --cli-login` (or `--oauth-token -` with a `claude setup-token` token)',
  },
  codex: {
    label: 'OpenAI Codex CLI',
    binary: 'codex',
    npm: '@openai/codex',
    tags: ['latest'],
    native: null,
    nativeBin: null,
    nativeVersionFlag: null,
    login:
      '`codex login`, or add a separate login: `vespiary accounts add codex --cli-login` (or `--api-key -` for an API key)',
  },
  opencode: {
    label: 'OpenCode',
    binary: 'opencode',
    npm: '@opencode/cli',
    tags: ['latest'],
    native: 'https://opencode.ai/v2/install',
    nativeBin: '.opencode/bin',
    // The script ignores positional arguments (warns "Unknown option" and
    // installs the latest release).
    nativeVersionFlag: '--version',
    login:
      'add a provider API key: `vespiary accounts add opencode --api-key -` and set a `provider/model` the key belongs to, such as `vespiary swarm use opencode:anthropic/claude-sonnet-4` (or connect one inside `opencode`)',
  },
  grok: {
    label: 'Grok CLI (xAI)',
    binary: 'grok',
    npm: '@xai-official/grok',
    tags: ['latest'],
    native: 'https://x.ai/cli/unified/install.sh',
    nativeBin: '.local/bin',
    nativeVersionFlag: null,
    login:
      '`grok login --device-auth`, or add a separate login: `vespiary accounts add grok --cli-login` (or `--api-key -` for XAI_API_KEY)',
  },
  // Its native binary comes in a per-platform optional dependency, not an
  // install script. gh.io/copilot-install takes the version in VERSION, so
  // it gets no native method.
  copilot: {
    label: 'GitHub Copilot CLI',
    binary: 'copilot',
    npm: '@github/copilot',
    tags: ['latest', 'prerelease'],
    native: null,
    nativeBin: null,
    nativeVersionFlag: null,
    login:
      '`copilot login`, or add a separate login: `vespiary accounts add copilot --cli-login` (or `--api-key -` for a fine-grained token with "Copilot Requests")',
  },
});

export const AGENT_NAMES = /** @type {AgentName[]} */ (Object.keys(AGENTS));

/**
 * Whether a name is one of the agent CLIs Vespiary installs.
 *
 * @param {string | undefined} name - The name
 * @returns {name is AgentName} True for a known agent
 */
const isAgentName = name =>
  /** @type {(string | undefined)[]} */ (AGENT_NAMES).includes(name);

/**
 * Parses `claude,codex@0.177.3` style items into install requests.
 *
 * @param {string[]} items - `name` or `name@version` items
 * @returns {AgentRequest[]} The requests
 */
export const parseAgentList = items =>
  items.map(item => {
    const [name, version = 'latest'] = item.split('@');

    if (!isAgentName(name)) {
      throw invalid(
        `unknown agent ${JSON.stringify(name)} (one of ${AGENT_NAMES.join(', ')})`
      );
    }

    const agent = AGENTS[name];

    if (!agent.tags.includes(version) && !EXACT_VERSION.test(version)) {
      throw invalid(
        `invalid version ${version} for ${name}: ${agent.tags.join(', ')} or an exact x.y.z`
      );
    }

    return { name, version };
  });

/**
 * Whether the first existing path of the list is writable.
 *
 * @param {string[]} paths - Candidates, most specific first
 * @returns {Promise<boolean>} True when the first existing one is writable
 */
const writable = async paths => {
  for (const path of paths) {
    try {
      await access(path, constants.W_OK);

      return true;
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT') {
        return false;
      }
    }
  }

  return false;
};

/**
 * npm's global prefix when this user can write it, else `~/.local` (no sudo,
 * ever). Root can write any, but uses none that another user can change.
 *
 * @param {NodeJS.ProcessEnv} env - The environment npm runs in
 * @returns {Promise<string>} The install prefix
 */
export const userNpmPrefix = async env => {
  const result = await runCommand('npm', ['prefix', '--global'], {
    env: npmEnv(env),
  });
  const prefix = result.code === 0 ? result.stdout.trim() : '';
  const fallback = join(env.HOME || homedir(), '.local');

  if (!prefix) {
    return fallback;
  }

  const canWrite = await writable([
    join(prefix, 'lib', 'node_modules'),
    prefix,
  ]);

  if (!canWrite || !isRoot()) {
    return canWrite ? prefix : fallback;
  }

  const theirs = await othersOnTheWay(prefix);

  return theirs ? fallback : prefix;
};

/**
 * The step that runs an agent's vendor install script.
 *
 * @param {AgentRequest} request - The agent and version
 * @param {NodeJS.ProcessEnv} env - The environment, for the home directory
 * @returns {InstallStep} The native step
 */
const nativeStep = ({ name, version }, env) => {
  const agent = AGENTS[name];

  if (!agent.native || !agent.nativeBin) {
    throw invalid(
      `${agent.label} has no official install script; use --method npm`
    );
  }

  const versionArgs = agent.nativeVersionFlag
    ? [agent.nativeVersionFlag, version]
    : [version];

  return {
    agent: name,
    method: 'native',
    command: 'bash',
    args: version === 'latest' ? [] : versionArgs,
    script: agent.native,
    binDir: join(env.HOME || homedir(), agent.nativeBin),
  };
};

/**
 * The step that installs an agent's npm package under a prefix.
 *
 * @param {AgentRequest} request - The agent and version
 * @param {string} prefix - The npm prefix
 * @returns {InstallStep} The npm step
 */
const npmStep = ({ name, version }, prefix) => ({
  agent: name,
  method: 'npm',
  command: 'npm',
  args: [
    'install',
    '--global',
    '--prefix',
    prefix,
    '--no-fund',
    '--no-audit',
    `--allow-scripts=${AGENTS[name].npm}`,
    `${AGENTS[name].npm}@${version}`,
  ],
  script: null,
  binDir: join(prefix, 'bin'),
});

/**
 * The exact commands `install agents` would run.
 *
 * @param {AgentRequest[]} requests - The agents and versions
 * @param {{ method: InstallMethod, prefix: string, env: NodeJS.ProcessEnv }}
 * options - The install method, the npm prefix and the environment
 * @returns {InstallStep[]} One step per agent
 */
export const planAgentInstall = (requests, { method, prefix, env }) =>
  requests.map(request =>
    method === 'native' ? nativeStep(request, env) : npmStep(request, prefix)
  );

/**
 * A failed install outcome that never ran a command.
 *
 * @param {string} error - What went wrong
 * @returns {CommandResult} The outcome
 */
const failedDownload = error => ({ code: -1, stdout: '', stderr: '', error });

/**
 * Whether a URL is https: a script that crossed plain http could be anyone's.
 *
 * @param {string | null} url - The URL
 * @returns {boolean} True for an https URL
 */
const isHttps = url => URL.parse(String(url))?.protocol === 'https:';

/**
 * How many redirects an install script download may take. Vendor CDNs use one
 * or two; a longer chain is more likely a loop than a mirror.
 */
const MAX_INSTALLER_REDIRECTS = 5;

/**
 * Downloads a file over https, following redirects by hand. fetch's own
 * `redirect: 'follow'` reports only the last URL, so a chain that dipped
 * through plain http and came back to https would pass a check of the start
 * and final URLs; here every hop is checked before it is requested.
 *
 * @param {string} url - The URL
 * @returns {Promise<{ bytes: Buffer } | { error: string }>} The file, or why
 * it was refused
 */
export const downloadHttps = async url => {
  // A download that hangs must not hold the install (and a drained node)
  // forever, so one deadline covers the whole redirect chain.
  const signal = AbortSignal.timeout(INSTALL_TIMEOUT_MS);
  let current = url;

  for (let hop = 0; hop <= MAX_INSTALLER_REDIRECTS; hop++) {
    if (!isHttps(current)) {
      return {
        error:
          current === url
            ? `${url} is not an https URL`
            : `${url} redirected off https to ${current}`,
      };
    }

    const response = await fetch(current, { redirect: 'manual', signal });
    const location = response.headers.get('location');

    if (response.status < 300 || response.status >= 400 || !location) {
      if (!response.ok) {
        return { error: `download ${url}: ${response.status}` };
      }

      const body = await response.arrayBuffer();

      return { bytes: Buffer.from(body) };
    }

    await response.body?.cancel();
    current = new URL(location, current).href;
  }

  return {
    error: `${url} redirected more than ${MAX_INSTALLER_REDIRECTS} times`,
  };
};

/**
 * Downloads a vendor install script to a private temp file and runs it with
 * bash (no `curl | bash` pipe). Vendors publish no checksum for these
 * scripts, which change with every release, so what is checked is the
 * transport: https on every hop, redirects included.
 *
 * @param {string} url - The script URL
 * @param {string[]} args - Arguments for the script
 * @param {NodeJS.ProcessEnv} env - Its environment
 * @returns {Promise<CommandResult>} The outcome of the script
 */
export const runInstallerScript = async (url, args, env) => {
  const download = await downloadHttps(url);

  if ('error' in download) {
    return failedDownload(download.error);
  }

  const script = download.bytes.toString('utf8');

  if (!script.startsWith('#!')) {
    return failedDownload(`${url} did not return a shell script`);
  }

  await using dir = await mkdtempDisposable(
    join(tmpdir(), 'vespiary-install-')
  );
  const file = join(dir.path, 'install.sh');

  await writeFile(file, script, { mode: 0o700, flag: 'wx' });

  const result = await runCommand('bash', [file, ...args], {
    env,
    timeoutMs: INSTALL_TIMEOUT_MS,
  });

  return result;
};

/**
 * Runs the command of one install step.
 *
 * @param {InstallStep} step - The step
 * @param {NodeJS.ProcessEnv} env - Its environment
 * @returns {Promise<{ code: number | null, stderr: string, error?: string }>}
 * The outcome of the command
 */
const runInstall = (step, env) => {
  if (step.method === 'native') {
    return runInstallerScript(String(step.script), step.args, env);
  }

  return runCommand(step.command, step.args, {
    env,
    timeoutMs: INSTALL_TIMEOUT_MS,
  });
};

/**
 * The version of an installed binary.
 *
 * @param {string | null} binary - The binary, null when it was not found
 * @param {NodeJS.ProcessEnv} env - Its environment
 * @returns {Promise<string | null>} The version line, or null
 */
const installedVersion = async (binary, env) => {
  if (!binary) {
    return null;
  }

  const version = await versionOf(binary, env);

  return version;
};

/**
 * Runs one install step and checks the binary answers `--version`.
 *
 * @param {InstallStep} step - The step
 * @param {NodeJS.ProcessEnv} baseEnv - The environment
 * @returns {Promise<InstallResult>} The outcome
 */
const runStep = async (step, baseEnv) => {
  const env = npmEnv({
    ...baseEnv,
    PATH: `${step.binDir}:${baseEnv.PATH ?? ''}`,
  });
  const outcome = await runInstall(step, env);
  const binary = await which(AGENTS[step.agent].binary, env);
  const version = await installedVersion(binary, env);
  const ok = outcome.code === 0 && version !== null;
  const error =
    (outcome.error ?? outcome.stderr.trim().split('\n').slice(-3).join(' ')) ||
    'installed binary does not run';

  return {
    agent: step.agent,
    method: step.method,
    ok,
    version,
    binary,
    ...(ok ? {} : { error }),
    login: AGENTS[step.agent].login,
  };
};

/**
 * Runs the plan, one agent at a time, and verifies each binary answers
 * `--version`.
 *
 * @param {InstallStep[]} steps - The plan
 * @param {{ env: NodeJS.ProcessEnv, onStep?: (step: InstallStep) => void }}
 * options - The environment and a progress callback
 * @returns {Promise<InstallResult[]>} One outcome per step
 */
export const runAgentInstall = async (steps, { env, onStep }) => {
  /** @type {InstallResult[]} */
  const results = [];

  for (const step of steps) {
    onStep?.(step);

    const result = await runStep(step, env);

    results.push(result);
  }

  return results;
};

/**
 * The shell command a planned install step runs.
 *
 * @param {InstallStep} step - The step
 * @returns {string} The command line
 */
export const stepCommand = step =>
  step.script
    ? `curl -fsSL ${step.script} -o install.sh && bash install.sh ${step.args.join(' ')}`.trim()
    : [step.command, ...step.args].join(' ');
