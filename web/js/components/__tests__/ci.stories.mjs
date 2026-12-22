import { expect, fn, within } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { CiChip, ProjectCi, CiSettings, CiActions, RefreshCi } from '../ci.mjs';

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
  subcomponents: { ProjectCi, CiSettings, CiActions, RefreshCi },
};
export const States = {
  render: () =>
    html`<div class="row">
      ${['queued', 'running', 'passing', 'failing', 'cancelled', 'none'].map(state => html`<${CiChip} ci=${{ state, url: state === 'none' ? undefined : current.url, failures: state === 'failing' ? current.failures : [] }} />`)}
    </div>`,
};
/** @type {import('@storybook/preact-vite').StoryObj} */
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
export const Settings = {
  render: () => html`<${CiSettings} value=${settings} onChange=${fn()} />`,
};

/** @type {import('@storybook/preact-vite').StoryObj} */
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
