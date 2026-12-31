import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { wordsOf } from '../named-files.mjs';
import {
  codeNamedIn,
  isProtectedPath,
  namesCode,
  scriptsOf,
  toolWordsOf,
} from '../protected-path.mjs';

const groups = {
  'instructions and settings of agents': [
    'AGENTS.md',
    'web/CLAUDE.md',
    'GEMINI.md',
    '.claude/settings.json',
    '.codex/config.toml',
    '.mcp.json',
    '.github/instructions/style.md',
    '.github/copilot-instructions.md',
    '.gemini/settings.json',
    '.windsurfrules',
    'docs/.clinerules',
  ],
  pipelines: [
    '.github/workflows/ci.yml',
    '.GitHub/Workflows/ci.yml',
    '.github/workflows',
    '.github',
    '.github/actions/setup/index.js',
    '.github/scripts/release.sh',
    'action.yml',
    '.gitlab-ci.yml',
    '.gitlab/ci/test.yml',
    '.circleci/config.yml',
    'Jenkinsfile',
    'azure-pipelines.yml',
    '.forgejo/workflows/ci.yml',
    '.buildkite/pipeline.yml',
  ],
  hooks: [
    '.husky/pre-commit',
    '.husky',
    'web/.husky/pre-push',
    '.githooks/pre-commit',
    'lefthook.yml',
    '.lefthook-local.yaml',
    '.pre-commit-config.yaml',
    '.lintstagedrc.json',
    'lint-staged.config.mjs',
  ],
  ownership: ['CODEOWNERS', '.github/CODEOWNERS', '.github/settings.yml'],
  'what the checks run': [
    'Makefile',
    'web/makefile',
    'build/rules.mk',
    'justfile',
    '.justfile',
    'Taskfile.yml',
    'tox.ini',
    '.npmrc',
    '.pnpmfile.cjs',
    '.yarnrc.yml',
    'tests/conftest.py',
    'pyproject.toml',
    'deno.json',
    'deno.jsonc',
    'composer.json',
    'mise.toml',
    '.mise.toml',
    '.vespiary/checks.yaml',
    'package-lock.json',
    'web/yarn.lock',
    'pnpm-lock.yaml',
    'Cargo.toml',
    'go.sum',
    'requirements-dev.txt',
    'pom.xml',
    '.gitmodules',
    '.gitattributes',
    '.cargo/config.toml',
    '.github/dependabot.yml',
    '.envrc',
    'gradlew',
  ],
  'settings of tests, lint and builds': [
    'vitest.config.mjs',
    'web/playwright.config.ts',
    'jest.config.json',
    'vitest.workspace.ts',
    '.oxlintrc.json',
    '.eslintrc.cjs',
    '.prettierrc',
    '.mocharc.yml',
    '.c8rc.json',
    'tsconfig.json',
    'web/tsconfig.build.json',
    'jsconfig.json',
    '.nvmrc',
    '.node-version',
    '.tool-versions',
    'Dockerfile',
    'docker/dev.Dockerfile',
    'compose.yaml',
    'docker-compose.ci.yml',
  ],
  'where checks and agents run': [
    '.devcontainer/devcontainer.json',
    '.devcontainer.json',
    '.vscode/tasks.json',
    '.storybook/main.mjs',
  ],
};

/** @param {object|string|undefined} value - Manifest, or its text
 * @returns {string|undefined} Its text */
const asText = value =>
  typeof value === 'object' ? JSON.stringify(value) : value;

/** @param {object|string} [before] - Manifest, or its text
 * @param {object|string} [after] - Manifest, or its text
 * @returns {boolean} Whether that change is protected */
const manifest = (before, after) => {
  return isProtectedPath('web/package.json', {
    manifest: { before: asText(before), after: asText(after) },
  });
};

