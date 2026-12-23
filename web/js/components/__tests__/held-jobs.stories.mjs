import { expect, spyOn, userEvent, waitFor, within } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { status } from '../../lib/status.mjs';
import { HeldJobs } from '../held-jobs.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/** @type {Meta<typeof HeldJobs>} */
export default {
  title: 'Feedback/HeldJobs',
  component: HeldJobs,
  args: { held: { total: 3, reasons: { 'review autopilot is paused': 3 } } },
};

/** @type {StoryObj<typeof HeldJobs>} */
export const Owner = {
  args: { admin: true },
  play: async ({ canvasElement }) => {
    const original = globalThis.fetch;
    const previous = status.value;
    const calls = /** @type {unknown[][]} */ ([]);
    globalThis.fetch = async (input, init) => {
      calls.push([String(input), init?.method, init?.body]);
      return Response.json({});
    };
    try {
      await userEvent.click(
        within(canvasElement).getByRole('button', { name: 'Resume' })
      );
      await waitFor(() => expect(calls).toHaveLength(2));
      await expect(calls[0]).toEqual([
        '/api/v1/settings/swarm',
        'PATCH',
        JSON.stringify({ review: { paused: false } }),
      ]);
      await expect(calls[1][0]).toBe('/api/v1/status');
    } finally {
      globalThis.fetch = original;
      status.value = previous;
    }
  },
};

/** @type {StoryObj<typeof HeldJobs>} */
export const UsageLimit = {
  args: {
    admin: false,
    held: {
      total: 2,
      reasons: { 'usage limit': 2 },
      until: Date.UTC(2026, 11, 24, 15),
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText('2 jobs held: usage limit')).toBeVisible();
    await expect(
      canvas.getByText(/The first limit resets .*2026/)
    ).toBeVisible();
  },
};

/** @type {StoryObj<typeof HeldJobs>} */
export const Reader = {
  args: { admin: false },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(
      canvas.getByText('3 jobs held: review autopilot is paused')
    ).toBeVisible();
    await expect(canvas.queryByRole('button')).toBeNull();
  },
};

const waiting = {
  id: 'j_review',
  title: 'Review Provider names in the usage table',
  provider: 'claude',
  node: { id: 'sat', name: 'build-1' },
  signedOut: true,
  bound: false,
  movable: true,
};
const reasons = { 'Claude Code is signed out on build-1': 1 };

/** @type {StoryObj<typeof HeldJobs>} */
export const WaitsForOneNode = {
  args: { admin: true, held: { total: 1, reasons, waiting: [waiting] } },
  play: async ({ canvas }) => {
    const post = spyOn(api, 'post').mockResolvedValue({});
    const get = spyOn(api, 'get').mockResolvedValue(status.value);
    try {
      await expect(
        canvas.getByText('1 job held: Claude Code is signed out on build-1')
      ).toBeVisible();
      await expect(
        canvas.getByRole('link', { name: waiting.title })
      ).toHaveAttribute('href', '#/jobs/j_review');
      await userEvent.click(
        canvas.getByRole('button', { name: /^Run on another node: Review/ })
      );
      await expect(post).toHaveBeenCalledWith('/jobs/j_review/node', {
        nodeId: null,
      });
    } finally {
      post.mockRestore();
      get.mockRestore();
    }
  },
};

/** @type {StoryObj<typeof HeldJobs>} */
export const WorkSavedOnOneNode = {
  args: {
    admin: true,
    held: {
      total: 1,
      reasons,
      waiting: [{ ...waiting, bound: true, movable: false }],
    },
  },
  play: async ({ canvas }) => {
    await expect(
      canvas.getByText('Its work is saved only on build-1.')
    ).toBeVisible();
    await expect(
      canvas.queryByRole('button', { name: /another node/ })
    ).toBeNull();
    await userEvent.click(
      canvas.getByRole('button', {
        name: 'Sign in to Claude Code on build-1',
      })
    );
    await expect(canvas.getByText('On build-1')).toBeVisible();
    for (const [note, command] of [
      [
        'If its account is signed out',
        'vespiary accounts login claude/default',
      ],
      [
        'If it has no account yet',
        'vespiary accounts add claude --cli-login --login',
      ],
    ]) {
      await expect(canvas.getByText(note)).toBeVisible();
      await expect(canvas.getByText(command)).toBeVisible();
    }
  },
};

/** @type {StoryObj<typeof HeldJobs>} */
export const SignedOutAccount = {
  args: {
    admin: true,
    held: { total: 5, reasons: { 'account backup is signed out': 5 } },
  },
  play: async ({ canvas }) => {
    await expect(canvas.getByRole('link', { name: 'Sign in' })).toHaveAttribute(
      'href',
      '#/accounts'
    );
  },
};
