import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';
import { it } from 'node:test';

import { affected, command, selection } from '../affected.mjs';

const affectedTests = globSync(
  '{src,web,deploy,docs,scripts,.github}/**/*.test.mjs'
).length;

it('selects only the edited story in both light projects', () => {
  const story = 'web/js/components/__tests__/disclosure.stories.mjs';
  const selected = affected([story]);
  assert.deepEqual(command('test', { test: [], 'test:storybook': [] }), []);
  assert.deepEqual(command('test:storybook', selected), [
    '--run',
    'test:storybook',
    '--',
    '--project=storybook-light-small',
    '--project=storybook-light-large',
    story,
  ]);
});

it('follows imports to Node tests and transitive story consumers', () => {
  const selected = affected([
    'src/executor/prompt.mjs',
    'web/js/components/disclosure.mjs',
  ]);
  assert.ok(selected);
  assert.ok(selected.test.includes('src/executor/__tests__/prompt.test.mjs'));
  assert.ok(
    selected['test:storybook'].includes(
      'web/js/components/__tests__/disclosure.stories.mjs'
    )
  );
  assert.ok(selected['test:storybook'].length > 2);
});

for (const [path, reader] of [
  ['src/cli/index.mjs', 'src/__tests__/daemon.test.mjs'],
  ['src/git/queue/control.mjs', 'web/js/lib/__tests__/queue-titles.test.mjs'],
  ['src/api/routes/approvals.mjs', 'src/access/__tests__/access.test.mjs'],
  ['src/cli/sign-in-qr.mjs', 'src/__tests__/own-programs.test.mjs'],
  ['src/cli/commands/init.mjs', 'deploy/__tests__/coder.test.mjs'],
  ['web/js/pages/usage.mjs', 'web/js/__tests__/static.test.mjs'],
  ['src/messaging/voice.mjs', 'src/executor/git-jail/__tests__/life.test.mjs'],
  ['src/messaging/voice.mjs', 'deploy/__tests__/cloud-metadata.test.mjs'],
  ['src/config/bootstrap.mjs', 'docs/__tests__/docs.test.mjs'],
  ['src/daemon.mjs', 'src/__tests__/activation.test.mjs'],
  [
    'src/services/notification-sources.mjs',
    'src/core/__tests__/cut-text.test.mjs',
  ],
  ['src/core/proc.mjs', 'src/executor/__tests__/command-advice.test.mjs'],
  [
    'src/messaging/voice.mjs',
    'src/executor/__tests__/nested-repository-commands.test.mjs',
  ],
  ['src/core/time.mjs', 'src/git/__tests__/real-commits.test.mjs'],
  ['src/cli/index.mjs', 'src/security/__tests__/gate.test.mjs'],
  ['src/updates/container.mjs', 'src/updates/__tests__/container.test.mjs'],
  ['src/messaging/voice.mjs', 'web/js/lib/__tests__/audit-actions.test.mjs'],
  ['web/js/pages/usage.mjs', 'src/cli/__tests__/parity.test.mjs'],
  ['web/js/pages/usage.mjs', 'web/js/__tests__/routes.test.mjs'],
  [
    'web/js/pages/usage.mjs',
    'web/js/components/__tests__/markdown-field.test.mjs',
  ],
  [
    'web/js/components/navigation.mjs',
    'web/js/lib/__tests__/integration-kinds.test.mjs',
  ],
]) {
  it(`runs ${reader}, which reads or starts ${path}`, () => {
    const selected = affected([path]);
    assert.ok(selected);
    assert.ok(selected.test.includes(reader));
    assert.ok(selected.test.length < affectedTests);
  });
}

it('includes the tests that scan the changed tree', () => {
  const story = 'web/js/components/__tests__/disclosure.stories.mjs';
  assert.deepEqual(affected([story])?.test.toSorted(), [
    '.github/__tests__/workflows.test.mjs',
    'src/cli/__tests__/parity.test.mjs',
    'web/js/__tests__/model-select.test.mjs',
    'web/js/__tests__/native-title.test.mjs',
    'web/js/__tests__/routes.test.mjs',
    'web/js/__tests__/static.test.mjs',
    'web/js/components/__tests__/markdown-field.test.mjs',
    'web/js/components/__tests__/stories.test.mjs',
    'web/js/lib/__tests__/integration-kinds.test.mjs',
  ]);
  const daemon = affected(['src/executor/prompt.mjs'])?.test;
  assert.ok(daemon?.includes('src/core/__tests__/events.test.mjs'));
  assert.ok(daemon?.includes('web/js/pages/logs/__tests__/rows.test.mjs'));
});

