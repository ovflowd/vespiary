import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFile,
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, beforeEach, describe, it } from 'node:test';
import { promisify } from 'node:util';

import { SYSTEM_PATH } from '#test/constants.mjs';
import { skipUnless } from '#test/host.mjs';
import { ROOT } from '#test/repo.mjs';
import { fakeSigstore } from '#test/sigstore.mjs';
import { attestationsUrl } from '#updates/release-provenance.mjs';

import { commandAvailable } from './command-available.mjs';

const execFileAsync = promisify(execFile);
const hasTerminal = await commandAvailable(() =>
  execFileAsync('script', ['-qec', 'test -t 0 </dev/tty', '/dev/null'], {
    env: { SHELL: '/bin/sh', PATH: SYSTEM_PATH },
    timeout: 5000,
  })
);
const SCRIPT = join(ROOT, 'scripts', 'install.sh');
const RELEASES = 'https://github.com/ovflowd/vespiary/releases';
const sigstore = fakeSigstore();

/**
 * @typedef {object} SandboxOptions
 * @property {string} [nodeVersion] - Version reported by the fake Node executable
 * @property {boolean} [readOnlyPrefix] - Whether the global prefix is read-only
 */
/** @typedef {{ code: number, stdout: string, stderr: string }} RunResult */
/**
 * @typedef {object} Sandbox
 * @property {string} dir - The sandbox root
 * @property {string} home - HOME of the script
 * @property {string} prefix - The global prefix the fake npm reports
 * @property {string} tmp - TMPDIR of the script
 * @property {(tag: string, files: Record<string, string>) => Promise<void>}
 * publish - Serves files as a release's assets, `latest` for the latest one
 * @property {(content: string, listed: unknown) => Promise<void>} attest -
 * Serves what GitHub lists as the provenance of a file
 * @property
 * {(args: string[], options?: { terminal?: boolean }) => Promise<RunResult>}
 * run - Runs the script
 * @property {() => Promise<string[]>} calls - The recorded commands
 */

/** @type {string[]} */
const dirs = [];

/** @type {string[]} */
const lockedDirs = [];

after(async () => {
  for (const dir of lockedDirs) {
    await chmod(dir, 0o755);
  }
  for (const dir of dirs) {
    await rm(dir, { recursive: true, force: true });
  }
});

/**
 * Creates a sandbox with fake `node`, `npm` and `curl` on PATH. The fake npm
 * records its arguments, answers `prefix --global` with the sandbox's global
 * prefix, and on install writes a fake `vespiary` into the prefix that records
 * its own arguments. The fake curl records the URL and serves release assets
 * and provenance from the sandbox, failing as `curl -f` does on anything it
 * does not have. The script runs as a copy that trusts the tests' own Sigstore.
 *
 * @param {SandboxOptions} [options] - The version the fake node reports, and
 *   whether the global prefix is read-only
 * @returns {Promise<Sandbox>} The sandbox with helpers to run the script and
 * read the recorded calls
 */
