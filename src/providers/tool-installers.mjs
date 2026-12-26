import { createHash } from 'node:crypto';
import {
  chmod,
  copyFile,
  mkdir,
  mkdtempDisposable,
  rename,
  writeFile,
} from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

import { INSTALL_TIMEOUT_MS } from '#cli/constants.mjs';
import { invalid } from '#core/errors.mjs';
import { runCommand } from '#core/process.mjs';

import { downloadHttps } from './installer-download.mjs';

/** @import { CommandResult } from '#core/types.d.ts' */
/** @import { RuntimeHost, RuntimeStep } from '#cli/runtime-types.d.ts' */

/**
 * @typedef {object} ToolRelease
 * @property {string} latest - Where the latest release is described (JSON
 * with `tag_name`)
 * @property {Record<string, string>} os - The release's name for each
 * platform it ships for
 * @property {string | null} zipOn - The platform whose archive is a zip
 * rather than a tarball
 * @property {string} base - Where its files are; `{v}` is the version
 * @property {string} checksums - Its SHA-256 list's name
 * @property {string} member - The binary in the archive; `{dir}` is the
 * archive's name without its extension
 */

/** The release's name for each architecture both CLIs ship for. */
const ARCHES = /** @type {Record<string, string>} */ ({
  x64: 'amd64',
  arm64: 'arm64',
});

/**
 * The git host CLIs Vespiary signs git accounts in with, and their official
 * distribution (the vendors' install docs and release pages, December 2026):
 * Homebrew or winget where there is one, else the vendor's release archive,
 * checked against the release's own SHA-256 list.
 */
export const TOOLS = Object.freeze({
  gh: {
    label: 'GitHub CLI',
    brew: 'gh',
    winget: 'GitHub.cli',
    docs: 'https://github.com/cli/cli#installation',
    /** @type {ToolRelease} */
    release: {
      latest: 'https://api.github.com/repos/cli/cli/releases/latest',
      os: { linux: 'linux', darwin: 'macOS' },
      zipOn: 'macOS',
      base: 'https://github.com/cli/cli/releases/download/v{v}/',
      checksums: 'gh_{v}_checksums.txt',
      member: '{dir}/bin/gh',
    },
  },
  glab: {
    label: 'GitLab CLI',
    brew: 'glab',
    winget: 'GLab.GLab',
    docs: 'https://gitlab.com/gitlab-org/cli#installation',
    /** @type {ToolRelease} */
    release: {
      latest:
        'https://gitlab.com/api/v4/projects/gitlab-org%2Fcli/releases/permalink/latest',
      os: { linux: 'linux', darwin: 'darwin' },
      zipOn: null,
      base: 'https://gitlab.com/gitlab-org/cli/-/releases/v{v}/downloads/',
      checksums: 'checksums.txt',
      member: 'bin/glab',
    },
  },
});

/** @typedef {keyof typeof TOOLS} ToolName */

export const TOOL_NAMES = /** @type {ToolName[]} */ (Object.keys(TOOLS));

/**
 * @typedef {Pick<RuntimeHost, 'platform' | 'arch' | 'env' | 'which'> & { download?: typeof downloadHttps }} ToolHost
 */

/**
 * @typedef {object} ToolDownload
 * @property {ToolName} tool - gh or glab
 * @property {string} version - The release
 * @property {string} asset - The archive's name
 * @property {string} url - The archive
 * @property {string} checksums - The release's SHA-256 list
 * @property {string} member - The binary in the archive
 * @property {string} binDir - Where the binary goes
 */

/**
 * Checks `gh,glab` style names.
 *
 * @param {string[]} names - The names asked for
 * @returns {ToolName[]} The tools, without repeats
 */
export const parseToolList = names => {
  for (const name of names) {
    if (!(/** @type {string[]} */ (TOOL_NAMES).includes(name))) {
      throw invalid(
        `unknown tool ${JSON.stringify(name)} (one of ${TOOL_NAMES.join(', ')})`
      );
    }
  }

  return /** @type {ToolName[]} */ ([...new Set(names)]);
};