it('runs full suites for shared, missing and unknown inputs', () => {
  for (const path of [
    'package-lock.json',
    'web/index.html',
    'web/css/missing.css',
    'docs/missing.md',
    'THIRD_PARTY_NOTICES',
    'Dockerfile',
    'deploy/compose/compose.yaml',
    '.github/CODEOWNERS',
    'src/orchestrator/prompt/10-loop.md',
    'src/__tests__/fixtures/machine.mjs',
    '.storybook/preview.mjs',
    'scripts/affected.mjs',
    'scripts/node-es-modules.mjs',
    'scripts/check-paths.mjs',
    'web/js/lib/session.mjs',
    'src/setup.mjs',
    'src/missing.mjs',
  ]) {
    assert.equal(affected([path]), null, path);
  }
  assert.deepEqual(command('test:storybook', affected([])), [
    '--run',
    'test:storybook',
  ]);
});

it('limits each test, as the CI does', () => {
  const args = command('test', { test: ['a.test.mjs'], 'test:storybook': [] });
  assert.ok(args.includes('--test-timeout=180000'));
});

it('runs test files side by side, also where Node sees only two CPUs', () => {
  const args = command('test', { test: ['a.test.mjs'], 'test:storybook': [] });
  const { scripts } = JSON.parse(
    readFileSync(new URL('../../package.json', import.meta.url), 'utf8')
  );
  for (const run of [args.join(' '), scripts.test]) {
    assert.match(run, /--test-concurrency=4/);
  }
});

const GUARD = '.github/__tests__/workflows.test.mjs';

for (const [path, readers] of Object.entries({
  'CHANGELOG.md': [
    // Served by the daemon.
    'web/js/__tests__/static.test.mjs',
  ],
  'docs/security.md': [
    'docs/__tests__/docs.test.mjs',
    'docs/__tests__/structure.test.mjs',
    'src/executor/__tests__/command-advice.test.mjs',
  ],
  'docs/review-prompt.md': ['src/services/__tests__/review-loop.test.mjs'],
  'docs/api/openapi.json': ['docs/__tests__/api.test.mjs'],
  'README.md': ['docs/__tests__/release.test.mjs'],
  'web/css/app.css': [
    'web/__tests__/css.test.mjs',
    'web/js/__tests__/static.test.mjs',
    'web/js/components/__tests__/status-typography.test.mjs',
  ],
  '.github/workflows/docker.yml': ['deploy/__tests__/container.test.mjs'],
  'src/types.d.ts': [],
})) {
  it(`runs what reads ${path}, not everything`, () => {
    const selected = affected([path]);
    assert.ok(selected);
    for (const test of [GUARD, ...readers]) {
      assert.ok(selected.test.includes(test), test);
    }
    assert.ok(selected.test.length < affectedTests, `${selected.test.length}`);
  });
}

it('selects changeset checks without running every story', () => {
  const selected = affected(['.changeset/README.md']);
  assert.ok(selected);
  assert.ok(selected.test.includes('scripts/__tests__/changesets.test.mjs'));
  assert.deepEqual(selected['test:storybook'], []);
});

it('runs every story for a style sheet and none for a type file', () => {
  const stories = globSync('web/js/components/__tests__/*.stories.mjs');
  const styled = affected(['web/css/app.css']);
  assert.equal(styled?.['test:storybook'].length, stories.length);
  assert.deepEqual(affected(['src/types.d.ts'])?.['test:storybook'], []);
});

it('runs everything when VESPIARY_TEST_FULL is set', () => {
  process.env.VESPIARY_TEST_FULL = '1';
  try {
    assert.equal(selection(), null);
  } finally {
    delete process.env.VESPIARY_TEST_FULL;
  }
});

it('maps type files of the dashboard to what names them', () => {
  const selected = affected(['web/js/types.d.ts']);
  assert.ok(selected);
  assert.ok(selected.test.length < affectedTests);
});

it('selects a subset for product folders named config and setup', () => {
  assert.ok(affected(['src/config/effort.mjs']));
  assert.ok(affected(['web/js/pages/setup/art.mjs']));
});