const sandbox = async ({
  nodeVersion = '26.13.0',
  readOnlyPrefix = false,
} = {}) => {
  const dir = await mkdtemp(join(tmpdir(), 'vespiary-install-'));
  dirs.push(dir);
  const bin = join(dir, 'bin');
  const home = join(dir, 'home');
  const tmp = join(dir, 'tmp');
  const assets = join(dir, 'assets');
  const proofs = join(dir, 'proofs');
  for (const folder of [bin, home, tmp, assets, proofs]) {
    await mkdir(folder);
  }
  const script = join(dir, 'install.sh');
  const source = await readFile(SCRIPT, 'utf8');
  await writeFile(script, sigstore.pin(source));
  const log = join(dir, 'calls.log');
  const prefix = join(dir, 'global');
  await mkdir(join(prefix, 'lib'), { recursive: true });
  if (readOnlyPrefix) {
    for (const locked of [join(prefix, 'lib'), prefix]) {
      await chmod(locked, 0o555);
      lockedDirs.push(locked);
    }
  }
  await writeFile(
    join(bin, 'node'),
    `#!/bin/sh\nif [ "$1" = -p ]; then echo ${nodeVersion}; else exec "${process.execPath}" "$@"; fi\n`
  );
  await writeFile(
    join(bin, 'npm'),
    `#!/bin/sh
if [ "$1" = prefix ]; then echo "${prefix}"; exit 0; fi
echo "npm $*" >> "${log}"
while [ "$#" -gt 0 ]; do
  if [ "$1" = --prefix ]; then target=$2; fi
  shift
done
root="$target/lib/node_modules/vespiary"
mkdir -p "$target/bin" "$root/bin"
ln -s "$root/bin/vespiary.mjs" "$target/bin/vespiary"
printf '#!/bin/sh\\necho "vespiary $*" >> "${log}"\\n[ ! -t 0 ] || echo "on a terminal" >> "${log}"\\n' > "$root/bin/vespiary.mjs"
chmod +x "$target/bin/vespiary"
`
  );
  await writeFile(
    join(bin, 'curl'),
    `#!/bin/sh
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o) out=$2; shift 2 ;;
    -*) shift ;;
    *) url=$1; shift ;;
  esac
done
echo "curl $url" >> "${log}"
case "$url" in
  ${RELEASES}/latest/download/*) file="${assets}/latest/\${url##*/}" ;;
  ${RELEASES}/download/*) file="${assets}/\${url#${RELEASES}/download/}" ;;
  https://api.github.com/*) file="${proofs}/\${url##*/}" ;;
  *) exit 22 ;;
esac
[ -f "$file" ] || exit 22
cp "$file" "$out"
`
  );
  for (const tool of ['node', 'npm', 'curl']) {
    await chmod(join(bin, tool), 0o755);
  }

  /**
   * Serves files as the assets of a release.
   *
   * @param {string} tag - The release's tag, or `latest`
   * @param {Record<string, string>} files - Asset names and contents
   */
  const publish = async (tag, files) => {
    await mkdir(join(assets, tag), { recursive: true });
    for (const [name, content] of Object.entries(files)) {
      await writeFile(join(assets, tag, name), content);
    }
  };

  /**
   * Serves what GitHub's API answers for a file's digest.
   *
   * @param {string} content - The file
   * @param {unknown} listed - The answer
   */
  const attest = async (content, listed) => {
    const digest = createHash('sha256').update(content).digest('hex');
    const name = attestationsUrl(digest).split('/').at(-1) ?? '';
    await writeFile(join(proofs, name), JSON.stringify(listed));
  };

  /**
   * Runs the script with its input piped, as `curl ... | sh` does: under setsid
   * there is no terminal at all, and with `terminal` it runs inside a
   * pseudo-terminal of its own, as in a person's shell.
   *
   * @param {string[]} args - Script arguments
   * @param {{ terminal?: boolean }} [options] - Whether to give it a terminal
   * @returns {Promise<RunResult>} Its exit code and output
   */
  const run = async (args, { terminal = false } = {}) => {
    const env = {
      PATH: `${bin}:${SYSTEM_PATH}`,
      HOME: home,
      SHELL: '/bin/sh',
      TMPDIR: tmp,
    };
    /** @type {[string, string[]]} */
    const [file, argv] = terminal
      ? [
          'script',
          ['-qec', `printf '' | sh '${script}' ${args.join(' ')}`, '/dev/null'],
        ]
      : ['setsid', ['-w', 'sh', script, ...args]];
    try {
      const { stdout, stderr } = await execFileAsync(file, argv, {
        env,
        timeout: 10_000,
      });
      return { code: 0, stdout, stderr };
    } catch (error) {
      const failure = /** @type {RunResult} */ (error);
      return {
        code: failure.code,
        stdout: failure.stdout,
        stderr: failure.stderr,
      };
    }
  };
  /**
   * Reads the commands the fake npm, curl and vespiary recorded, with the
   * script's download folder written as `<work>`, since its name is random.
   *
   * @returns {Promise<string[]>} One line per call, empty when nothing ran
   */
  const calls = async () => {
    try {
      const text = await readFile(log, 'utf8');
      return text
        .trim()
        .split('\n')
        .map(line =>
          line.replaceAll(`${tmp}/`, '').replace(/\btmp\.\w+/, '<work>')
        );
    } catch {
      return [];
    }
  };
  return { dir, home, prefix, tmp, publish, attest, run, calls };
};