/**
 * A step that runs an installer.
 *
 * @param {string} command - The installer
 * @param {string[]} args - Its arguments
 * @returns {RuntimeStep} The step
 */
const step = (command, args) => ({
  kind: 'install',
  command,
  args,
  script: null,
  timeoutMs: INSTALL_TIMEOUT_MS,
});

/**
 * Where a release's binary goes: the user's own bin directory, which needs
 * no root and which the daemon's systemd unit has on its PATH.
 *
 * @param {NodeJS.ProcessEnv} env - The environment
 * @returns {string} The directory
 */
const userBinDir = env =>
  env.XDG_BIN_HOME || join(env.HOME || homedir(), '.local', 'bin');

/**
 * The version of a tool's latest release.
 *
 * @param {ToolName} name - The tool
 * @param {typeof downloadHttps} download - The https download
 * @returns {Promise<string>} The version, such as `2.108.0`
 */
const latestVersion = async (name, download) => {
  const answer = await download(TOOLS[name].release.latest);
  if ('error' in answer) {
    throw invalid(`cannot find ${name}'s latest release: ${answer.error}`);
  }

  let tag;
  try {
    tag = JSON.parse(answer.bytes.toString('utf8')).tag_name;
  } catch {
    tag = null;
  }

  const version = /^v(\d+\.\d+\.\d+)$/.exec(String(tag))?.[1];
  if (!version) {
    throw invalid(`cannot read ${name}'s latest release`);
  }

  return version;
};

/**
 * The release archive that installs a tool here without a package manager.
 *
 * @param {ToolName} name - The tool
 * @param {ToolHost} host - The machine
 * @returns {Promise<ToolDownload>} The download
 */
export const releaseDownload = async (name, host) => {
  const { release, docs } = TOOLS[name];
  const os = release.os[host.platform];
  const arch = ARCHES[host.arch];
  if (!os || !arch) {
    throw invalid(
      `no ${name} release for ${host.platform}-${host.arch} here; install it from your package manager: ${docs}`
    );
  }

  const version = await latestVersion(name, host.download ?? downloadHttps);
  const dir = `${name}_${version}_${os}_${arch}`;
  const asset = `${dir}.${release.zipOn === os ? 'zip' : 'tar.gz'}`;
  const base = release.base.replace('{v}', version);

  return {
    tool: name,
    version,
    asset,
    url: `${base}${asset}`,
    checksums: `${base}${release.checksums.replace('{v}', version)}`,
    member: release.member.replace('{dir}', dir),
    binDir: userBinDir(host.env),
  };
};

/**
 * How to install one tool here: winget on Windows, Homebrew where it is,
 * else the vendor's release archive.
 *
 * @param {ToolName} name - The tool
 * @param {ToolHost} host - The machine
 * @returns {Promise<{ step: RuntimeStep } | { download: ToolDownload }>} The
 * step or the download
 */
const installPlan = async (name, host) => {
  const tool = TOOLS[name];

  if (host.platform === 'win32') {
    return {
      step: step('winget', [
        'install',
        '--id',
        tool.winget,
        '--exact',
        '--accept-source-agreements',
        '--accept-package-agreements',
      ]),
    };
  }

  const brew = await host.which('brew', host.env);
  if (brew) {
    return { step: step('brew', ['install', tool.brew]) };
  }

  const download = await releaseDownload(name, host);

  return { download };
};

/**
 * What `install tools` would do: one step or download per tool not on PATH
 * yet.
 *
 * @param {ToolName[]} names - The tools
 * @param {ToolHost} host - The machine
 * @returns {Promise<{ steps: RuntimeStep[], downloads: ToolDownload[], present: ToolName[] }>}
 * The package manager steps, the release downloads, and the tools already
 * installed
 */
