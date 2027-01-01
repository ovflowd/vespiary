import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { statSync } from 'node:fs';
import { mkdtempDisposable, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, matchesGlob } from 'node:path';
import { describe, it } from 'node:test';
import { promisify } from 'node:util';

import { ROOT, listFiles, readText, readYaml } from '#test/repo.mjs';

const run = promisify(execFile);

const PINNED =
  /^([\w.-]+\/[\w.-]+)(\/[\w./-]+)?@([0-9a-f]{40}) # v\d+(\.\d+)*$/;

const workflows = await listFiles(
  '.github/workflows',
  name => name.endsWith('.yml') || name.endsWith('.yaml')
);

/**
 * Lists a workflow's jobs.
 *
 * @param {any} workflow - The parsed workflow
 * @returns {[string, any][]} Job id and job, in file order
 */
const jobsOf = workflow => {
  return Object.entries(workflow.jobs ?? {});
};

/**
 * Lists the runner images a job runs on, expanding a matrix of them, given as
 * a list or in `include` entries.
 *
 * @param {any} job - The parsed job
 * @returns {string[]} The `runs-on` labels
 */
const runnersOf = job => {
  const label = String(job['runs-on']);
  const matrix = /^\$\{\{\s*matrix\.(\w+)\s*\}\}$/.exec(label);
  if (matrix) {
    const key = /** @type {string} */ (matrix[1]);
    const values =
      job.strategy.matrix[key] ??
      job.strategy.matrix.include.map((/** @type {any} */ entry) => entry[key]);
    return values.map(String);
  }
  return [label];
};

/**
 * Lists the endpoints a job's Harden-Runner step allows.
 *
 * @param {any} job - The parsed job
 * @returns {string[]} The `host:port` entries
 */
const endpointsOf = job => {
  return String(job.steps[0].with?.['allowed-endpoints'] ?? '')
    .split(/\s+/)
    .filter(Boolean);
};

/**
 * Collects every `uses:` value with its trailing comment, which the YAML parser drops.
 *
 * @param {string} text - The workflow's text
 * @returns {string[]} The values as written
 */
const usesLines = text => {
  return [...text.matchAll(/^\s*(?:-\s+)?uses:\s*(.+?)\s*$/gm)].map(
    match => /** @type {string} */ (match[1])
  );
};