/**
 * Serves a release's tarball and a SHA256SUMS that lists it.
 *
 * @param {Sandbox} box - The sandbox
 * @param {string} tag - The release's tag, or `latest`
 * @param {string} version - The version of the tarball
 */
const release = async (box, tag, version) => {
  const tarball = `vespiary-${version}.tgz`;
  const content = `tarball of ${version}`;
  const hash = createHash('sha256').update(content).digest('hex');
  await box.publish(tag, {
    [tarball]: content,
    SHA256SUMS: `${hash}  ${tarball}\n`,
  });
  await box.attest(content, sigstore.attest(hash, version));
};

/**
 * Creates a sandbox whose latest release, and v0.1.0, is 0.1.0.
 *
 * @param {SandboxOptions} [options] - As for `sandbox`
 * @returns {Promise<Sandbox>} The sandbox
 */
const released = async options => {
  const box = await sandbox(options);
  await release(box, 'latest', '0.1.0');
  await release(box, 'v0.1.0', '0.1.0');
  return box;
};

/**
 * Where the script asks for the provenance of a release's tarball.
 *
 * @param {string} version - The release
 * @returns {string} The address
 */
const proofOf = version =>
  attestationsUrl(
    createHash('sha256').update(`tarball of ${version}`).digest('hex')
  );

/**
 * Tells whether npm was ever called.
 *
 * @param {string[]} calls - The recorded commands
 * @returns {boolean} True when it installed anything
 */
const installed = calls => {
  return calls.some(line => line.startsWith('npm '));
};

