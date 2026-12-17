import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createPaths } from '#core/paths.mjs';

import { promptText } from '../prompt.mjs';

/** @import { LeasedJob, Project } from '#services/types.d.ts' */
/** @import { Workspace } from '../types.d.ts' */

const paths = createPaths('/srv/vespiary');
const project = /** @type {Project} */ ({ name: 'demo' });

/**
 * @param {Partial<LeasedJob>} overrides
 * @returns {LeasedJob}
 */
const job = overrides =>
  /** @type {LeasedJob} */ ({
    id: 'job-1',
    title: 'Fix it',
    mode: 'rw',
    prompt: 'Fix the bug.',
    ...overrides,
  });

/**
 * @param {Partial<Workspace>} overrides
 * @returns {Workspace}
 */
const workspace = overrides => ({
  cwd: '/work/demo',
  root: '/work/demo',
  isGit: true,
  remote: true,
  repoDir: '/repos/demo',
  commonDir: '/repos/demo/.git',
  gitDir: null,
  branch: 'vespiary/job-1',
  baseCommit: null,
  created: true,
  ...overrides,
});

describe('promptText', () => {
  it("states the job's rules before its own prompt", () => {
    const text = promptText(paths, {
      job: job({}),
      project,
      workspace: workspace({}),
      push: true,
    });
    const lines = text.split('\n');
    assert.equal(
      lines[0],
      'You are running Vespiary job job-1 ("Fix it") in project demo.'
    );
    assert.equal(lines[1], '- Work only inside /work/demo.');
    assert.match(text, /against the shared repository \/repos\/demo\/\.git:/);
    assert.match(
      text,
      /on branch vespiary\/job-1\..*when you finish and pushes the branch\. Do not push yourself\./
    );
    assert.ok(text.endsWith('---\n\nFix the bug.\n'));
  });

  it('tells a read-only job not to modify files, and leaves out git rules without a repository', () => {
    const text = promptText(paths, {
      job: job({ mode: 'ro' }),
      project,
      workspace: workspace({ commonDir: null, branch: null }),
      push: false,
    });
    assert.match(text, /This is a read-only job: do not modify files\./);
    assert.doesNotMatch(text, /GIT_DIR|branch/);
  });

  it('tells a GPU job how its containers get the GPU, or that there is none', () => {
    const base = {
      job: job({}),
      project,
      workspace: workspace({}),
      push: false,
    };
    assert.doesNotMatch(promptText(paths, base), /GPU/);
    const nvidia = promptText(paths, {
      ...base,
      gpu: { vendor: 'nvidia', dockerArgs: ['--gpus', 'all'] },
    });
    assert.match(
      nvidia,
      /NVIDIA GPU\. Give a container it with docker run \$VESPIARY_DOCKER_GPU_ARGS \(--gpus all\)/
    );
    const none = promptText(paths, { ...base, gpu: null });
    assert.match(none, /asked for a GPU, but this node shows none/);
  });

  it('does not promise a push it will not make', () => {
    const text = promptText(paths, {
      job: job({}),
      project,
      workspace: workspace({}),
      push: false,
    });
    assert.match(text, /commits whatever is left when you finish\. Do not/);
  });

  it('tells an agent that cannot commit to leave its changes uncommitted', () => {
    const text = promptText(paths, {
      job: job({}),
      project,
      workspace: workspace({}),
      push: true,
      commits: false,
    });
    assert.match(
      text,
      /on branch vespiary\/job-1\. Leave your changes uncommitted: .*commits them when you finish and pushes the branch\. Do not push yourself\./
    );
    assert.doesNotMatch(text, /Commit there/);
  });
});
