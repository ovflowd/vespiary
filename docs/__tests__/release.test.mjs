import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmod,
  copyFile,
  mkdir,
  mkdtempDisposable,
  readFile,
  readdir,
  realpath,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { it } from 'node:test';

import { codeBlocksOf } from '#scripts/docs/markdown.mjs';
import { ROOT, readText } from '#test/repo.mjs';
import { tarballDownloadSteps } from '#updates/system.mjs';

/** @import { SpawnSyncReturns } from 'node:child_process' */

const packageJson = await readText('package.json');
/** The release that the install guides and the Compose example name. */
const { version } = JSON.parse(packageJson);

it('publishes only completed backups without replacing earlier copies', async t => {
  if (process.platform !== 'linux') {
    t.skip('these deployment examples target Linux');
    return;
  }
  const bareMetal = await readText('docs/deployment/bare-metal.md');
  const helper = codeBlocksOf(bareMetal).find(block =>
    block.code.startsWith('backup_once()')
  )?.code;
  assert.ok(helper);

  const stubs = `
date() { printf '%s\\n' 2026-12-20; }
cd() { :; }
write_backup() {
  printf '%s' 'new backup'
  if [ "$BACKUP_SCENARIO" = concurrent ]; then
    backup_once "$BACKUP_NAME" printf '%s' 'existing backup' || return 2
  fi
  if [ "$BACKUP_SCENARIO" = failure ]; then return 42; fi
}
pg_dump() {
  [ "$PGSERVICE" = vespiary ] && [ "$1" = --format=custom ] || return 3
  write_backup
}
cat() { write_backup; }
`;

  for (const [site, page, command, extension] of [
    ['PostgreSQL', bareMetal, 'pg_dump --format=custom', 'dump'],
  ]) {
    const example = codeBlocksOf(page).find(
      block => block.lang === 'sh' && block.code.includes(command)
    )?.code;
    assert.ok(example, site);
    for (const [scenario, existing, status, outcome] of /** @type {const} */ ([
      ['success', false, 0, 'new backup'],
      ['failure', false, 42, ''],
      ['failure', true, 42, 'existing backup'],
      ['success', true, 1, 'existing backup'],
      ['concurrent', false, 1, 'existing backup'],
    ])) {
      await t.test(
        `${site}: ${scenario}${existing ? ' on retry' : ''}`,
        async () => {
          await using temp = await mkdtempDisposable(
            join(tmpdir(), 'backup-doc-')
          );
          const name = `vespiary-2026-12-20.${extension}`;
          const path = join(temp.path, name);
          if (existing) {
            await writeFile(path, 'existing backup', { mode: 0o600 });
          }
          const result = spawnSync(
            'sh',
            ['-c', [helper, stubs, example].join('\n')],
            {
              cwd: temp.path,
              env: {
                PATH: process.env.PATH,
                BACKUP_NAME: name,
                BACKUP_SCENARIO: scenario,
              },
              encoding: 'utf8',
              timeout: 5000,
            }
          );
          assert.ifError(result.error);
          assert.equal(result.status, status, result.stderr);
          const files = await readdir(temp.path);
          assert.deepEqual(files, outcome ? [name] : []);
          if (outcome) {
            const contents = await readFile(path, 'utf8');
            const info = await stat(path);
            assert.equal(contents, outcome);
            assert.equal(info.mode & 0o777, 0o600);
          }
        }
      );
    }
  }
});

const releaseStubs = {
  curl: `asset=\${2##*/}
[ "$asset" != "$RELEASE_FAILED_DOWNLOAD" ] || exit 1
if [ "$asset" = SHA256SUMS ]; then
  printf '%s' "$RELEASE_SUMS" > SHA256SUMS
  printf '%s' "$RELEASE_CONTENT" > another.tgz
else
  printf '%s' "$RELEASE_CONTENT" > "$asset"
fi`,
  npm: String.raw`printf '%s\n' "$*"`,
  gh: String.raw`printf 'gh %s\n' "$@"
exit "$RELEASE_ATTESTATION_STATUS"`,
  'apt-get': ':',
};

/** @param {string} bin */
async function writeReleaseBin(bin) {
  for (const utility of ['mktemp', 'awk', 'sha256sum']) {
    await symlink(join('/usr/bin', utility), join(bin, utility));
  }
  for (const [command, body] of Object.entries(releaseStubs)) {
    await writeFile(
      join(bin, command),
      `#!/bin/sh\n[ "$1" != --probe ] || exit 0\n${body}\n`,
      {
        mode: 0o755,
      }
    );
  }
}