describe('GitHub workflows', () => {
  it('exist for CI, CodeQL, Scorecard, dependency review, zizmor, the image, the release and the docs', () => {
    for (const name of [
      'ci',
      'docs',
      'codeql',
      'scorecard',
      'dependency-review',
      'zizmor',
      'docker',
      'release',
    ]) {
      assert.ok(
        workflows.includes(`.github/workflows/${name}.yml`),
        `${name}.yml is missing`
      );
    }
  });

  it('build Storybook and run its story tests on every push and pull request, with only the Chromium shell', async () => {
    assert.ok(
      workflows.includes('.github/workflows/storybook.yml'),
      'storybook.yml is missing'
    );
    const storybook = await readYaml('.github/workflows/storybook.yml');
    assert.deepEqual(storybook.on.push.branches, [
      'main',
      '[0-9]+.[0-9]+.[0-9]+',
    ]);
    assert.ok('pull_request' in storybook.on);
    const runs = jobsOf(storybook).flatMap(([, job]) =>
      (job.steps ?? []).map((/** @type {any} */ step) => step.run)
    );
    assert.ok(runs.includes('node --run storybook:build'));
    assert.ok(
      runs.includes(
        'node --run test:storybook -- --project "storybook-$PROJECT*" --shard "$SHARD/2"'
      )
    );
    assert.deepEqual(storybook.jobs.shard.strategy.matrix.project, [
      'light-small',
      'light-large',
      'dark-small',
      'dark-large',
    ]);
    assert.deepEqual(storybook.jobs.shard.strategy.matrix.shard, [1, 2]);
    // Each project of the stories belongs to one of them.
    const { default: config } =
      await import('../../.storybook/vitest.config.mjs');
    for (const { test } of /** @type {any[]} */ (config.test?.projects ?? [])) {
      const jobs = storybook.jobs.shard.strategy.matrix.project.filter(
        (/** @type {string} */ project) =>
          matchesGlob(test.name, `storybook-${project}*`)
      );
      assert.equal(jobs.length, 1, test.name);
    }
    assert.equal(storybook.jobs.stories.needs, 'shard');
    assert.equal(
      storybook.jobs.stories.name,
      'Component stories and accessibility'
    );
    // The runner image has the libraries Chromium needs; `--with-deps` would
    // need the sudo Harden-Runner takes away.
    const installs = runs.filter(line => /playwright install/.test(line ?? ''));
    assert.deepEqual(installs, [
      'npx --no-install playwright install --only-shell chromium',
    ]);
  });

  for (const path of workflows) {
    describe(path, async () => {
      const text = await readText(path);
      const workflow = await readYaml(path);

      it('pins every action by a full commit SHA with a version comment', () => {
        const lines = usesLines(text);
        assert.ok(lines.length > 0);
        for (const line of lines) {
          // A workflow of this repository runs at the same commit as its caller.
          if (line.startsWith('./.github/workflows/')) {
            continue;
          }
          assert.match(line, PINNED, `${line} is not pinned by SHA`);
        }
      });

      it('sets read-only or empty default permissions, and permissions on every job', () => {
        assert.notEqual(
          workflow.permissions,
          undefined,
          'top-level permissions missing'
        );
        const top = workflow.permissions;
        assert.ok(
          (typeof top === 'object' && Object.keys(top).length === 0) ||
            (typeof top === 'object' &&
              Object.entries(top).every(([, level]) => level === 'read')),
          'top-level permissions must be {} or read-only'
        );
        for (const [name, job] of jobsOf(workflow)) {
          assert.notEqual(
            job.permissions,
            undefined,
            `job ${name} has no permissions`
          );
        }
      });

      it('starts every job with Harden-Runner, blocking egress on Linux and taking sudo away', () => {
        for (const [name, job] of jobsOf(workflow)) {
          // A job that calls a reusable workflow has no steps; the called workflow's jobs harden themselves.
          if (job.uses) {
            continue;
          }
          const [first] = job.steps ?? [];
          assert.match(
            String(first?.uses),
            /^step-security\/harden-runner@/,
            `the first step of ${name} is not Harden-Runner`
          );
          const options = first.with ?? {};
          const systems = runnersOf(job);
          if (systems.every(system => system.startsWith('ubuntu-'))) {
            assert.equal(options['egress-policy'], 'block', name);
            const endpoints = endpointsOf(job);
            assert.ok(endpoints.length > 0, `${name} allows no endpoint`);
            for (const endpoint of endpoints) {
              assert.match(endpoint, /^[\w*.-]+:(443|80)$/, name);
            }
            // Jobs that start containers (docker, or a container action) keep them and lose only sudo.
            // The job on the oldest Git has to install it first, and gives
            // sudo up itself: its own test below holds it to that.
            assert.ok(
              options['disable-sudo-and-containers'] === true ||
                options['disable-sudo'] === true ||
                (path === '.github/workflows/ci.yml' && name === 'oldest-git'),
              `${name} keeps sudo`
            );
          } else {
            // Harden-Runner can only audit on macOS and Windows.
            assert.equal(options['egress-policy'], 'audit', name);
          }
        }
      });

      it('checks out without persisting credentials', () => {
        for (const [name, job] of jobsOf(workflow)) {
          for (const step of job.steps ?? []) {
            if (
              typeof step.uses === 'string' &&
              step.uses.startsWith('actions/checkout@')
            ) {
              assert.equal(
                step.with?.['persist-credentials'],
                false,
                `checkout in ${name} persists credentials`
              );
            }
          }
        }
      });

      it('never interpolates expressions into run scripts', () => {
        for (const [name, job] of jobsOf(workflow)) {
          for (const step of job.steps ?? []) {
            if (typeof step.run === 'string') {
              assert.doesNotMatch(
                step.run,
                /\$\{\{/,
                `a run step in ${name} interpolates an expression; use env`
              );
            }
          }
        }
      });

      it('does not run on pull_request_target', () => {
        const triggers =
          typeof workflow.on === 'string'
            ? [workflow.on]
            : Object.keys(workflow.on ?? {});
        assert.equal(triggers.includes('pull_request_target'), false);
      });

      it('has a timeout on every job', () => {
        for (const [name, job] of jobsOf(workflow)) {
          // A job that calls a reusable workflow cannot set one; the called workflow's jobs have their own.
          if (job.uses) {
            continue;
          }
          assert.equal(
            typeof job['timeout-minutes'],
            'number',
            `job ${name} has no timeout-minutes`
          );
        }
      });
    });
  }

  it('uses one SHA per action across all workflows', async () => {
    /** @type {Map<string, Set<string>>} */
    const shas = new Map();
    for (const path of workflows) {
      const text = await readText(path);
      for (const line of usesLines(text)) {
        const match = PINNED.exec(line);
        if (!match) {
          continue;
        }
        const repo = /** @type {string} */ (match[1]);
        const set = shas.get(repo) ?? new Set();
        set.add(/** @type {string} */ (match[3]));
        shas.set(repo, set);
      }
    }
    for (const [repo, set] of shas) {
      assert.equal(
        set.size,
        1,
        `${repo} is pinned to ${set.size} different SHAs`
      );
    }
  });

  it('shards the same Node files and checks the original thresholds after merging', async () => {
    const ci = await readYaml('.github/workflows/ci.yml');
    const raw = await readText('package.json');
    const { scripts } = JSON.parse(raw);
    const [coverage, options] = scripts['test:ci'].split(' node --test ');
    const { shard: shards } = ci.jobs.test.strategy.matrix;
    assert.deepEqual(
      shards,
      Array.from({ length: 14 }, (_, i) => i + 1)
    );
    assert.equal(
      scripts['test:ci:shard'],
      `node scripts/shard.mjs "$SHARD/${shards.length}" ${options}`
    );
    // The shards trim their coverage, so it fits in memory in one go, which
    // takes an eighth of the time.
    assert.equal(
      scripts['test:ci:report'],
      coverage.replace('c8 --merge-async ', 'c8 report ')
    );
    assert.equal(ci.jobs.coverage.needs, 'test');
    // Branch protection names both. Each fails unless every shard passed.
    assert.equal(ci.jobs.coverage.name, 'Node 26');
    assert.equal(ci.jobs['node-24'].name, 'Node 24');
    assert.equal(ci.jobs['node-24'].needs, 'test');
    for (const name of ['coverage', 'node-24']) {
      const job = ci.jobs[name];
      assert.equal(job.if, 'always()');
      assert.ok(
        job.steps.some(
          (/** @type {any} */ step) =>
            step.env?.RESULT === '${{ needs.test.result }}' &&
            step.run === 'test "$RESULT" = success'
        )
      );
    }
    // The shards collect coverage, without what the report ignores.
    const [test, pack, upload] = ci.jobs.test.steps.slice(-3);
    assert.equal(
      test.env.NODE_V8_COVERAGE,
      '${{ github.workspace }}/coverage/tmp'
    );
    assert.match(pack.run, /^node scripts\/trim-coverage\.mjs coverage\/tmp\n/);
    assert.equal(upload.with.name, 'raw-${{ matrix.shard }}');
    // The report needs every shard.
    const merge = ci.jobs.coverage.steps.find((/** @type {any} */ step) =>
      step.run?.includes('test:ci:report')
    );
    assert.ok(merge.run.includes(`for shard in ${shards.join(' ')}; do`));
    for (const [job, script] of [
      ['test', 'test:ci:shard'],
      ['coverage', 'test:ci:report'],
    ]) {
      const steps = ci.jobs[job].steps;
      assert.ok(
        steps.some((/** @type {any} */ step) =>
          step.run?.includes(`node --run ${script}`)
        )
      );
    }
  });

  it('tests on Node 26 with the PostgreSQL image of the Compose file, which Dependabot bumps', async () => {
    const ci = await readYaml('.github/workflows/ci.yml');
    const node = ci.jobs.test.steps.find((/** @type {any} */ step) =>
      step.uses?.startsWith('actions/setup-node@')
    );
    assert.equal(node.with['node-version'], '26');
    assert.equal(
      ci.jobs.test.services,
      undefined,
      "Dependabot never bumps a job's services: images"
    );
    const start = ci.jobs.test.steps.find((/** @type {any} */ step) =>
      /docker run\b/.test(step.run ?? '')
    );
    assert.ok(start, 'no step starts PostgreSQL');
    assert.match(
      start.run,
      /docker compose --file deploy\/compose\/compose\.yaml config --images postgres/
    );
    assert.match(
      ci.jobs.test.env.VESPIARY_TEST_PG_URL,
      /^postgres:\/\/[^@]+@127\.0\.0\.1:5432\//
    );
    const runs = new Set(
      ci.jobs.lint.steps.map((/** @type {any} */ step) => step.run)
    );
    for (const script of ['lint', 'format:check', 'typecheck']) {
      assert.ok(runs.has(`node --run ${script}`), `CI does not run ${script}`);
    }
  });

  it('runs what starts Git on the oldest supported one too, with a working sandbox', async () => {
    const ci = await readYaml('.github/workflows/ci.yml');
    const job = ci.jobs['oldest-git'];
    // Branch protection names the check that waits for every shard.
    const all = ci.jobs['oldest-git-all'];
    assert.equal(all.name, 'Git on Ubuntu 24.04');
    assert.equal(all.needs, 'oldest-git');
    assert.equal(all.if, 'always()');
    assert.equal(all.steps[1].env.RESULT, '${{ needs.oldest-git.result }}');
    assert.equal(all.steps[1].run, 'test "$RESULT" = success');
    // On the runner itself: a container there cannot make the sandbox.
    assert.equal(job['runs-on'], 'ubuntu-24.04');
    assert.equal(job.container, undefined);
    // Sudo is for the step right after Harden-Runner, before the checkout.
    const [, install, ...later] = job.steps;
    assert.match(install.run, /--allow-downgrades/);
    assert.match(install.run, /rm \/etc\/sudoers\.d\/runner\nif sudo -n true/);
    const script = later
      .map((/** @type {any} */ step) => step.run ?? '')
      .join('\n');
    assert.doesNotMatch(script, /\bsudo\b|\bdocker\b/);
    assert.match(script, /MIN_GIT_VERSION/);
    const { shard } = job.strategy.matrix;
    assert.deepEqual(shard, [1, 2, 3, 4, 5, 6, 7]);
    assert.ok(
      script.includes(`node scripts/shard.mjs "$SHARD/${shard.length}" `)
    );
    // As everywhere: a home of its own for each file, and no wait for the disk.
    assert.match(
      script,
      /--import \.\/src\/__tests__\/fixtures\/machine\.mjs /
    );
    assert.match(script, /^bwrap --unshare-user /m);
    for (const area of ['git', 'executor', 'janitor', 'sources']) {
      assert.ok(script.includes(`"src/${area}/**/*.test.mjs"`), area);
    }
  });

  it('releases only after the whole of CI passed on the tag: the image, then the GitHub release', async () => {
    const ci = await readYaml('.github/workflows/ci.yml');
    assert.ok(
      'workflow_call' in ci.on,
      'ci.yml cannot be called from the release'
    );
    const release = await readYaml('.github/workflows/release.yml');
    assert.deepEqual(Object.keys(release.on), ['push']);
    assert.deepEqual(release.on.push.tags, ['v*']);
    assert.equal(release.jobs.ci.uses, './.github/workflows/ci.yml');
    assert.equal(
      release.jobs['container-smoke'].uses,
      './.github/workflows/docker.yml'
    );
    assert.deepEqual(Object.keys(release.jobs), [
      'ci',
      'container-smoke',
      'build',
      'image',
      'github-release',
    ]);
    assert.deepEqual(release.jobs.build.needs, ['ci', 'container-smoke']);
    assert.equal(release.jobs.image.needs, 'build');
    assert.equal(release.jobs['github-release'].needs, 'image');
    const notes = release.jobs['github-release'].steps
      .map((/** @type {any} */ step) => step.run)
      .join('\n');
    assert.match(notes, /gh release create "\$TAG" .*--notes-file notes.md/);
    assert.match(notes, /CHANGELOG.md has no section/);
  });

  it('publishes nothing to npm', async () => {
    const text = await readText('.github/workflows/release.yml');
    assert.doesNotMatch(
      text,
      /npm publish|registry-url|NODE_AUTH_TOKEN|NPM_TOKEN/
    );
    const release = await readYaml('.github/workflows/release.yml');
    for (const [name, job] of jobsOf(release)) {
      assert.equal(job.environment, undefined, name);
    }
    const manifest = await readText('package.json');
    assert.equal(JSON.parse(manifest).publishConfig, undefined);
  });

  it('never looks Vespiary up on, or installs it from, the npm registry', async () => {
    // Update checks and install hints must point at the GitHub release, the only place Vespiary is published.
    const pattern = String.raw`registry\.npmjs\.org/vespiary\b|\bnpm (install|i|view|show|info|exec)\b.*[ '"]vespiary(@|[^-./[:alnum:]]|$)|\bnpx vespiary\b`;
    const found = await run(
      'git',
      [
        '-c',
        `safe.directory=${ROOT}`,
        'grep',
        // Linked job worktrees can belong to the daemon. Search their files
        // like a source archive without opening the shared Git repository.
        ...(statSync(join(ROOT, '.git'), {
          throwIfNoEntry: false,
        })?.isDirectory()
          ? []
          : ['--no-index', '--exclude-standard']),
        '-nIE',
        pattern,
        '--',
        '.',
        ':!CHANGELOG.md',
        ':!.github/__tests__/workflows.test.mjs',
      ],
      { cwd: ROOT }
    ).catch((/** @type {any} */ error) => {
      // git grep exits 1 when nothing matches.
      if (error.code === 1) {
        return { stdout: '' };
      }
      throw error;
    });
    assert.equal(found.stdout, '');
  });

  it('attaches the packed tarball, its SBOM, their SHA256SUMS and attestations to the release', async () => {
    const release = await readYaml('.github/workflows/release.yml');
    const job = release.jobs['github-release'];
    assert.deepEqual(job.permissions, {
      contents: 'write',
      'id-token': 'write',
      attestations: 'write',
    });
    /** @type {any[]} */
    const steps = job.steps;
    const runs = steps.map(step => step.run ?? '');
    const check = runs.findIndex(script =>
      /tag \$TAG does not match package.json/.test(script)
    );
    const pack = runs.findIndex(script =>
      /\bnpm pack --ignore-scripts\b/.test(script)
    );
    const attest = steps.findIndex(step =>
      step.uses?.startsWith('actions/attest@')
    );
    const sbom = steps.findIndex(
      step => step.uses?.startsWith('actions/attest@') && step.with['sbom-path']
    );
    const create = runs.findIndex(script => /gh release create/.test(script));
    assert.ok(check >= 0 && check < pack && pack < attest && attest < create);
    assert.ok(pack < sbom && sbom < create);
    assert.match(
      /** @type {string} */ (runs[pack]),
      /npm sbom --sbom-format spdx --omit dev --package-lock-only > "\$sbom"/
    );
    assert.match(
      /** @type {string} */ (runs[pack]),
      /sha256sum "\$tarball" "\$sbom" > SHA256SUMS/
    );
    assert.equal(steps[attest].with['subject-path'], 'vespiary-*.tgz');
    assert.equal(steps[attest].with['sbom-path'], undefined);
    assert.equal(steps[sbom].with['subject-path'], 'vespiary-*.tgz');
    assert.equal(
      steps[sbom].with['sbom-path'],
      '${{ steps.pack.outputs.sbom }}'
    );
    assert.match(
      /** @type {string} */ (runs[create]),
      /"vespiary-\$version\.tgz" "vespiary-\$version\.spdx\.json" SHA256SUMS$/m
    );
    assert.match(/** @type {string} */ (runs[create]), /--prerelease/);
    assert.match(
      /** @type {string} */ (runs[create]),
      /sort -V[^\n]*\n\s*set -- "\$@" --latest=false/
    );
  });

  it('fails a pull request on a moderate vulnerability or a license outside the allowlist', async () => {
    const review = await readYaml('.github/workflows/dependency-review.yml');
    const step = review.jobs.review.steps.find((/** @type {any} */ candidate) =>
      candidate.uses?.startsWith('actions/dependency-review-action@')
    );
    assert.equal(step.with['fail-on-severity'], 'moderate');
    assert.equal(step.with['deny-licenses'], undefined);
    const allowed = String(step.with['allow-licenses']).split(/,\s*/);
    assert.ok(allowed.includes('MIT'), 'MIT dependencies are not allowed');
  });

  it('runs CodeQL on JavaScript and the workflows on push, pull requests and weekly', async () => {
    const codeql = await readYaml('.github/workflows/codeql.yml');
    for (const trigger of ['push', 'pull_request', 'schedule']) {
      assert.ok(trigger in codeql.on, trigger);
    }
    assert.deepEqual(codeql.jobs.analyze.strategy.matrix.language, [
      'javascript-typescript',
      'actions',
    ]);
    const init = codeql.jobs.analyze.steps.find((/** @type {any} */ step) =>
      step.uses?.startsWith('github/codeql-action/init@')
    );
    assert.equal(init.with.queries, 'security-extended');
  });

  it('builds and starts the image on pull requests and main without any write permission', async () => {
    const docker = await readYaml('.github/workflows/docker.yml');
    assert.equal(
      docker.on.push.tags,
      undefined,
      'tags publish through release.yml'
    );
    for (const [name, job] of jobsOf(docker)) {
      assert.deepEqual(job.permissions, { contents: 'read' }, name);
      const build = job.steps.find((/** @type {any} */ step) =>
        step.uses?.startsWith('docker/build-push-action@')
      );
      assert.equal(build.with.push, false, name);
      assert.ok(
        job.steps.some((/** @type {any} */ step) =>
          /State\.Health\.Status/.test(step.run ?? '')
        ),
        `${name} does not wait for the daemon to turn healthy`
      );
    }
  });

  it('keeps AppArmor policy loading out of candidate containers', async t => {
    const docker = await readYaml('.github/workflows/docker.yml');
    /** @type {{ uses?: string, run?: string }[]} */
    const steps = docker.jobs.build.steps;
    const loader = steps.findIndex(step =>
      step.run?.includes('--cap-add MAC_ADMIN')
    );
    const build = steps.findIndex(step =>
      step.uses?.startsWith('docker/build-push-action@')
    );
    assert.ok(loader >= 0 && loader < build);
    assert.match(
      String(steps[loader]?.run),
      /--entrypoint node node:[\w.-]+@sha256:[0-9a-f]{64}\b/
    );
    assert.match(
      String(steps[loader]?.run),
      /src=\/sys\/kernel\/security\/apparmor\/\.load,/
    );
    assert.doesNotMatch(
      steps.map(step => step.run).join('\n'),
      /apparmor\/\.replace\b/
    );

    for (const step of steps) {
      const start = step.run
        ?.replaceAll('\\\n', ' ')
        .split('\n')
        .find(line => /docker run\b.*\bvespiary:ci\b/.test(line));
      if (!start) {
        continue;
      }
      await t.test(
        start.includes('--detach') ? 'daemon startup' : 'review export',
        () => {
          assert.match(start, /--cap-drop ALL\b/);
          assert.match(start, /--security-opt no-new-privileges\b/);
          assert.doesNotMatch(
            start,
            /--(?:cap-add|privileged|user 0:0)\b|\/sys\/kernel\/security/
          );
        }
      );
    }
    assert.equal(
      steps.filter(step => step.run?.includes('vespiary:ci')).length,
      2
    );
  });

  it('builds each platform of the release image natively, by digest, with provenance and an SBOM', async () => {
    const release = await readYaml('.github/workflows/release.yml');
    const job = release.jobs.build;
    assert.deepEqual(job.permissions, {
      contents: 'read',
      packages: 'write',
    });
    // Under QEMU on an amd64 runner, `npm ci` in the arm64 image died with
    // SIGILL.
    assert.deepEqual(job.strategy.matrix.include, [
      { arch: 'amd64', runner: 'ubuntu-24.04' },
      { arch: 'arm64', runner: 'ubuntu-24.04-arm' },
    ]);
    assert.match(job['runs-on'], /^\$\{\{ matrix\.runner \}\}$/);
    const build = job.steps.find((/** @type {any} */ step) =>
      step.uses?.startsWith('docker/build-push-action@')
    );
    assert.match(build.with.platforms, /^linux\/\$\{\{ matrix\.arch \}\}$/);
    assert.equal(build.with.tags, undefined, 'the image job tags the list');
    assert.equal(build.with.push, undefined);
    assert.match(build.with.outputs, /\bpush-by-digest=true\b/);
    assert.match(build.with.outputs, /\bpush=true\b/);
    assert.equal(build.with.provenance, 'mode=max');
    assert.equal(build.with.sbom, true);
    const upload = job.steps.find((/** @type {any} */ step) =>
      step.uses?.startsWith('actions/upload-artifact@')
    );
    assert.equal(upload.with.name, 'digest-${{ matrix.arch }}');
    // Only a tag runs this job, so it must allow every endpoint the image
    // build reaches in docker.yml, which every change to the image runs, on
    // both runners.
    const docker = await readYaml('.github/workflows/docker.yml');
    const released = endpointsOf(job);
    for (const endpoint of endpointsOf(docker.jobs.build)) {
      assert.ok(released.includes(endpoint), `${endpoint} is blocked`);
    }
  });

  it('never builds an image under emulation', async () => {
    for (const path of workflows) {
      const text = await readText(path);
      assert.doesNotMatch(text, /docker\/setup-qemu-action@/, path);
    }
  });

  it('publishes one tagged list of the platform images, and attests it', async () => {
    const release = await readYaml('.github/workflows/release.yml');
    const job = release.jobs.image;
    assert.deepEqual(job.permissions, {
      contents: 'read',
      packages: 'write',
      'id-token': 'write',
      attestations: 'write',
    });
    /** @type {any[]} */
    const steps = job.steps;
    const download = steps.findIndex(step =>
      step.uses?.startsWith('actions/download-artifact@')
    );
    const list = steps.findIndex(step => step.id === 'list');
    const attest = steps.findIndex(step =>
      step.uses?.startsWith('actions/attest@')
    );
    assert.ok(download >= 0 && download < list && list < attest);
    assert.equal(steps[download].with.pattern, 'digest-*');
    assert.match(steps[list].run, /docker buildx imagetools create "\$@"/);
    assert.match(steps[list].run, /--tag "\$tag"/);
    assert.match(steps[list].run, /"\$IMAGE@sha256:\$digest"/);
    // The step runs without pipefail, so a failed command piped into another
    // would not fail it.
    assert.doesNotMatch(steps[list].run, /\|/);
    assert.equal(
      steps[attest].with['subject-digest'],
      '${{ steps.list.outputs.digest }}'
    );
    assert.equal(steps[attest].with['push-to-registry'], true);
  });
});

describe('dependabot', () => {
  it('updates npm, actions, the base image, compose and Terraform with a cooldown and groups', async () => {
    const config = await readYaml('.github/dependabot.yml');
    const ecosystems = new Set(
      config.updates.map(
        (/** @type {any} */ update) => update['package-ecosystem']
      )
    );
    for (const ecosystem of [
      'npm',
      'github-actions',
      'docker',
      'docker-compose',
      'terraform',
    ]) {
      assert.ok(ecosystems.has(ecosystem), `${ecosystem} is not updated`);
    }
    for (const update of config.updates) {
      assert.ok(
        update.cooldown?.['default-days'] >= 3,
        `${update['package-ecosystem']} has no cooldown`
      );
      assert.ok(
        update.groups && Object.keys(update.groups).length > 0,
        `${update['package-ecosystem']} has no group`
      );
    }
  });
});

describe('the deploy job', () => {
  it('allows every registry the Coder templates fetch modules and providers from', async () => {
    const ci = await readYaml('.github/workflows/ci.yml');
    const allowed = endpointsOf(ci.jobs.deploy);
    const templates = await listFiles('deploy/coder', name =>
      name.endsWith('.tf')
    );
    assert.ok(templates.length > 0);
    for (const path of templates) {
      const text = await readText(path);
      for (const [, source] of text.matchAll(/^\s*source\s*=\s*"([^"]+)"/gm)) {
        const parts = /** @type {string} */ (source).split('/');
        // A source without a host, or with a dotless first segment, comes from the Terraform registry.
        const host =
          parts.length > 2 && parts[0]?.includes('.')
            ? parts[0]
            : 'registry.terraform.io';
        assert.ok(
          allowed.includes(`${host}:443`),
          `${path} fetches ${source} from ${host}, which the deploy job blocks`
        );
      }
    }
  });
});

describe('repository files', () => {
  it('asks for vulnerabilities through private vulnerability reporting', async () => {
    const policy = await readText('SECURITY.md');
    const links = [...policy.matchAll(/\]\(([^)\s]+)\)/g)].map(
      match => match[1]
    );
    assert.ok(
      links.some(
        link =>
          link === 'https://github.com/ovflowd/vespiary/security/advisories/new'
      ),
      'SECURITY.md links the advisory form'
    );
    assert.match(policy, /private vulnerability reporting/i);
  });

  it('has issue forms with blank issues off, a pull request template and code owners', async () => {
    const config = await readYaml('.github/ISSUE_TEMPLATE/config.yml');
    assert.equal(config.blank_issues_enabled, false);
    for (const form of ['bug_report.yml', 'feature_request.yml']) {
      const parsed = await readYaml(`.github/ISSUE_TEMPLATE/${form}`);
      assert.ok(
        parsed.name && parsed.description && Array.isArray(parsed.body)
      );
    }
    const template = await readText('.github/PULL_REQUEST_TEMPLATE.md');
    assert.match(template, /node --run test/);
    const owners = await readText('.github/CODEOWNERS');
    assert.match(owners, /^\* @ovflowd$/m);
  });

  it('keeps the master key and the database of a home, and the join code of a cloud machine, out of commits', async () => {
    const paths = [
      '.dev/master.key',
      '.dev/vespiary.db',
      'other/master.key',
      'other/vespiary.db-wal',
      'deploy/terraform/azure/cloud-1.sh',
      'deploy/terraform/azure/terraform.tfstate.backup',
    ];
    // Exercise the shipped ignore rules even in a source archive.
    await using repo = await mkdtempDisposable(join(tmpdir(), 'ignore-'));
    const rules = await readText('.gitignore');
    await writeFile(join(repo.path, '.gitignore'), rules);
    await run('git', ['init', '-q'], { cwd: repo.path });
    const { stdout } = await run(
      'git',
      ['check-ignore', '--no-index', ...paths],
      { cwd: repo.path }
    );
    assert.deepEqual(stdout.trim().split('\n'), paths);
  });

  it('lints the Markdown and builds the docs site on every pull request', async () => {
    const ci = await readYaml('.github/workflows/ci.yml');
    const runs = new Set(
      ci.jobs.docs.steps.map((/** @type {any} */ step) => step.run)
    );
    assert.ok(runs.has('node --run lint:md'));
    assert.ok(runs.has('node --run docs:build'));
  });

  it('publishes the docs site from main only, with Pages rights in the deploy job alone', async () => {
    const docs = await readYaml('.github/workflows/docs.yml');
    assert.deepEqual(Object.keys(docs.on), ['push', 'workflow_dispatch']);
    assert.deepEqual(docs.on.push.branches, ['main']);
    assert.deepEqual(docs.jobs.build.permissions, { contents: 'read' });
    assert.deepEqual(docs.jobs.deploy.permissions, {
      pages: 'write',
      'id-token': 'write',
    });
    assert.equal(docs.jobs.deploy.environment.name, 'github-pages');
    const setup = docs.jobs.build.steps.find((/** @type {any} */ step) =>
      step.uses?.startsWith('actions/setup-node@')
    );
    assert.equal(setup.with['package-manager-cache'], false);
    assert.equal(setup.with.cache, undefined);
  });

  it('is licensed by Claudio Wunder under BUSL-1.1', async () => {
    const license = await readText('LICENSE');
    assert.match(
      license,
      /^Business Source License 1\.1\n[\s\S]*\nLicensor:\s+Claudio Wunder\n/
    );
    const manifest = await readText('package.json');
    const pkg = JSON.parse(manifest);
    assert.equal(pkg.license, 'BUSL-1.1');
  });
});
