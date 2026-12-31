import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { isProtectedPath, scriptsOf } from '../protected-path.mjs';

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
    assert.equal(manifest(base, { ...base, packageManager: 'npm@1' }), true);
  });

  it('protects a package.json it cannot compare', () => {
    assert.equal(manifest({}, '{'), true);
    assert.equal(isProtectedPath('package.json'), true);
  });
});
