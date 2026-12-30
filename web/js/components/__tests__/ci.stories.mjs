import { expect, fn, spyOn, userEvent, within } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import {
  BranchCi,
  CheckRuns,
  CiChip,
  ProjectCi,
  CiSettings,
  CiActions,
  LeaveSteps,
  RedBranchNotice,
  KnownChecks,
  KnownProblems as ProblemsBadge,
  RefreshCi,
  CommitHash,
} from '../ci.mjs';

/** @import { VNode } from 'preact' */
/** @import { StoryObj } from '@storybook/preact-vite' */

const settings = { observe: true, notify: true, workflows: ['Build', 'Tests'] };
const current = {
  sha: 'f'.repeat(40),
  state: 'failing',
  url: 'https://github.com/example/demo/actions/runs/3',
  failures: ['Linux / Node 24'],
};
const project = {
  id: 'demo',
  name: 'demo',
  ci: {
    settings,
    branch: 'main',
    current,
    history: [
      {
        ...current,
        name: 'Tests',
        failures: [{ name: 'Linux / Node 24' }],
        end: 1700000000000,
      },
    ],
  },
};
export default {
  title: 'Components/CI',
  component: CiChip,
  subcomponents: {
    ProjectCi,
    CiSettings,
    CiActions,
    LeaveSteps,
    RedBranchNotice,
    BranchCi,
    CheckRuns,
    KnownChecks,
    KnownProblems: ProblemsBadge,
    CommitHash,
    RefreshCi,
  },
};
export const States = {
  render: () =>
    html`<div class="row">
      ${['queued', 'running', 'passing', 'failing', 'cancelled', 'none'].map(state => html`<${CiChip} ci=${{ state, url: state === 'none' ? undefined : current.url, failures: state === 'failing' ? current.failures : [] }} />`)}
    </div>`,
};
/** @type {StoryObj} */
export const Project = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText('Last 10 runs')).toBeVisible();
    await expect(
      canvas.getByRole('link', { name: 'Open run' })
    ).toHaveAttribute('href', current.url);
    await expect(canvas.getByText(/Failed jobs/)).toHaveTextContent(
      'Linux / Node 24'
    );
  },
  render: () => html`<${ProjectCi} project=${project} />`,
};
/** @type {StoryObj} A bill or a lost runner is nothing a job can fix. */
export const NothingToFix = {
  render: () =>
    html`<${CiActions}
      target=${{ project: 'p_1', name: 'demo', url: current.url }}
    />`,
  play: async ({ canvas }) => {
    await expect(canvas.getByRole('link', { name: 'Open run' })).toBeVisible();
    await expect(canvas.queryByText('Create fix job')).toBeNull();
  },
};
/** @type {StoryObj} */
export const LeaveIt = {
  beforeEach: () => {
    const post = spyOn(api, 'post').mockResolvedValue({ left: true });
    return () => post.mockRestore();
  },
  render: () =>
    html`<${CiActions}
      target=${{ project: 'p_1', name: 'demo', url: current.url, steps: ['s_1'] }}
    />`,
  play: async ({ canvas }) => {
    await userEvent.click(canvas.getByRole('button', { name: 'Leave it' }));
    await expect(api.post).toHaveBeenCalledWith('/projects/p_1/ci/leave', {
      steps: ['s_1'],
    });
  },
};
export const Settings = {
  render: () => html`<${CiSettings} value=${settings} onChange=${fn()} />`,
};

/** @type {StoryObj} */
export const Unreadable = {
  render: () =>
    html`<${ProjectCi}
      project=${{ ...project, ci: { settings, branch: 'main', last: { ...current, at: Date.now() - 36000000 }, problem: 'Could not read CI from GitHub. Retrying automatically.' } }}
    />`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText('CI unknown')).toBeVisible();
    await expect(canvas.getByText(current.sha.slice(0, 12))).toBeVisible();
    await expect(canvas.getByRole('status')).toHaveTextContent('Retrying');
    await expect(canvas.queryByText('Create fix job')).toBeNull();
  },
};

/** @type {StoryObj} */
export const KnownProblems = {
  beforeEach: () => {
    const get = spyOn(api, 'get').mockResolvedValue({
      items: [
        ['src/services/__tests__/review-convergence.test.mjs', 'retries', 41],
        ['web/js/components/__tests__/logs.stories.mjs', 'Follow', 1],
      ].map(([file, symbol, reports]) => ({
        id: String(file),
        reports,
        createdAt: 1690000000000,
        seenAt: 1700000000000,
        finding: { location: { file, symbol, line: 1 } },
      })),
    });
    return () => get.mockRestore();
  },
  render: () => html`<${KnownChecks} project=${project} />`,
  play: async ({ canvas }) => {
    await canvas.findByText(/Reported 41 times/);
    await expect(canvas.getByText(/Reported once/)).toBeVisible();
  },
};

const opened = fn();
/**
 * @param {any} ci - Observation of the default branch
 * @returns {VNode} Markup for the branch ci.
 */
const badge = ci =>
  html`<${BranchCi}
    project=${{ ...project, ci: { settings, branch: 'main', ...ci } }}
    onOpen=${opened}
  />`;

/** The badges of the projects table say why and how old the state is.
 * @type {StoryObj} */
export const BranchBadges = {
  render: () =>
    html`<div class="row branch-state">
      ${badge({ current: { ...current, state: 'passing', failures: [] }, observedAt: 1700000000000 })}
      ${badge({ current: { ...current, state: 'unknown', failures: [], gap: { denied: false, text: 'Could not read all of CI from GitHub. Check runs: HTTP 503. Retrying automatically.' } } })}
      ${badge({ last: { ...current, at: 1700000000000 }, problem: 'Could not read CI from GitHub. Branch main: HTTP 502. Retrying automatically.' })}
      <${ProblemsBadge}
        project=${{ ...project, knownChecks: 6 }}
        onOpen=${opened}
      />
    </div>`,
  play: async ({ canvas }) => {
    opened.mockClear();
    const [part, none] = canvas.getAllByRole('button', { name: /CI unknown/ });
    await expect(part).toHaveAccessibleDescription(/Check runs: HTTP 503/);
    await expect(none).toHaveAccessibleDescription(
      /HTTP 502.*Last result: fffffff was failing on .*2023/
    );
    await expect(
      canvas.getByRole('button', { name: /CI passing/ })
    ).toHaveAccessibleDescription(/fffffff, read .*2023/);
    await userEvent.click(none);
    await userEvent.click(
      canvas.getByRole('button', { name: /^6 known problems/ })
    );
    await expect(opened).toHaveBeenCalledTimes(2);
  },
};

/** @type {StoryObj} */
export const Reviewed = {
  render: () =>
    html`<${CommitHash} sha=${current.sha} label="Copy reviewed SHA" />`,
  play: async ({ canvas }) => {
    await expect(canvas.getByText(current.sha.slice(0, 7))).toBeVisible();
    await expect(
      canvas.getByRole('button', { name: 'Copy reviewed SHA' })
    ).toBeVisible();
  },
};