/**
 * @param {string} bin
 * @returns {{ env: { PATH: string }, encoding: 'utf8', timeout: number }}
 */
function releaseOptions(bin) {
  // A noexec mount can make the shell skip a stub and search later PATH entries.
  assert.ok(!bin.includes(':'), 'release bin must be a single PATH entry');
  const options = {
    env: { PATH: bin },
    encoding: /** @type {const} */ ('utf8'),
    timeout: 5000,
  };
  for (const command of Object.keys(releaseStubs)) {
    const probe = spawnSync(join(bin, command), ['--probe'], options);
    assert.equal(
      probe.status,
      0,
      `Cannot execute ${command} stub: ${probe.error ?? probe.stderr}`
    );
  }
  return options;
}

it('isolates release commands and rejects unusable stubs before running snippets', async t => {
  if (process.platform !== 'linux') {
    t.skip('Linux install examples');
    return;
  }
  for (const command of Object.keys(releaseStubs)) {
    await t.test(command, async () => {
      await using bin = await mkdtempDisposable(join(tmpdir(), 'release-bin-'));
      await writeReleaseBin(bin.path);
      assert.equal(releaseOptions(bin.path).env.PATH, bin.path);
      await chmod(join(bin.path, command), 0o644);
      assert.throws(
        () => releaseOptions(bin.path),
        new RegExp(`Cannot execute ${command} stub`)
      );
    });
  }
});

const releaseInstallGuides = ['README.md', 'docs/deployment/bare-metal.md'];
const tarball = `vespiary-${version}.tgz`;
const content = 'release asset';
const sum = createHash('sha256').update(content).digest('hex');
const manifest = `${sum}  ${tarball}\n`;

/**
 * Reads the published shell commands from the version selection through npm.
 * @param {string} source
 * @returns {Promise<string>}
 */
const releaseInstallExample = async source => {
  const page = await readText(source);
  const blocks = codeBlocksOf(page).filter(block => block.lang === 'sh');
  const download = blocks.findIndex(block =>
    block.code.includes(`version=${version}`)
  );
  const install = blocks.findIndex(block =>
    block.code.includes('npm install --global --engine-strict "./$tarball"')
  );
  assert.ok(download >= 0 && install >= download, source);
  return blocks
    .slice(download, install + 1)
    .map(block => block.code)
    .join('\n');
};

it('scopes published attestations to the release workflow and version tag', async t => {
  if (process.platform !== 'linux') {
    t.skip('the install examples use GNU sha256sum');
    return;
  }
  for (const source of [...releaseInstallGuides, 'docs/security.md']) {
    await t.test(source, async () => {
      const sbom = source === 'docs/security.md';
      let command;
      if (sbom) {
        const page = await readText(source);
        const block = codeBlocksOf(page).find(({ code }) =>
          code.includes('gh attestation verify')
        );
        assert.ok(block);
        command = `version=${version}\n${block.code}`;
      } else {
        const script = await releaseInstallExample(source);
        command = script.replace(
          'verify_provenance=no',
          'verify_provenance=yes'
        );
      }
      await using bin = await mkdtempDisposable(join(tmpdir(), 'release-bin-'));
      await writeReleaseBin(bin.path);
      const options = releaseOptions(bin.path);
      await using temp = await mkdtempDisposable(
        join(tmpdir(), 'release-doc-')
      );
      const result = spawnSync('/bin/sh', ['-c', command], {
        ...options,
        cwd: temp.path,
        env: {
          ...options.env,
          TMPDIR: temp.path,
          RELEASE_CONTENT: content,
          RELEASE_SUMS: manifest,
          RELEASE_ATTESTATION_STATUS: '0',
        },
      });
      assert.ifError(result.error);
      if (!sbom) {
        assert.match(
          result.stdout,
          /^install --global --engine-strict \.\/vespiary-/m
        );
      }
      assert.equal(result.status, 0, result.stderr);
      const args = result.stdout
        .split('\n')
        .filter(line => line.startsWith('gh '))
        .map(line => line.slice(3));
      assert.deepEqual(args, [
        'attestation',
        'verify',
        tarball,
        '--repo',
        'ovflowd/vespiary',
        '--signer-workflow',
        'ovflowd/vespiary/.github/workflows/release.yml',
        '--source-ref',
        `refs/tags/v${version}`,
        ...(sbom ? ['--predicate-type', 'https://spdx.dev/Document/v2.3'] : []),
      ]);
    });
  }
});

