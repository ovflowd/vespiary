import { expect, within } from 'storybook/test';

import { SecurityView } from '../../pages/updates/advisories.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const LOOKED_UP = {
  enabled: true,
  checkedAt: Date.now() - 60_000,
  error: null,
};

/**
 * A row of GET /updates.
 *
 * @param {string} name - The node's name
 * @param {any} advisories - How its lookup went, or undefined for none
 * @param {any[]} [items] - Its components
 * @returns {any} The row
 */
const node = (name, advisories, items = []) => ({
  id: name,
  name,
  request: null,
  report: {
    nodeId: name,
    checkedAt: Date.now() - 60_000,
    latestCheckedAt: null,
    last: null,
    items,
    advisories,
  },
});

const CLAUDE = {
  id: 'agent:claude',
  kind: 'agent',
  label: 'Claude Code',
  installed: '2.1.0',
  latest: '2.1.251',
  state: 'outdated',
  applicable: false,
  command: 'npm install --global @anthropic-ai/claude-code@2.1.251',
  note: null,
  source: 'npm',
  advisories: [
    {
      id: 'GHSA-5xjx-9qx6-jcrv',
      aliases: ['CVE-2026-88968'],
      severity: 'high',
      score: null,
      cvss: null,
      summary: 'TOCTOU race in the Edit tool',
      fixed: '2.1.251',
      url: 'https://osv.dev/vulnerability/GHSA-5xjx-9qx6-jcrv',
    },
  ],
};

/** @type {Meta<typeof SecurityView>} */
export default {
  title: 'Data/SecurityView',
  component: SecurityView,
  args: { reload: async () => {} },
};

/**
 * One node has an advisory; the node whose lookup failed and the one that
 * did not look up are still named under it.
 *
 * @type {StoryObj<typeof SecurityView>}
 */
export const AffectedAndFailed = {
  args: {
    nodes: [
      node('build-1', LOOKED_UP, [CLAUDE]),
      node('build-2', { ...LOOKED_UP, error: 'api.osv.dev: fetch failed' }),
      node('old-1', undefined),
    ],
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);

    await expect(canvas.getByText('GHSA-5xjx-9qx6-jcrv')).toBeInTheDocument();
    await expect(
      canvas.getByText(/build-2 couldn't check security advisories/)
    ).toBeVisible();
    await expect(canvas.getByText(/Not checked on old-1/)).toBeVisible();
  },
};

/**
 * No node looked up: it says nothing was checked, not that none is known.
 *
 * @type {StoryObj<typeof SecurityView>}
 */
export const NothingChecked = {
  args: {
    nodes: [
      node('build-1', { enabled: false, checkedAt: null, error: null }),
      node('old-1', undefined),
    ],
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);

    await expect(
      canvas.getByText('Security advisories not checked')
    ).toBeVisible();
    await expect(canvas.queryByText(/No known security advisories/)).toBeNull();
  },
};

/**
 * Every node checked and none is affected.
 *
 * @type {StoryObj<typeof SecurityView>}
 */
export const NoneKnown = {
  args: { nodes: [node('build-1', LOOKED_UP), node('build-2', LOOKED_UP)] },
  play: async ({ canvasElement }) => {
    await expect(
      within(canvasElement).getByText('No known security advisories')
    ).toBeVisible();
  },
};
