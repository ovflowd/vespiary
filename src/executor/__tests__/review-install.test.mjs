import assert from 'node:assert/strict';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';

import { pathExists } from '#core/fs.mjs';
import {
  createExecutorHarness,
  createSourceRepo,
  git,
  waitForState,
} from '#test/executor.mjs';

import { setupSpec } from '../launch-files.mjs';
import { materialize } from '../review-export.mjs';
import { probeSandbox } from '../sandbox-probe.mjs';

/** @import { ExecutorRuntime, Workspace } from '../types.d.ts' */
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

it('confines a parent review and npm ci to a private commit export', async t => {
  const probe = await probeSandbox(process.env);
  if (probe.code !== 0) {
    assert.notEqual(
      process.env.VESPIARY_REQUIRE_REVIEW_SANDBOX,
      '1',
      probe.stderr
    );
    t.skip(probe.stderr);
    return;
  }
  const h = await createExecutorHarness();
  const executor = h.executor();
  t.after(async () => {
    await executor.stop();
    await h.cleanup();
  });
  const source = await createSourceRepo();
  h.track(source);
  await writeFile(
    join(source, 'package.json'),
    JSON.stringify({ devDependencies: { tiny: 'file:tiny' } })
  );
  await writeFile(
    join(source, 'package-lock.json'),
    JSON.stringify({
      lockfileVersion: 3,
      packages: {
        '': { devDependencies: { tiny: 'file:tiny' } },
        tiny: { version: '1.0.0', dev: true },
        'node_modules/tiny': { resolved: 'tiny', link: true },
      },
    })
  );
  await mkdir(join(source, 'tiny'));
  await writeFile(
    join(source, 'tiny/package.json'),
    '{"name":"tiny","version":"1.0.0"}'
  );
  git(source, ['add', '.']);
  git(source, ['commit', '-m', 'tiny']);
  const commit = git(source, ['rev-parse', 'HEAD']);
  await writeFile(join(source, 'README.md'), 'newer');
  git(source, ['commit', '-am', 'later']);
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
test "$HOME" = "${h.paths.home}"
test "$npm_config_cache" = "$TMPDIR/.npm"
test "$(stat -c %a "$TMPDIR")" = 700
test "$(cat README.md)" = '# demo'
touch "$TMPDIR/probe"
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
  await executor.start();
  const done = await waitForState(h.services, review.id, [
    'succeeded',
    'failed',
    'parked',
  ]);
  const files = h.paths.job(review.id);
  const stderr = await readFile(files.stderr, 'utf8');
  assert.equal(done.state, 'succeeded', `${done.error} ${stderr}`);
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
  // Exercise real Git even on hosts that cannot mount a namespace.
  await writeFile(
    join(scratch, 'bwrap'),
    `#!/bin/sh
while [ "$1" != -- ]; do shift; done
shift
test "$1" = git || exit 1
exec "$@"
`,
    { mode: 0o700 }
  );
  await materialize(
    source,
    git(source, ['rev-parse', 'HEAD']),
    scratch,
    `${scratch}:${process.env.PATH}`
  );
  const version = await readFile(join(root, 'version'), 'utf8');
  assert.equal(version, '$Format:%H$');
  const readme = await readFile(join(root, 'README.md'), 'utf8');
  assert.equal(readme.trim(), '# demo');
});