describe('protected paths', () => {
  for (const [group, paths] of Object.entries(groups)) {
    it(`protects ${group}`, () => {
      for (const path of paths) {
        assert.equal(isProtectedPath(path), true, path);
      }
    });
  }

  it('leaves ordinary files', () => {
    for (const path of [
      'src/index.mjs',
      'docs/agents.md',
      'README.md',
      '.github/ISSUE_TEMPLATE/bug.yml',
      '.github/pull_request_template.md',
      'scripts/build.mjs',
      'src/husky.mjs',
      'test/workflows/a.test.mjs',
      'src/config.mjs',
      'src/config/load.mjs',
      '.vscode/settings.json',
      'docs/dockerfile.md',
    ]) {
      assert.equal(isProtectedPath(path), false, path);
    }
  });

  it('protects what a check or setup command names', () => {
    const commands = [
      'bash ./scripts/check.sh --config=lint.config.js && npm ci',
      'tools/verify',
    ];
    for (const path of [
      'scripts/check.sh',
      'web/scripts/check.sh',
      'lint.config.js',
      'tools/verify',
    ]) {
      assert.equal(isProtectedPath(path, { commands }), true, path);
    }
    const above = ['node ../../shared/run.mjs'];
    assert.equal(isProtectedPath('shared/run.mjs', { commands: above }), true);
    for (const path of ['scripts/other.sh', 'src/ci', 'sub/bash']) {
      assert.equal(isProtectedPath(path, { commands }), false, path);
    }
  });

  it('reads the files a workflow names, however it writes them', () => {
    const words = wordsOf(
      [
        'run: bash "${{ github.workspace }}/ops/ship.sh" $HOME/x.sh',
        'with: { script: tools/gate.mjs }',
        'body_path: CHANGELOG.md',
      ].join('\n')
    );
    for (const word of ['ops/ship.sh', 'x.sh', 'tools/gate.mjs']) {
      assert.ok(words.includes(word), word);
    }
    assert.ok(!words.includes('CHANGELOG.md'));
  });

  it('protects more settings and the failures a check lets pass', () => {
    for (const path of [
      '.taprc',
      'karma.conf.js',
      '.pylintrc',
      'phpstan.neon',
      '.eslintignore',
      '.prettierignore',
      'codecov.yml',
      'test/known-failures.json',
    ]) {
      assert.equal(isProtectedPath(path), true, path);
    }
    for (const key of ['nyc', 'tap', 'prettier']) {
      const before = JSON.stringify({ name: 'a' });
      const after = JSON.stringify({ name: 'a', [key]: {} });
      const change = { manifest: { before, after } };
      assert.equal(isProtectedPath('package.json', change), true, key);
    }
  });

  it('knows which files can name the code of a check', () => {
    for (const path of ['.oxlintrc.json', 'Makefile', 'a/justfile', 'x.mk']) {
      assert.equal(namesCode(path), true, path);
    }
    for (const path of ['yarn.lock', 'go.sum', 'src/a.mjs', 'package.json']) {
      assert.equal(namesCode(path), false, path);
    }
    const tools = { jest: { setupFiles: ['./a.js'] }, name: 'b/c' };
    assert.ok(toolWordsOf(JSON.stringify(tools)).includes('./a.js'));
    assert.ok(!toolWordsOf(JSON.stringify(tools)).includes('b/c'));
    assert.deepEqual(toolWordsOf('{'), []);
  });

  it('takes only code from settings, and every word from a recipe', () => {
    const settings = '{"ignore":["docs/api.json"],"load":["./a/plugin.mjs"]}';
    const named = codeNamedIn('.oxfmtrc.json', settings);
    assert.ok(named.includes('./a/plugin.mjs'), named.join(' '));
    assert.ok(!named.includes('docs/api.json'), named.join(' '));
    assert.ok(codeNamedIn('Makefile', '\ttools/check').includes('tools/check'));
  });

  it('follows ./ and the wildcards that pick shell scripts', () => {
    const commands = wordsOf(
      'working-directory: ci\nrun: ./run\npaths: [src/**/*.mjs]\nrun: for f in checks/*.sh'
    );
    for (const path of ['ci/run', 'checks/a.sh', 'sub/checks/a.sh']) {
      assert.equal(isProtectedPath(path, { commands }), true, path);
    }
    for (const path of ['src/a/b.mjs', 'checks/a.txt', 'ci/walk']) {
      assert.equal(isProtectedPath(path, { commands }), false, path);
    }
  });

  it('follows what a command runs without naming the whole file', () => {
    const commands = [
      ...wordsOf(
        'run: node scripts/check\nrun: python -m tools.verify\nrun: go run ./cmd/verify\nworking-directory: ci\nrun: bash gate\nuses: ./ci/my-action\nrun: npx tool src/__tests__/unit'
      ),
    ];
    for (const path of [
      'scripts/check.js',
      'scripts/check/index.js',
      'tools/verify.py',
      'cmd/verify/main.go',
      'ci/gate',
      'ci/my-action/index.js',
    ]) {
      assert.equal(isProtectedPath(path, { commands }), true, path);
    }
    for (const path of [
      'scripts/other.js',
      'tools/verified.py',
      'src/a.mjs',
      // A folder of tests is changed by almost all work.
      'src/__tests__/unit/a.test.mjs',
    ]) {
      assert.equal(isProtectedPath(path, { commands }), false, path);
    }
  });

  it('protects programs that a build runs by itself', () => {
    for (const path of [
      'build.rs',
      'gradle/wrapper/gradle-wrapper.properties',
      '.mvn/wrapper/maven-wrapper.properties',
    ]) {
      assert.equal(isProtectedPath(path), true, path);
    }
  });

  it('reads the commands a package.json holds', () => {
    const scripts = { test: 'node a.mjs', odd: 1 };
    assert.deepEqual(scriptsOf(`\uFEFF${JSON.stringify({ scripts })}`), [
      'node a.mjs',
    ]);
    for (const text of ['{', 'null', '{}']) {
      assert.deepEqual(scriptsOf(text), [], text);
    }
  });

  it('compares what a package.json runs', () => {
    const base = { version: '1.0.0', scripts: { test: 'node --test' } };
    assert.equal(manifest(base, { ...base, version: '2.0.0' }), false);
    assert.equal(manifest(undefined, { name: 'new' }), false);
    assert.equal(manifest({ name: 'gone' }, undefined), false);
    assert.equal(manifest(base, { ...base, scripts: { test: 'true' } }), true);
    assert.equal(manifest(base, undefined), true);
    assert.equal(manifest(undefined, base), true);
    for (const key of ['lint-staged', 'husky', 'simple-git-hooks']) {
      assert.equal(manifest(base, { ...base, [key]: { a: 'b' } }), true, key);
    }
    for (const key of ['jest', 'mocha', 'c8', 'ava', 'eslintConfig']) {
      assert.equal(manifest(base, { ...base, [key]: { a: 'b' } }), true, key);
    }
    assert.equal(manifest(base, { ...base, packageManager: 'npm@1' }), true);
  });

  it('protects a package.json it cannot compare', () => {
    assert.equal(manifest({}, '{'), true);
    assert.equal(isProtectedPath('package.json'), true);
  });
});
