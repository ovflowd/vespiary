/** @import { InstallStep } from '#cli/types.d.ts' */
/** @import { CommandResult } from '#core/types.d.ts' */
/** @import { JsonResponse, UpdatesDeps } from '../types.d.ts' */
/** @typedef {{ url: string, body: any }} Posted */

/**
 * @typedef {object} FakeSystem
 * @property {Record<string, string>} [bins] - Command name → path on PATH
 * @property {Record<string, string>} [links] - Path → resolved path
 * @property {Record<string, Partial<CommandResult>>} [commands]
 * - `command arg arg` → its result
 * @property {Record<string, unknown>} [registry] - URL → JSON body
 * @property {Record<string, JsonResponse>} [responses] - URL → a whole
 * answer, status and headers included, for `fetchResponse`
 * @property {Record<string, (body: any) => unknown>} [posts] - URL → what a
 * POST of a body answers (it may throw)
 * @property {string[]} [readOnly] - Prefixes the daemon may not write
 * @property {string[]} [existing] - Paths that exist
 * @property {Record<string, string>} [env] - The daemon's environment
 * @property {string} [diskVersion] - Vespiary's version in package.json
 * @property {string} [packageRoot] - Vespiary's package folder
 * @property {string} [installedVersion] - What an install reports
 * @property {string} [installThrows] - Makes an install throw this message
 * (read at call time, so a test can set it on the object it passed)
 * @property {Record<string, string>} [files] - Path → contents, for files
 * other than Vespiary's package.json (read at call time)
 * @property {string} [runningNode] - The Node.js version the daemon runs
 * @property {string} [execPath] - The Node.js binary the daemon runs
 * @property {string} [argv0] - What started the daemon, as given
 * @property {Record<string, string[]>} [dirs] - Folder → entries
 * @property {number} [uid] - The daemon's user id
 * @property {string} [user] - The daemon's user name
 * @property {(path: string, text: string) => void} [onStart] - Called with
 * the request file when the system update unit is started, before its
 * result is read
 */

/**
 * A stand-in for the system the updates module inspects: no process runs,
 * no file is read and nothing reaches the network.
 *
 * @param {FakeSystem} [fake] - The system
 * @returns {UpdatesDeps & { installs: InstallStep[], fetched: string[], posted: Posted[], written: Map<string, string>, started: string[][] }}
 * The dependencies, with the installs run, the URLs fetched, the bodies
 * posted, the private files written and the commands run
 */
export const fakeSystem = (fake = {}) => {
  /** @type {InstallStep[]} */
  const installs = [];
  /** @type {string[]} */
  const fetched = [];
  /** @type {Posted[]} */
  const posted = [];
  /** @type {Map<string, string>} */
  const written = new Map();
  /** @type {string[][]} */
  const started = [];
  const packageRoot = fake.packageRoot ?? '/opt/vespiary';

  return {
    installs,
    fetched,
    posted,
    written,
    started,
    uid: fake.uid ?? 1000,
    user: fake.user ?? 'vespiary',
    env: fake.env ?? { HOME: '/home/v', PATH: '/home/v/.local/bin:/usr/bin' },
    execPath: fake.execPath ?? '/usr/bin/node',
    argv0: fake.argv0 ?? 'node',
    packageRoot,
    runningVersion: '0.1.0',
    runningNode: fake.runningNode ?? null,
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
    postJson: async (url, body) => {
      posted.push({ url, body });

      const answer = fake.posts?.[url];

      if (!answer) {
        throw new Error(`offline: ${url}`);
      }

      return answer(body);
    },
    run: async (command, args) => {
      if (command === 'systemctl' && args[0] === 'start') {
        started.push([command, ...args]);
        for (const [path, text] of written) {
          fake.onStart?.(path, text);
        }
      }

      const result = fake.commands?.[[command, ...args].join(' ')];

      return result
        ? { code: 0, stdout: '', stderr: '', ...result }
        : { code: 1, stdout: '', stderr: 'not found' };
    },
    which: async name => fake.bins?.[name] ?? null,
    realpath: async path => fake.links?.[path] ?? path,
    writable: async path =>
      !(fake.readOnly ?? []).some(prefix => path.startsWith(prefix)),
    exists: async path => (fake.existing ?? []).includes(path),
    listDir: async path => {
      const entries = fake.dirs?.[path];

      if (!entries) {
        throw new Error(`ENOENT: ${path}`);
      }

      return entries;
    },
    readText: async path => {
      if (fake.files && path in fake.files) {
        return /** @type {string} */ (fake.files[path]);
      }

      if (!path.endsWith('package.json')) {
        throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' });
      }

      return JSON.stringify({ version: fake.diskVersion ?? '0.1.0' });
    },
    writePrivate: async (path, text) => {
      written.set(path, text);
    },
    removeFile: async path => {
      written.delete(path);
    },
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
    'dpkg-query -S /usr/bin/git': { stdout: 'git: /usr/bin/git' },
    'apt-cache policy git': {
      stdout:
        'git:\n  Installed: 1:2.47.2-0.1\n  Candidate: 1:2.47.3-0.1\n  Version table:\n',
    },
    'apt-cache policy nodejs': {
      stdout: 'nodejs:\n  Installed: (none)\n  Candidate: 20.19.2\n',
    },
  },
});

export const tmuxPolicy = {
  'dpkg-query -S /usr/bin/tmux': { stdout: 'tmux: /usr/bin/tmux' },
  'apt-cache policy tmux': {
    stdout: 'tmux:\n  Installed: 3.3a-3\n  Candidate: 3.3a-3+deb12u1\n',
  },
};
