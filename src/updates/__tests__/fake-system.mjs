/** @import { InstallStep } from '#cli/types.d.ts' */
/** @import { JsonResponse, UpdatesDeps } from '../types.d.ts' */

/**
 * @typedef {object} FakeSystem
 * @property {Record<string, string>} [bins] - Command name → path on PATH
 * @property {Record<string, string>} [links] - Path → resolved path
 * @property {Record<string, { code?: number, stdout?: string }>} [commands]
 * - `command arg arg` → its result
 * @property {Record<string, unknown>} [registry] - URL → JSON body
 * @property {Record<string, JsonResponse>} [responses] - URL → a whole
 * answer, status and headers included, for `fetchResponse`
 * @property {string[]} [readOnly] - Prefixes the daemon may not write
 * @property {string[]} [existing] - Paths that exist
 * @property {Record<string, string>} [env] - The daemon's environment
 * @property {string} [diskVersion] - Vespiary's version in package.json
 * @property {string} [packageRoot] - Vespiary's package folder
 * @property {string} [installedVersion] - What an install reports
 * @property {string} [installThrows] - Makes an install throw this message
 * (read at call time, so a test can set it on the object it passed)
 */

/**
 * A stand-in for the system the updates module inspects: no process runs,
 * no file is read and nothing reaches the network.
 *
 * @param {FakeSystem} [fake] - The system
 * @returns {UpdatesDeps & { installs: InstallStep[], fetched: string[] }} The
 * dependencies, with the installs run and the URLs fetched
 */
export const fakeSystem = (fake = {}) => {
  /** @type {InstallStep[]} */
  const installs = [];
  /** @type {string[]} */
  const fetched = [];
  const packageRoot = fake.packageRoot ?? '/opt/vespiary';

  return {
    installs,
    fetched,
    env: fake.env ?? { HOME: '/home/v', PATH: '/home/v/.local/bin:/usr/bin' },
    execPath: '/usr/bin/node',
    packageRoot,
    runningVersion: '0.1.0',
    fetchJson: async url => {
      fetched.push(url);

      if (!fake.registry || !(url in fake.registry)) {
        throw new Error(`offline: ${url}`);
      }

      return fake.registry[url];
    },
    fetchResponse: async url => {
      fetched.push(url);

      if (fake.responses && url in fake.responses) {
        return fake.responses[url];
      }

      if (!fake.registry || !(url in fake.registry)) {
        throw new Error(`offline: ${url}`);
      }

      return { status: 200, headers: {}, body: fake.registry[url] };
    },
    run: async (command, args) => {
      const result = fake.commands?.[[command, ...args].join(' ')];

      return result
        ? { code: result.code ?? 0, stdout: result.stdout ?? '', stderr: '' }
        : { code: 1, stdout: '', stderr: 'not found' };
    },
    which: async name => fake.bins?.[name] ?? null,
    realpath: async path => fake.links?.[path] ?? path,
    writable: async path =>
      !(fake.readOnly ?? []).some(prefix => path.startsWith(prefix)),
    exists: async path => (fake.existing ?? []).includes(path),
    readText: async () =>
      JSON.stringify({ version: fake.diskVersion ?? '0.1.0' }),
    install: async step => {
      installs.push(step);

      if (fake.installThrows) {
        throw new Error(fake.installThrows);
      }

      return {
        agent: step.agent,
        method: step.method,
        ok: Boolean(fake.installedVersion),
        version: fake.installedVersion ?? null,
        binary: '/home/v/.local/bin/claude',
        login: '',
        ...(fake.installedVersion ? {} : { error: 'npm ERR! boom' }),
      };
    },
  };
};

/** Paths of a Claude Code installed with npm under the daemon's ~/.local. */
export const CLAUDE_BIN = '/home/v/.local/bin/claude';
export const CLAUDE_REAL =
  '/home/v/.local/lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe';

/** Paths of a Codex installed by root under /usr/local. */
export const CODEX_BIN = '/usr/local/bin/codex';
export const CODEX_REAL =
  '/usr/local/lib/node_modules/@openai/codex/bin/codex.js';

/** Where Vespiary's latest release is looked up. */
export const RELEASE_URL =
  'https://api.github.com/repos/ovflowd/vespiary/releases/latest';

/** Registry answers for both CLIs, and GitHub's for Vespiary. */
export const REGISTRY = {
  'https://registry.npmjs.org/@anthropic-ai/claude-code/latest': {
    version: '2.0.0',
  },
  'https://registry.npmjs.org/@openai/codex/latest': { version: '0.178.0' },
  [RELEASE_URL]: { tag_name: 'v0.2.0' },
};

/**
 * A bare-metal Debian host with Claude Code (owned) and Codex (root's), git
 * from apt one revision behind, and Node.js from a tarball.
 *
 * @returns {FakeSystem} The system
 */
export const debianHost = () => ({
  bins: {
    claude: CLAUDE_BIN,
    codex: CODEX_BIN,
    git: '/usr/bin/git',
    'apt-cache': '/usr/bin/apt-cache',
  },
  links: { [CLAUDE_BIN]: CLAUDE_REAL, [CODEX_BIN]: CODEX_REAL },
  readOnly: ['/usr'],
  registry: {
    ...REGISTRY,
    'https://nodejs.org/dist/index.json': [
      { version: 'v25.1.0' },
      { version: 'v24.14.0' },
      { version: 'v24.13.0' },
    ],
  },
  commands: {
    [`${CLAUDE_BIN} --version`]: { stdout: '1.9.0 (Claude Code)\n' },
    [`${CODEX_BIN} --version`]: { stdout: 'codex-cli 0.178.0\n' },
    '/usr/bin/git --version': { stdout: 'git version 2.47.2\n' },
    '/usr/bin/node --version': { stdout: 'v24.12.0\n' },
    'apt-cache policy git': {
      stdout:
        'git:\n  Installed: 1:2.47.2-0.1\n  Candidate: 1:2.47.3-0.1\n  Version table:\n',
    },
    'apt-cache policy nodejs': {
      stdout: 'nodejs:\n  Installed: (none)\n  Candidate: 20.19.2\n',
    },
  },
});
