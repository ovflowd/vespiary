import assert from 'node:assert/strict';
import { it } from 'node:test';

import { z } from 'zod';

import {
  projectPolicy,
  gitPolicySchema,
} from '#config/sections/git-policy.mjs';
import { mergeQueueSchema } from '#config/sections/merge-queue.mjs';

import {
  changeSetting,
  commandArgs,
  commandText,
  missingInstall,
  policyIssues,
} from '../policy-draft.mjs';

const git = z.toJSONSchema(gitPolicySchema, { io: 'input' });
const queue = z.toJSONSchema(mergeQueueSchema, { io: 'input' });

it('distinguishes explicit false, zero and empty lists from a reset', () => {
  const initial = {
    pullRequest: { labels: ['bug'], draft: true },
    retentionDays: 0,
  };
  const updated = changeSetting(initial, 'pullRequest.draft', false);
  assert.deepEqual(updated.pullRequest, { labels: ['bug'], draft: false });
  assert.equal(initial.pullRequest.draft, true);
  const sparse = changeSetting(updated, 'pullRequest.labels', undefined);
  assert.deepEqual(sparse, {
    pullRequest: { draft: false },
    retentionDays: 0,
  });
  assert.deepEqual(changeSetting(sparse, 'pullRequest.draft', undefined), {
    retentionDays: 0,
  });
  assert.deepEqual(changeSetting({}, 'landing.checks', []), {
    landing: { checks: [] },
  });
});

it('round trips literal argv without shell interpretation', () => {
  const args = [
    'node',
    'two words',
    'say "hello"',
    "don't",
    'C:\\tools',
    'a\nb',
    '$(date)',
    '|',
  ];
  assert.deepEqual(commandArgs(commandText(args)), args);
  assert.deepEqual(commandArgs("npm test -- --label='two words'"), [
    'npm',
    'test',
    '--',
    '--label=two words',
  ]);
  assert.deepEqual(commandArgs('npm "unfinished'), []);
  assert.deepEqual(commandArgs('npm "\\q"'), []);
});

it('lists nested schema failures in one pass', () => {
  const issues = policyIssues(git, {
    rules: [{ minFiles: -1 }],
    prePush: [{ command: [''], cwd: '../bad' }],
    pullRequest: { labels: ['bad!'], unknown: true },
    landing: { mergeMethod: 'merge', checks: [[]] },
  });
  assert.deepEqual(
    issues.map(issue => issue.path),
    [
      'rules[0].minFiles',
      'rules[0].action',
      'prePush[0].command[0]',
      'prePush[0].cwd',
      'pullRequest.labels[0]',
      'pullRequest.unknown',
      'landing.checks[0]',
    ]
  );
});

it('accepts sparse defaults and enforces the same bounds as project policies', () => {
  for (const draft of [
    {},
    null,
    [],
    { retentionDays: 0 },
    { retentionDays: 0.1 },
    { deleteMerged: 1 },
    { constructor: 'bad' },
    { delivery: 'rules', rules: [{ approved: false, action: 'branch' }] },
    { landing: { mergeMethod: 'ff-only' } },
    { pullRequest: { base: 'feature/x' } },
    { pullRequest: { requiredReviewers: [{ path: '/absolute' }] } },
    { postMerge: [{ command: ['node', 'run'], timeoutSeconds: 3601 }] },
    { preMerge: [{ command: ['a'.repeat(2049)] }] },
    { prePush: Array.from({ length: 33 }, () => ({ command: ['test'] })) },
  ]) {
    assert.equal(
      policyIssues(git, draft).length === 0,
      projectPolicy.safeParse(draft).success
    );
  }
  for (const draft of [
    { enabled: false },
    { approvalHours: 168 },
    { approvalHours: 169 },
    { speculativeGroupSize: 2 },
    { baseBranches: ['bad..branch'] },
    { checks: [['npm', 'test']] },
    { checks: [['bad\0arg']] },
    { checks: 'npm test' },
  ]) {
    assert.equal(
      policyIssues(queue, draft).length === 0,
      mergeQueueSchema.safeParse(draft).success
    );
  }
});

it('offers an install step only if nothing else installs the packages', () => {
  const project = { installCommand: ['npm', 'ci'], setupCommand: null };
  const lint = [['npm', 'run', 'lint']];
  assert.deepEqual(missingInstall(project, lint), ['npm', 'ci']);
  assert.deepEqual(missingInstall(project, [['yarn', 'lint']]), ['npm', 'ci']);
  for (const install of [
    ['npm', 'ci'],
    ['npm', 'install', '--ignore-scripts'],
    ['pnpm', 'i'],
    ['yarn'],
    ['sh', '-c', 'npm ci && npm run build'],
  ]) {
    assert.equal(missingInstall(project, [install, ...lint]), undefined);
  }
  const setup = { ...project, setupCommand: 'make deps' };
  assert.equal(missingInstall(setup, lint), undefined);
  assert.equal(missingInstall(project, []), undefined);
  assert.equal(missingInstall({ installCommand: null }, lint), undefined);
  assert.equal(missingInstall(undefined, lint), undefined);
});