export const planToolInstall = async (names, host) => {
  /** @type {RuntimeStep[]} */
  const steps = [];
  /** @type {ToolDownload[]} */
  const downloads = [];
  /** @type {ToolName[]} */
  const present = [];
  for (const name of names) {
    const found = await host.which(name, host.env);
    if (found) {
      present.push(name);
      continue;
    }

    const planned = await installPlan(name, host);
    if ('step' in planned) {
      steps.push(planned.step);
    } else {
      downloads.push(planned.download);
    }
  }

  return { steps, downloads, present };
};

/**
 * What a download does, in a line, for `--print` and progress.
 *
 * @param {ToolDownload} download - The download
 * @returns {string} The line
 */
export const toolDownloadText = download =>
  `download ${download.url}, check it against ${download.checksums}, put ${download.tool} in ${download.binDir}`;

/**
 * The SHA-256 a release's checksum list gives an archive.
 *
 * @param {string} list - The list (`<hex>  <name>` lines)
 * @param {string} asset - The archive's name
 * @returns {string | null} The hex digest, or null when it is not listed
 */
export const listedSha256 = (list, asset) => {
  for (const line of list.split('\n')) {
    const [digest, file] = line.trim().split(/\s+\*?/);
    if (file === asset && /^[a-f0-9]{64}$/i.test(digest ?? '')) {
      return digest.toLowerCase();
    }
  }

  return null;
};

/**
 * @typedef {object} ToolInstallDeps
 * @property {typeof downloadHttps} [download] - The https download
 * @property {(command: string, args: string[], options: { timeoutMs: number }) => Promise<CommandResult>} [run]
 * - Runs tar
 */

/**
 * Downloads a release archive, checks its SHA-256 against the release's
 * list, and puts the binary in the user's bin directory. Nothing runs as
 * root.
 *
 * @param {ToolDownload} download - The download
 * @param {ToolInstallDeps} [deps] - For tests: the download and tar
 * @returns {Promise<{ tool: ToolName, ok: boolean, path?: string, error?: string }>}
 * Where the binary went, or why it did not
 */
export const installRelease = async (download, deps = {}) => {
  const fetchFile = deps.download ?? downloadHttps;
  const run = deps.run ?? runCommand;
  const { tool } = download;
  const list = await fetchFile(download.checksums);
  if ('error' in list) {
    return { tool, ok: false, error: list.error };
  }

  const expected = listedSha256(list.bytes.toString('utf8'), download.asset);
  if (!expected) {
    return {
      tool,
      ok: false,
      error: `${download.asset} is not in the release's checksums`,
    };
  }

  const archive = await fetchFile(download.url);
  if ('error' in archive) {
    return { tool, ok: false, error: archive.error };
  }

  const actual = createHash('sha256').update(archive.bytes).digest('hex');
  if (actual !== expected) {
    return {
      tool,
      ok: false,
      error: `${download.asset} does not match its published SHA-256`,
    };
  }

  await using dir = await mkdtempDisposable(join(tmpdir(), 'vespiary-tool-'));
  const file = join(dir.path, download.asset);
  await writeFile(file, archive.bytes, { mode: 0o600, flag: 'wx' });
  const unpacked = await run(
    'tar',
    ['-xf', file, '-C', dir.path, download.member],
    { timeoutMs: INSTALL_TIMEOUT_MS }
  );
  if (unpacked.code !== 0) {
    return {
      tool,
      ok: false,
      error: `cannot unpack ${download.asset}: ${unpacked.stderr.trim() || `exit code ${unpacked.code}`}`,
    };
  }

  const target = join(download.binDir, tool);
  const partial = `${target}.part`;
  await mkdir(download.binDir, { recursive: true });
  await copyFile(join(dir.path, download.member), partial);
  await chmod(partial, 0o755);
  await rename(partial, target);

  return { tool, ok: true, path: target };
};