describe('scripts/install.sh', () => {
  /** @type {Sandbox} */
  let box;

  beforeEach(async () => {
    box = await released();
  });

  it('keeps packed installs and upgrades safe without changing the init mask', async () => {
    const options = {
      cwd: box.dir,
      env: {
        PATH: process.env.PATH,
        HOME: box.home,
        TMPDIR: box.tmp,
        npm_config_cache: join(box.dir, 'cache'),
        npm_config_offline: 'true',
        npm_config_ignore_scripts: 'true',
        npm_config_update_notifier: 'false',
      },
      timeout: 30000,
    };
    const root = join(box.prefix, 'lib/node_modules/vespiary');
    const entry = 'bin/vespiary.mjs';
    await writeFile(
      join(box.dir, 'package.json'),
      JSON.stringify({
        name: 'vespiary',
        version: '1.0.0',
        bin: { vespiary: entry },
        files: [entry],
      })
    );
    await writeFile(join(box.dir, entry), '#!/bin/sh\necho "$1 $(umask)"\n');
    await execFileAsync('npm', ['pack', '--ignore-scripts'], options);
    for (const shell of ['sh', 'dash']) {
      try {
        await execFileAsync(shell, ['-n', SCRIPT], options);
      } catch (error) {
        if (
          shell === 'dash' &&
          /** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT'
        ) {
          continue;
        }
        throw error;
      }
      for (const mask of ['022', '002', '007', '077']) {
        const { stdout } = await execFileAsync(
          shell,
          [
            '-c',
            'umask "$1" && shift && exec "$@"',
            shell,
            mask,
            shell,
            SCRIPT,
            '--prefix',
            box.prefix,
            '--package',
            join(box.dir, 'vespiary-1.0.0.tgz'),
          ],
          options
        );
        assert.match(stdout, new RegExp(`init 0?${mask}$`, 'm'));
        for (const path of [root, join(root, 'bin'), join(root, entry)]) {
          const info = await stat(path);
          // Some npm versions add execute access for everyone to a bin file.
          assert.equal(info.mode & 0o722, 0o700, `${shell} ${mask} ${path}`);
        }
      }
    }
  });

  it('refuses unsafe package paths before reporting success', async () => {
    await appendFile(join(box.dir, 'bin/npm'), 'chmod g+w "$root/bin"\n');
    const result = await box.run(['--no-init']);
    assert.equal(result.code, 1);
    assert.ok(
      result.stderr.includes(join(box.prefix, 'lib/node_modules/vespiary/bin'))
    );
    assert.match(result.stderr, /Remove group and other write access/);
    assert.doesNotMatch(result.stdout, /Installed\./);
  });

  it('warns about the folders above the package that others can write, and still installs', async () => {
    const lib = join(box.prefix, 'lib');
    await chmod(box.prefix, 0o755);
    await chmod(lib, 0o775);
    const result = await box.run(['--no-init']);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /Installed\./);
    assert.deepEqual(result.stderr.match(/chmod .*/g), [`chmod go-w '${lib}'`]);
    const info = await stat(lib);
    assert.equal(info.mode & 0o777, 0o775, 'the installer never changes modes');
  });

  it('installs the requested release, checked against its SHA256SUMS, into the writable global prefix and runs init with the rest', async () => {
    const result = await box.run([
      '--version',
      '0.1.0',
      '--',
      '--orchestrator',
      'claude',
      '--non-interactive',
    ]);
    assert.equal(result.code, 0, result.stderr);
    const calls = await box.calls();
    assert.deepEqual(calls, [
      `curl ${RELEASES}/download/v0.1.0/SHA256SUMS`,
      `curl ${RELEASES}/download/v0.1.0/vespiary-0.1.0.tgz`,
      `curl ${proofOf('0.1.0')}`,
      `npm install --global --prefix ${box.prefix} --no-fund --no-audit <work>/vespiary-0.1.0.tgz`,
      'vespiary init --orchestrator claude --non-interactive',
    ]);
    assert.match(result.stdout, /Checked vespiary-0\.1\.0\.tgz/);
    assert.match(result.stdout, /Checked the build provenance/);
    const left = await readdir(box.tmp);
    assert.deepEqual(left, [], 'the download folder is left behind');
  });

  it('installs the release the latest SHA256SUMS names, from that release', async () => {
    await release(box, 'latest', '0.3.0');
    await release(box, 'v0.3.0', '0.3.0');
    const result = await box.run(['--no-init']);
    assert.equal(result.code, 0, result.stderr);
    const calls = await box.calls();
    assert.deepEqual(calls, [
      `curl ${RELEASES}/latest/download/SHA256SUMS`,
      `curl ${RELEASES}/download/v0.3.0/vespiary-0.3.0.tgz`,
      `curl ${proofOf('0.3.0')}`,
      `npm install --global --prefix ${box.prefix} --no-fund --no-audit <work>/vespiary-0.3.0.tgz`,
    ]);
  });

  it('installs nothing when the tarball does not match SHA256SUMS', async () => {
    await box.publish('v0.1.0', { 'vespiary-0.1.0.tgz': 'tampered' });
    const result = await box.run(['--version', '0.1.0']);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /does not match SHA256SUMS/);
    const calls = await box.calls();
    assert.equal(installed(calls), false);
    const left = await readdir(box.tmp);
    assert.deepEqual(left, [], 'the download folder is left behind');
  });

  it('installs nothing of a tarball that release.yml did not build for its tag', async () => {
    const content = 'replaced in the release';
    const hash = createHash('sha256').update(content).digest('hex');
    await box.publish('v0.1.0', {
      'vespiary-0.1.0.tgz': content,
      SHA256SUMS: `${hash}  vespiary-0.1.0.tgz\n`,
    });
    const unlisted = await box.run(['--version', '0.1.0']);
    assert.equal(unlisted.code, 1);
    assert.match(
      unlisted.stderr,
      /cannot fetch the build provenance of vespiary-0\.1\.0\.tgz/
    );
    await box.attest(
      content,
      sigstore.attest(hash, '0.1.0', { ref: 'refs/heads/main' })
    );
    const forged = await box.run(['--version', '0.1.0']);
    assert.equal(forged.code, 1);
    assert.match(forged.stderr, /release\.yml at tag v0\.1\.0 did not sign it/);
    assert.match(forged.stderr, /vespiary-0\.1\.0\.tgz was not installed/);
    const calls = await box.calls();
    assert.equal(installed(calls), false);
    const left = await readdir(box.tmp);
    assert.deepEqual(left, [], 'the download folder is left behind');
  });

  it('installs nothing when the release is missing or its SHA256SUMS names another version', async () => {
    const missing = await box.run(['--version', '9.9.9']);
    assert.equal(missing.code, 1);
    assert.match(missing.stderr, /cannot download .*\/v9\.9\.9\/SHA256SUMS/);
    await release(box, 'v0.2.0', '0.1.0');
    const other = await box.run(['--version', '0.2.0']);
    assert.equal(other.code, 1);
    assert.match(
      other.stderr,
      /lists vespiary-0\.1\.0\.tgz, not vespiary-0\.2\.0\.tgz/
    );
    const calls = await box.calls();
    assert.equal(installed(calls), false);
  });

  it(
    "asks init's questions on the terminal when the script itself arrives on standard input",
    {
      skip: skipUnless(
        hasTerminal,
        'requires script with a working shell and controlling terminal'
      ),
    },
    async () => {
      const result = await box.run([], { terminal: true });
      assert.equal(result.code, 0, result.stderr);
      const calls = await box.calls();
      assert.deepEqual(calls.slice(4), ['vespiary init', 'on a terminal']);
    }
  );

  it('says init asks nothing when there is no terminal at all', async () => {
    const result = await box.run([]);
    assert.equal(result.code, 0, result.stderr);
    const calls = await box.calls();
    assert.deepEqual(calls.slice(4), ['vespiary init']);
    assert.match(result.stdout, /No terminal to ask on/);
  });

  it('only installs with --no-init', async () => {
    const result = await box.run(['--no-init']);
    assert.equal(result.code, 0, result.stderr);
    const calls = await box.calls();
    assert.deepEqual(calls.slice(3), [
      `npm install --global --prefix ${box.prefix} --no-fund --no-audit <work>/vespiary-0.1.0.tgz`,
    ]);
    assert.match(result.stdout, /init/);
  });

  // root can write anywhere, so there is nothing to fall back from.
  it(
    'falls back to ~/.local without a writable global prefix, and says when it is not on PATH',
    {
      skip: process.getuid?.() === 0,
    },
    async () => {
      const locked = await released({ readOnlyPrefix: true });
      const result = await locked.run(['--no-init']);
      assert.equal(result.code, 0, result.stderr);
      const calls = await locked.calls();
      assert.deepEqual(calls.slice(3), [
        `npm install --global --prefix ${join(locked.home, '.local')} --no-fund --no-audit <work>/vespiary-0.1.0.tgz`,
      ]);
      assert.match(result.stdout, /is not on your PATH/);
    }
  );

  it('installs an explicit package spec as given, into an explicit prefix', async () => {
    const prefix = join(box.dir, 'custom');
    const result = await box.run([
      '--prefix',
      prefix,
      '--package',
      'github:ovflowd/vespiary#main',
      '--no-init',
    ]);
    assert.equal(result.code, 0, result.stderr);
    const calls = await box.calls();
    assert.deepEqual(calls, [
      `npm install --global --prefix ${prefix} --no-fund --no-audit github:ovflowd/vespiary#main`,
    ]);
  });

  it('refuses Node older than 26.13 before downloading anything', async () => {
    for (const version of ['24.24.0', '26.12.1']) {
      const old = await released({ nodeVersion: version });
      const result = await old.run([]);
      assert.equal(result.code, 1);
      assert.match(result.stderr, /too old: Vespiary needs 26\.13 or later/);
      const calls = await old.calls();
      assert.deepEqual(calls, []);
    }
  });

  it('accepts newer majors', async () => {
    const newer = await released({ nodeVersion: '27.0.0' });
    const result = await newer.run(['--no-init']);
    assert.equal(result.code, 0, result.stderr);
  });

  it('rejects unknown options and odd versions', async () => {
    const unknown = await box.run(['--frobnicate']);
    assert.equal(unknown.code, 1);
    assert.match(unknown.stderr, /unknown option/);
    for (const version of ['$(reboot)', '0.1.0;id', '0.1.0/../x', 'v0.1.0']) {
      const odd = await box.run(['--version', version]);
      assert.equal(odd.code, 1);
      assert.match(odd.stderr, /must be a version/);
    }
    const calls = await box.calls();
    assert.deepEqual(calls, []);
  });

  it('never runs sudo', async () => {
    const text = await readFile(SCRIPT, 'utf8');
    assert.doesNotMatch(text.replaceAll(/^\s*#.*$/gm, ''), /\bsudo\b/);
  });
});
