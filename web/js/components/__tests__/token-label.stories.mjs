import { expect, userEvent } from 'storybook/test';

import { TokenLabel } from '../token-label.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/** @type {Meta<typeof TokenLabel>} */
export default {
  title: 'Data/TokenLabel',
  component: TokenLabel,
};

const id = 'j_01ma4x61q2jcjn4jpkcny1';

/** @type {StoryObj<typeof TokenLabel>} */
export const Job = {
  args: {
    token: {
      label: `job ${id}`,
      scope: `job:${id}`,
      job: { id, title: 'Review release notes', state: 'running' },
    },
  },
  play: async ({ canvas, canvasElement }) => {
    const link = canvas.getByRole('link', { name: 'Review release notes' });
    await expect(link).toHaveAttribute('href', `#/jobs/${id}`);
    await expect(link).toHaveAttribute('aria-description', id);
    await expect(canvas.getByText('running')).toBeVisible();
    await expect(canvasElement.textContent).not.toContain(id);
    await userEvent.hover(link);
    await expect(canvas.getByRole('tooltip')).toHaveTextContent(id);
  },
};

/** @type {StoryObj<typeof TokenLabel>} */
export const Orchestrator = {
  args: { token: { label: 'orchestrator', scope: 'orchestrator' } },
  play: async ({ canvasElement }) => {
    await expect(canvasElement.textContent?.trim()).toBe('orchestrator');
  },
};

/** @type {StoryObj<typeof TokenLabel>} */
export const Manual = {
  args: { token: { label: 'Build monitor', scope: 'project:dashboard' } },
  play: async ({ canvas }) => {
    await expect(canvas.getByText('project:dashboard')).toBeVisible();
  },
};

/** @type {StoryObj<typeof TokenLabel>} */
export const McpClient = {
  args: {
    token: { label: 'oauth:Desktop (oc_01demo)', scope: 'oauth:oc_01demo' },
  },
  play: async ({ canvas, canvasElement }) => {
    await expect(canvas.getByText('Desktop')).toBeVisible();
    await expect(canvasElement.textContent).not.toContain('oc_01demo');
  },
};

/** @type {StoryObj<typeof TokenLabel>} */
export const Commit = {
  args: {
    token: {
      label: `job ${id} commit`,
      scope: `job:${id}`,
      job: { id, title: 'commit', state: 'running' },
    },
  },
  play: async ({ canvas }) => {
    await expect(canvas.getByRole('link', { name: 'commit' })).toBeVisible();
    await expect(canvas.getByText('commit', { selector: 'div' })).toBeVisible();
  },
};

/** @type {StoryObj<typeof TokenLabel>} */
export const DeletedJob = {
  args: { token: { label: `job ${id} commit`, scope: `job:${id}` } },
  play: async ({ canvas, canvasElement }) => {
    await expect(canvas.queryByRole('link')).toBeNull();
    await expect(canvasElement.textContent?.trim()).toBe(`job ${id} commit`);
  },
};

/** @type {StoryObj<typeof TokenLabel>} */
export const MisleadingLabel = {
  args: { token: { label: `job ${id} commit`, scope: 'project:dashboard' } },
  play: async ({ canvas }) => {
    await expect(canvas.queryByRole('link')).toBeNull();
    await expect(canvas.getByText('project:dashboard')).toBeVisible();
  },
};

const title = '"><img src=x onerror=alert(1)>';

/** @type {StoryObj<typeof TokenLabel>} */
export const HostileTitle = {
  args: {
    token: {
      label: `job ${id}`,
      scope: `job:${id}`,
      job: { id, title, state: 'running' },
    },
  },
  play: async ({ canvas, canvasElement }) => {
    await expect(canvas.getByRole('link', { name: title })).not.toHaveAttribute(
      'title'
    );
    await expect(canvasElement.querySelector('img')).toBeNull();
  },
};