it('installs only after successful downloads and verification of the exact tarball', async t => {
  if (process.platform !== 'linux') {
    t.skip('the examples use GNU sha256sum');
    return;
  }
  await using bin = await mkdtempDisposable(join(tmpdir(), 'release-bin-'));
  await writeReleaseBin(bin.path);
  const options = releaseOptions(bin.path);
  /** @type {[string, string][]} */
  const shells = [];
  for (const name of ['sh', 'dash']) {
    const lookup = spawnSync(
      '/bin/sh',
      ['-c', 'command -v "$1"', 'lookup', name],
      {
        ...options,
        env: { PATH: process.env.PATH },
      }
    );
    assert.ifError(lookup.error);
    if (name === 'dash' && lookup.status) {
      continue;
    }
    assert.equal(lookup.status, 0, lookup.stderr);
    shells.push([name, resolve(lookup.stdout.trim())]);
  }
  const decoy = `${sum}  another.tgz\n`;
  for (const source of [...releaseInstallGuides, 'update command']) {
    let script;
    if (source === 'update command') {
      script = [
        ...tarballDownloadSteps(
          'https://example.invalid/release',
          tarball,
          'SHA256SUMS'
        ),
        `npm install --global --engine-strict ./${tarball}`,
      ].join(' && ');
    } else {
      script = await releaseInstallExample(source);
    }
    for (const [shell, executable] of shells) {
      /** @type {SpawnSyncReturns<string>} */
      const syntax = spawnSync(executable, ['-n'], {
        ...options,
        input: script,
      });
      assert.ifError(syntax.error);
      assert.equal(syntax.status, 0, `${source} (${shell}): ${syntax.stderr}`);
      for (const [scenario, sums, failedDownload] of [
        ['matching checksum', manifest, ''],
        ...(source === 'update command'
          ? []
          : [['failed attestation', manifest, '']]),
        ['mismatched checksum', `${'0'.repeat(64)}  ${tarball}\n`, ''],
        ['checksum for another asset', decoy, ''],
        ['tarball download failed', manifest, tarball],
        ['manifest download failed', manifest, 'SHA256SUMS'],
      ]) {
        await t.test(`${source} (${shell}): ${scenario}`, async () => {
          await using temp = await mkdtempDisposable(
            join(tmpdir(), 'release-doc-')
          );
          const env = {
            ...options.env,
            TMPDIR: temp.path,
            RELEASE_CONTENT: content,
            RELEASE_SUMS: sums,
            RELEASE_FAILED_DOWNLOAD: failedDownload,
            RELEASE_ATTESTATION_STATUS: '1',
          };
          const command =
            scenario === 'failed attestation'
              ? script.replace('verify_provenance=no', 'verify_provenance=yes')
              : script;
          const result = spawnSync(executable, ['-c', command], {
            ...options,
            cwd: temp.path,
            env,
          });
          assert.ifError(result.error);
          if (scenario === 'matching checksum') {
            assert.equal(result.status, 0, result.stderr);
            assert.match(
              result.stdout,
              /^install --global --engine-strict \.\/vespiary-/m
            );
          } else {
            assert.notEqual(result.status, 0, result.stdout);
            assert.doesNotMatch(result.stdout, /^install --global/m);
          }
        });
      }
    }
  }
});

