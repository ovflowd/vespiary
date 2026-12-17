import { constants } from 'node:fs';
import { access, mkdtempDisposable, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

import { invalid } from '#core/errors.mjs';
import { runCommand } from '#core/process.mjs';

import { INSTALL_TIMEOUT_MS } from './constants.mjs';
import { versionOf, which } from './system.mjs';

/** @import { CommandResult } from '#core/types.d.ts' */
/**
 * @import {
 *   AgentName,
 *   AgentRequest,
 *   InstallMethod,
 *   InstallResult,
 *   InstallStep,
 * } from './types.d.ts'
 */

const EXACT_VERSION = /^\d+\.\d+\.\d+[\w.-]*$/;

/**
 * Official distribution of each agent CLI (checked against the vendors'
 * install docs and the npm registry publishers, December 2026). npm is the
 * default everywhere because it needs no shell pipe and works the same on
 * every target; `native` runs the vendor's install script (downloaded to a
 * file, then run with bash). `nativeVersionFlag` is how that script takes a
 * version: null for a positional argument.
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
 * ever).
 *
 * @param {NodeJS.ProcessEnv} env - The environment npm runs in
 * @returns {Promise<string>} The install prefix
 */
export const userNpmPrefix = async env => {
  const result = await runCommand('npm', ['prefix', '--global'], { env });
  const prefix = result.code === 0 ? result.stdout.trim() : '';
  const fallback = join(env.HOME || homedir(), '.local');

  if (!prefix) {
    return fallback;
  }

  const canWrite = await writable([
    join(prefix, 'lib', 'node_modules'),
    prefix,
  ]);

  return canWrite ? prefix : fallback;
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
 * Downloads a vendor install script to a private temp file and runs it with
 * bash (no `curl | bash` pipe).
 *
 * @param {string} url - The script URL
 * @param {string[]} args - Arguments for the script
 * @param {NodeJS.ProcessEnv} env - Its environment
 * @returns {Promise<CommandResult>} The outcome of the script
 */
export const runInstallerScript = async (url, args, env) => {
  // A download that hangs must not hold the install (and a drained node)
  // forever.
  const response = await fetch(url, {
    redirect: 'follow',
    signal: AbortSignal.timeout(INSTALL_TIMEOUT_MS),
  });

  if (!response.ok) {
    return failedDownload(`download ${url}: ${response.status}`);
  }

  const script = await response.text();

  if (!script.startsWith('#!')) {
    return failedDownload(`${url} did not return a shell script`);
  }

  await using dir = await mkdtempDisposable(
    join(tmpdir(), 'vespiary-install-')
  );
  const file = join(dir.path, 'install.sh');

  await writeFile(file, script, { mode: 0o700 });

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
  const env = { ...baseEnv, PATH: `${step.binDir}:${baseEnv.PATH ?? ''}` };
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
