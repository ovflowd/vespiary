import assert from 'node:assert/strict';
import {
  constants,
  link,
  mkdir,
  mkdtempDisposable,
  open,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';

import { MAX_COMMAND_OUTPUT_BYTES } from '#core/constants.mjs';
import { pathExists } from '#core/file-entry.mjs';
import { runCommand } from '#core/process.mjs';
import { shellJoin } from '#core/shell.mjs';
import { reviewSandbox } from '#test/bubblewrap.mjs';
import {
  cleanupExecutors,
  createExecutorHarness,
  createSourceRepo,
  fakeReviewPath,
  git,
  waitForState,
} from '#test/executor.mjs';
import { writeReviewDependency } from '#test/review-dependency.mjs';
import { waitUntil } from '#test/wait.mjs';

import { SETUP_MARKER } from '../constants.mjs';
import { setupSpec } from '../launch-files.mjs';
import { materialize, settleExport } from '../review-export.mjs';
import { checkInstallTree, reviewInvocation } from '../review-install.mjs';

/** @import { ExecutorRuntime, Workspace, WrapperRun } from '../types.d.ts' */
/** @import { Job } from '#services/types.d.ts' */

it('skips npm by default and for all file snapshots even with opt-in', async t => {
  const h = await createExecutorHarness();
  t.after(() => h.cleanup());
  const cwd = h.paths.worktree('local', 'j_review');
  await mkdir(cwd, { recursive: true });
  await writeFile(join(cwd, 'package-lock.json'), '{}');
  const project = await h.services.projects.create({
    name: 'local',
    sourceKind: 'path',
    source: cwd,
  });
  const runtime = /** @type {ExecutorRuntime} */ ({
    paths: h.paths,
    baseEnv: {},
  });
  const job = /** @type {Job} */ ({
    id: 'j_review',
    kind: 'review',
    mode: 'ro',
  });
  const workspace = /** @type {Workspace} */ ({
    cwd,
    root: cwd,
    isGit: true,
    created: true,
  });
  const disabled = await setupSpec(runtime, { job, project, workspace });
  assert.equal(disabled, null);
  const enabled = await h.services.projects.update(project.id, {
    reviewInstall: true,
  });
  assert.equal(enabled.reviewInstall, true);
  const explicit = await setupSpec(runtime, {
    job,
    project: { ...enabled, setupCommand: 'pnpm install --frozen-lockfile' },
    workspace,
  });
  assert.equal(explicit?.command, 'pnpm install --frozen-lockfile');
  assert.equal(explicit?.reviewInstall, false);
  for (const sourceKind of /** @type {const} */ (['scp', 'sftp', 'smb'])) {
    const result = await setupSpec(runtime, {
      job,
      project: { ...enabled, sourceKind },
      workspace,
    });
    assert.equal(result, null);
  }
  await symlink(cwd, join(cwd, 'linked'));
  await assert.rejects(
    setupSpec(runtime, {
      job,
      project: enabled,
      workspace: { ...workspace, cwd: join(cwd, 'linked') },
    }),
    /unsafe/
  );
});

it(
  'reads only a package.json of the checkout itself, and never waits for it',
  { skip: process.platform === 'win32' && 'links and FIFOs need privileges' },
  async () => {
    await using home = await mkdtempDisposable(join(tmpdir(), 'vsp-install-'));
    const root = join(home.path, 'checkout');
    const cwd = join(root, 'packages', 'app');
    const path = join(cwd, 'package.json');
    const secret = join(home.path, 'secret');
    await mkdir(cwd, { recursive: true });
    await writeFile(path, '{"workspaces":["lib/*"]}');
    await writeFile(secret, 'private words');
    await checkInstallTree(root, cwd);
    /** @type {(() => Promise<unknown>)[]} */
    const planted = [
      () => runCommand('mkfifo', [path], { env: process.env }),
      () => link(secret, path),
      () => symlink(secret, path),
    ];
    for (const plant of planted) {
      await rm(path);
      await plant();
      // Ends a read that waits for a writer.
      const stuck = setTimeout(async () => {
        await using _writer = await open(path, constants.O_RDWR);
      }, 2000);
      await assert.rejects(checkInstallTree(root, cwd), error => {
        assert.match(String(error), /cannot read|unsafe review install input/);
        assert.doesNotMatch(String(error), /private/);
        return true;
      });
      clearTimeout(stuck);
    }
    await rename(join(root, 'packages'), join(home.path, 'packages'));
    await symlink(join(home.path, 'packages'), join(root, 'packages'));
    await assert.rejects(checkInstallTree(root, cwd), /unsafe review install/);
  }
);

for (const kind of /** @type {const} */ (['tarball', 'directory'])) {
  it(`review install under Node permissions handles a ${kind} dependency`, async t => {
    const h = await createExecutorHarness();
    t.after(() => h.cleanup());
    const cwd = join(h.paths.home, 'project');
    await mkdir(cwd);
    await writeReviewDependency(cwd, kind);
    // Force the fallback even on hosts with Landlock or bubblewrap.
    for (const tool of ['setpriv', 'bwrap']) {
      await writeFile(join(h.paths.home, tool), '#!/bin/sh\nexit 1\n', {
        mode: 0o700,
      });
    }
    const { arch } = process;
    t.after(() => {
      Object.defineProperty(process, 'arch', { value: arch });
    });
    Object.defineProperty(process, 'arch', { value: 'ia32' });
    const { command, args, env } = await reviewInvocation(
      cwd,
      h.paths.home,
      `${h.paths.home}:${process.env.PATH}`
    );
    const result = await runCommand(command, args, { cwd, env });
    if (kind === 'directory') {
      assert.notEqual(result.code, 0);
      assert.match(result.stderr, /ERR_ACCESS_DENIED/);
      assert.match(result.stderr, /symlink/i);
    } else {
      assert.equal(result.code, 0, result.stderr);
      const installed = await pathExists(
        join(cwd, 'node_modules/tiny/package.json')
      );
      assert.ok(installed);
    }
  });
}

it('confines a parent review and npm ci to a private commit export', async t => {
  const works = await reviewSandbox(t);
  if (!works) {
    return;
  }
  const h = await createExecutorHarness();
  const executor = h.executor();
  cleanupExecutors(t, h, executor);
  const source = await createSourceRepo();
  h.track(source);
  await writeReviewDependency(source);
  git(source, ['add', '.']);
  git(source, ['commit', '-m', 'tiny']);
  const commit = git(source, ['rev-parse', 'HEAD']);
  git(source, ['checkout', '-q', '-b', 'later']);
  await writeFile(join(source, 'README.md'), 'newer');
  git(source, ['commit', '-am', 'later']);
  git(source, ['checkout', '-q', '-']);
  await h.services.projects.create({
    name: 'local',
    sourceKind: 'path',
    reviewInstall: true,
    source,
  });
  const input = {
    project: 'local',
    title: 'work',
    prompt: 'verify',
    provider: /** @type {const} */ ('claude'),
  };
  const actor = { by: 'test' };
  const parent = await h.services.queue.enqueue(
    { ...input, metadata: { commit } },
    actor
  );
  await h.services.queue.cancel(parent.id, actor);
  const review = await h.services.queue.enqueue(
    { ...input, kind: 'review', mode: 'ro', parentId: parent.id },
    actor
  );
  const tree = h.paths.worktree('local', review.id);
  const other = h.paths.job(parent.id).dir;
  await mkdir(other, { recursive: true });
  const command = join(h.paths.home, 'reviewer');
  await writeFile(
    command,
    `#!/bin/sh
set -eu
case "$1" in
  --version) echo '9.9.9' ; exit 0 ;;
  auth) echo '{"loggedIn":true}' ; exit 0 ;;
esac
test "$PWD" = "$TMPDIR/export"
test "$(dirname "$HOME")" = "$TMPDIR"
test "$npm_config_cache" = "$HOME/.npm"
test "$(stat -c %a "$TMPDIR")" = 700
test "$(cat README.md)" = '# demo'
touch "$TMPDIR/probe"
test "$(git rev-parse HEAD)" = "${commit}"
test "$(git rev-parse HEAD^)" = "$(git -C "${tree}" rev-parse HEAD^)"
test "$VESPIARY_GATE_REPO" = "${tree}"
if touch "$(git rev-parse --absolute-git-dir)/probe"; then exit 4; fi
test -f node_modules/tiny/package.json
npm ci --offline --ignore-scripts --no-fund --no-audit
test -f node_modules/tiny/package.json
for file in "${tree}/README.md" "${tree}/.git" "${source}/.git/probe" "${other}/probe"; do
  if echo bad > "$file"; then exit 2; fi
done
ln -s "${tree}/README.md" link
if chmod 600 link || touch -t 200001010000 link || echo bad > link; then exit 3; fi
cat "$FAKE_AGENT_LINES_FILE"
`,
    { mode: 0o700 }
  );
  await h.services.settings.update('providers', { claude: { command } });
  const files = h.paths.job(review.id);
  const marker = join(files.dir, SETUP_MARKER);
  const ended = ['succeeded', 'failed', 'parked'];
  await executor.start();
  // Setup and the reviewer each run npm ci. Wait for the wrapper's atomic
  // setup marker before timing the reviewer, and surface early failures.
  await waitUntil(
    async () => {
      const installed = await pathExists(marker);
      if (installed) {
        return true;
      }
      const job = await h.services.jobs.get(review.id);
      return ended.includes(job.state);
    },
    { what: 'npm ci in the private review export' }
  );
  const done = await waitForState(h.services, review.id, ended);
  const stderr = await readFile(files.stderr, 'utf8');
  assert.equal(done.state, 'succeeded', `${done.error} ${stderr}`);
  const setup = await readFile(marker, 'utf8');
  assert.match(setup, /^npm ci .*--ignore-scripts\b/);
  const prompt = await readFile(files.prompt, 'utf8');
  const dir = prompt.match(/TMPDIR \((.*)\),/)?.[1];
  assert.ok(
    dir?.startsWith(`${files.scratch}-`) && prompt.includes(join(dir, 'export'))
  );
  const scratch = await pathExists(dir ?? '');
  assert.equal(scratch, false);
  const installed = await pathExists(join(tree, 'node_modules'));
  assert.equal(installed, false);
  assert.equal(git(tree, ['status', '--porcelain']), '');
  assert.equal(done.metadata.commit, undefined);
});

it('fails closed without bubblewrap before Git runs', async t => {
  const h = await createExecutorHarness();
  t.after(() => h.cleanup());
  await assert.rejects(
    materialize(h.paths.home, 'a'.repeat(40), h.paths.home, h.paths.home),
    /requires working bubblewrap/
  );
});

it('checks out raw blobs despite export-ignore and export-subst', async t => {
  const h = await createExecutorHarness();
  t.after(() => h.cleanup());
  const source = await createSourceRepo();
  h.track(source);
  await writeFile(
    join(source, '.gitattributes'),
    'README.md export-ignore\nversion export-subst\n'
  );
  await writeFile(join(source, 'version'), '$Format:%H$');
  git(source, ['add', '.']);
  git(source, ['commit', '-m', 'attributes']);
  const scratch = h.paths.home;
  const root = join(scratch, 'export');
  await mkdir(root);
  const path = await fakeReviewPath(scratch);
  await materialize(source, git(source, ['rev-parse', 'HEAD']), scratch, path);
  const version = await readFile(join(root, 'version'), 'utf8');
  assert.equal(version, '$Format:%H$');
  const readme = await readFile(join(root, 'README.md'), 'utf8');
  assert.equal(readme.trim(), '# demo');
});

it('gives checks the reviewed history and index after discarding setup Git settings', async t => {
  const source = await createSourceRepo();
  t.after(() => rm(source, { recursive: true, force: true }));
  const base = git(source, ['rev-parse', 'HEAD']);
  git(source, ['tag', 'v1']);
  await writeFile(join(source, '.git', 'shallow'), `${base}\n`);
  await mkdir(join(source, 'pkg'));
  await writeFile(join(source, 'pkg', 'file'), 'reviewed');
  git(source, ['add', '.']);
  git(source, ['commit', '-qm', 'reviewed']);
  const commit = git(source, ['rev-parse', 'HEAD']);
  git(source, ['commit', '--allow-empty', '-qm', 'later']);
  const remoteHead = 'refs/remotes/origin/HEAD';
  const alias = 'refs/remotes/origin/default';
  const branch = 'refs/remotes/origin/main';
  git(source, ['update-ref', branch, base]);
  git(source, ['symbolic-ref', alias, branch]);
  git(source, ['symbolic-ref', remoteHead, alias]);
  await using temp = await mkdtempDisposable(join(tmpdir(), 'export-'));
  const scratch = temp.path;
  const root = join(scratch, 'export');
  const cwd = join(root, 'pkg');
  await mkdir(root);
  const path = await fakeReviewPath(scratch);
  await materialize(source, commit, scratch, path);
  await mkdir(join(cwd, '.git'));
  await writeFile(join(cwd, '.git', 'config'), 'invalid settings');
  await settleExport(
    /** @type {WrapperRun} */ (
      /** @type {unknown} */ ({
        files: { scratch },
        env: { PATH: path },
        spec: {
          cwd,
          setup: {},
          review: { root: source, commit, instructions: [] },
        },
      })
    )
  );
  assert.equal(git(cwd, ['rev-parse', 'HEAD']), commit);
  assert.equal(git(cwd, ['rev-parse', 'HEAD^']), base);
  assert.equal(git(cwd, ['describe', '--tags', '--abbrev=0']), 'v1');
  assert.equal(git(cwd, ['rev-parse', '--is-shallow-repository']), 'true');
  assert.equal(git(cwd, ['ls-files']), 'file');
  assert.equal(git(cwd, ['remote']), '');
  assert.equal(git(cwd, ['symbolic-ref', '--no-recurse', remoteHead]), alias);
  assert.equal(git(cwd, ['symbolic-ref', alias]), branch);
  assert.equal(git(cwd, ['rev-parse', remoteHead]), base);
  assert.equal(
    git(cwd, ['rev-parse', '--absolute-git-dir']),
    join(scratch, 'index', '.git')
  );
});

/** @param {string} root - Repository
 * @param {number} byte - Raw tag suffix
 * @returns {Buffer} Loose tag path */
const tagPath = (root, byte) =>
  Buffer.concat([
    Buffer.from(join(root, '.git', 'refs', 'tags', 'ver-')),
    Buffer.from([byte]),
  ]);

for (const missing of [false, true]) {
  it(
    missing
      ? 'reports a Git transfer error for a ref with no object'
      : 'preserves distinct non-UTF-8 tags in review history',
    async t => {
      const source = await createSourceRepo();
      t.after(() => rm(source, { recursive: true, force: true }));
      const commit = git(source, ['rev-parse', 'HEAD']);
      const tags = [0xfe, 0xff];
      for (const byte of tags) {
        const path = tagPath(source, byte);
        await writeFile(path, `${missing ? 'a'.repeat(40) : commit}\n`);
      }
      await using temp = await mkdtempDisposable(join(tmpdir(), 'export-'));
      const scratch = temp.path;
      const cwd = join(scratch, 'export');
      await mkdir(cwd);
      const path = await fakeReviewPath(scratch);
      await materialize(source, commit, scratch, path);
      const transfer = settleExport(
        /** @type {WrapperRun} */ (
          /** @type {unknown} */ ({
            files: { scratch },
            env: { PATH: path },
            spec: { cwd, review: { root: source, commit, instructions: [] } },
          })
        )
      );
      if (missing) {
        await assert.rejects(transfer, /review export Git command failed/);
        return;
      }
      await transfer;
      for (const byte of tags) {
        const ref = tagPath(join(scratch, 'index'), byte);
        const value = await readFile(ref, 'utf8');
        assert.equal(value.trim(), commit);
      }
    }
  );
}

it('exports refs whose listing exceeds the command output limit', async t => {
  const source = await createSourceRepo();
  t.after(() => rm(source, { recursive: true, force: true }));
  const commit = git(source, ['rev-parse', 'HEAD']);
  const prefix = `refs/tags/${'x'.repeat(200)}/${'y'.repeat(200)}`;
  const count = Math.ceil(MAX_COMMAND_OUTPUT_BYTES / (prefix.length + 47));
  const names = Array.from(
    { length: count },
    (_, i) => `${prefix}/${String(i).padStart(6, '0')}`
  );
  const packed = names.map(name => `${commit} ${name}\n`).join('');
  assert.ok(Buffer.byteLength(packed) > MAX_COMMAND_OUTPUT_BYTES);
  await writeFile(join(source, '.git', 'packed-refs'), packed);
  await using temp = await mkdtempDisposable(join(tmpdir(), 'export-'));
  const scratch = temp.path;
  const cwd = join(scratch, 'export');
  await mkdir(cwd);
  const path = await fakeReviewPath(scratch);
  await settleExport(
    /** @type {WrapperRun} */ (
      /** @type {unknown} */ ({
        files: { scratch },
        env: { PATH: path },
        spec: { cwd, review: { root: source, commit, instructions: [] } },
      })
    )
  );
  const listed = git(cwd, ['for-each-ref', '--format=x', 'refs/tags']);
  assert.equal(listed.split('\n').length, count);
  assert.equal(git(cwd, ['rev-parse', '--verify', names[count - 1]]), commit);
});

for (const [command, lockfile, directory] of [
  ['npm ci', 'package-lock.json', '.'],
  ['npm --prefix app ci', 'package-lock.json', 'app'],
  ['npm --prefix=app ci', 'package-lock.json', 'app'],
  ['npm --prefix . --prefix=app ci', 'package-lock.json', 'app'],
  ['npm --prefix="./my app/" ci', 'package-lock.json', 'my app'],
  ['npm --prefix=my\\ app ci', 'package-lock.json', 'my app'],
  ['npm --prefix my\\ app ci', 'package-lock.json', 'my app'],
  ['npm --prefix \\\n  app ci', 'package-lock.json', 'app'],
  ['npm --prefix="team\'s app" ci', 'package-lock.json', "team's app"],
  ['pnpm --dir app install --frozen-lockfile', 'pnpm-lock.yaml', 'app'],
  ['pnpm --dir=app install --frozen-lockfile', 'pnpm-lock.yaml', 'app'],
  ['pnpm -C app install --frozen-lockfile', 'pnpm-lock.yaml', 'app'],
  ['pnpm -C=app install --frozen-lockfile', 'pnpm-lock.yaml', 'app'],
  ['yarn --cwd app install --immutable', 'yarn.lock', 'app'],
  ['yarn --cwd=app install --immutable', 'yarn.lock', 'app'],
  ['bun --cwd app install --frozen-lockfile', 'bun.lock', 'app'],
  ['bun --cwd=app install --frozen-lockfile', 'bun.lock', 'app'],
]) {
  it(`selects ${directory}/${lockfile} for ${command.replaceAll('\n', '\\n')}`, async t => {
    const h = await createExecutorHarness();
    t.after(() => h.cleanup());
    const cwd = h.paths.worktree('local', 'j_lock');
    const subdir = directory === '.' ? 'app' : directory;
    const scopedPath = `${subdir}/${lockfile}`;
    await mkdir(join(cwd, subdir), { recursive: true });
    await writeFile(join(cwd, scopedPath), '');
    await writeFile(join(cwd, lockfile), '');
    const rootRule = { paths: [lockfile], command: ['echo', 'root'] };
    const scopedRule = { paths: [scopedPath], command: ['echo', subdir] };
    const rules =
      directory === '.' ? [scopedRule, rootRule] : [rootRule, scopedRule];
    const project = await h.services.projects.create({
      name: 'local',
      sourceKind: 'git',
      source: 'https://example.org/demo.git',
      setupCommand: command,
      providerOverrides: {
        mergeQueue: {
          enabled: true,
          regenerate: rules,
        },
      },
    });
    const runtime = /** @type {ExecutorRuntime} */ ({
      paths: h.paths,
      baseEnv: {},
      ctx: { services: h.services },
    });
    const workspace = /** @type {Workspace} */ ({
      cwd,
      root: cwd,
      isGit: true,
      created: true,
    });
    const job = await h.services.queue.enqueue(
      {
        project: project.id,
        title: 'Fix dependencies',
        prompt: 'Update the lockfile',
        metadata: { repairLockfile: true },
      },
      { by: 'review-autopilot' }
    );
    const fix = await setupSpec(runtime, { job, project, workspace });
    const expected = `${shellJoin(rules.at(-1)?.command ?? [])} || exit; ${command}`;
    assert.equal(fix?.command, expected);
    const copy = await setupSpec(runtime, {
      job: {
        ...job,
        createdBy: 'operator',
        metadata: { ...job.metadata, recoveryCopy: job.id },
      },
      project,
      workspace,
    });
    assert.equal(copy?.command, expected);
    const retry = await setupSpec(runtime, {
      job: {
        ...job,
        createdBy: 'operator',
        metadata: {},
        error: 'setup command failed (1): No entry for pkg@1 in the lockfile',
      },
      project,
      workspace,
    });
    assert.equal(retry?.command, expected);
    const review = await setupSpec(runtime, {
      job: { ...job, kind: 'review', mode: 'ro' },
      project,
      workspace,
    });
    assert.equal(review?.command, project.setupCommand);
    if (lockfile === 'package-lock.json') {
      const integration = await setupSpec(runtime, {
        job: {
          ...job,
          createdBy: 'merge-queue',
          metadata: {
            generateFrom: 'a'.repeat(40),
            regenerate: rules,
            prior: { files: [lockfile, scopedPath] },
          },
        },
        project,
        workspace,
      });
      assert.equal(integration?.command, expected);
    }
  });
}