it('pins the Compose quickstart to the documented release', async t => {
  const env = { PATH: process.env.PATH, TMPDIR: tmpdir() };
  const options = {
    env,
    encoding: /** @type {const} */ ('utf8'),
    timeout: 5000,
  };
  if (spawnSync('docker', ['compose', 'version'], options).status !== 0) {
    t.skip('Docker Compose CLI is unavailable');
    return;
  }
  const page = await readText('docs/deployment/docker.md');
  const block = codeBlocksOf(page).find(candidate =>
    candidate.code.includes('docker compose up -d')
  );
  const setup = block?.code
    .split('\n')
    .find(line => line.endsWith('.env.example > .env'));
  assert.ok(setup);
  await using temp = await mkdtempDisposable(join(tmpdir(), 'compose-doc-'));
  const cwd = temp.path;
  for (const file of ['.env.example', 'compose.yaml', 'compose.cluster.yaml']) {
    await copyFile(join(ROOT, 'deploy/compose', file), join(cwd, file));
  }
  for (const command of [setup, 'cp .env.example .env']) {
    const copied = spawnSync('sh', ['-c', command], { ...options, cwd });
    assert.equal(copied.status, 0, copied.stderr);
    await writeFile(
      join(cwd, '.env'),
      'POSTGRES_PASSWORD=fixture\nVESPIARY_MASTER_KEY=fixture\n',
      { flag: 'a' }
    );
    for (const [file, ...services] of [
      ['compose.yaml', 'vespiary'],
      ['compose.cluster.yaml', 'node-a', 'node-b'],
    ]) {
      const resolved = spawnSync(
        'docker',
        ['compose', '-f', file, 'config', '--format', 'json'],
        { ...options, cwd }
      );
      assert.equal(resolved.status, 0, resolved.stderr);
      const config = JSON.parse(resolved.stdout);
      for (const service of services) {
        assert.equal(
          config.services[service].image,
          `ghcr.io/ovflowd/vespiary:${version}`
        );
      }
    }
  }
});

it('loads the nerdctl Compose seccomp profile from the documented env file', async t => {
  const options = {
    env: { PATH: process.env.PATH, TMPDIR: tmpdir() },
    encoding: /** @type {const} */ ('utf8'),
    timeout: 5000,
  };
  if (spawnSync('docker', ['compose', 'version'], options).status !== 0) {
    t.skip('Docker Compose CLI is unavailable');
    return;
  }

  const page = await readText('docs/deployment/docker.md');
  const blocks = codeBlocksOf(page);
  const profileSetting = blocks.find(block =>
    block.code.startsWith('VESPIARY_SECCOMP_PROFILE=')
  )?.code;
  assert.ok(profileSetting);

  await using temp = await mkdtempDisposable(
    join(tmpdir(), "a user's checkout-")
  );
  const cwd = await realpath(temp.path);
  const composeDir = 'deploy/compose';
  const profile = 'deploy/coder/docker/vespiary-seccomp.json';
  const expectedProfile = await readText(profile);
  await mkdir(join(cwd, composeDir), { recursive: true });
  await mkdir(join(cwd, 'deploy/coder/docker'), { recursive: true });
  await copyFile(join(ROOT, profile), join(cwd, profile));
  await writeFile(
    join(cwd, composeDir, '.env'),
    [
      'POSTGRES_PASSWORD=fixture',
      'VESPIARY_MASTER_KEY=fixture',
      profileSetting.replace('/absolute/path/to/vespiary', () =>
        cwd.replaceAll("'", "\\'")
      ),
    ].join('\n')
  );

  for (const [file, ...services] of [
    ['compose.yaml', 'vespiary'],
    ['compose.cluster.yaml', 'node-a', 'node-b'],
  ]) {
    await t.test(file, async () => {
      const path = `${composeDir}/${file}`;
      await copyFile(join(ROOT, path), join(cwd, path));
      const launch = blocks.find(
        block =>
          block.code.startsWith('nerdctl compose ') &&
          block.code.trimEnd().endsWith(`-f ${path} up -d`)
      )?.code;
      assert.ok(launch);
      assert.match(
        launch,
        /^nerdctl compose --env-file deploy\/compose\/\.env /
      );

      // Model the VM boundary with an explicit environment. Use Compose
      // interpolation without a daemon and check the file nerdctl would open.
      const config = launch
        .replace(/^nerdctl /, 'docker ')
        .replace(/ up -d\s*$/, ' config --format json');
      const result = spawnSync('sh', ['-ec', config], {
        ...options,
        cwd,
      });
      assert.ifError(result.error);
      assert.equal(result.status, 0, result.stderr);
      const resolved = JSON.parse(result.stdout);
      for (const service of services) {
        const security = /** @type {string[]} */ (
          resolved.services[service].security_opt
        );
        const option = security.find(value => value.startsWith('seccomp='));
        const profilePath = option?.slice('seccomp='.length);
        assert.equal(profilePath, join(cwd, profile));
        const data = await readFile(profilePath, 'utf8');
        assert.equal(data, expectedProfile);
      }
    });
  }
});
