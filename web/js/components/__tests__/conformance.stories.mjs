import { expect, within } from 'storybook/test';

import { Conformance, Verification } from '../conformance.mjs';

/** @import {Meta,StoryObj} from '@storybook/preact-vite' */

const pass = { date: '2026-12-19', node: 'studio', version: '0.3.0', ok: true };
const provider = {
  id: 'copilot',
  label: 'Copilot',
  conformance: { live: { job: pass, orchestrator: pass } },
};

/** @type {Meta<typeof Conformance>} */
export default {
  title: 'Data/Conformance',
  component: Conformance,
  subcomponents: { Verification },
  args: { provider, admin: false },
};

/** @type {StoryObj<typeof Conformance>} */
export const Verified = {
  async play({ canvasElement }) {
    const canvas = within(canvasElement);
    await expect(
      canvas.getByText('Verified as job ✓ (2026-12-19)')
    ).toBeVisible();
    await expect(
      canvas.getByText('Verified as orchestrator ✓ (2026-12-19)')
    ).toBeVisible();
    await expect(
      canvas.queryByRole('button', { name: /Run conformance/ })
    ).toBeNull();
  },
};

/** @type {StoryObj<typeof Conformance>} */
export const Failed = {
  args: {
    admin: true,
    provider: {
      ...provider,
      conformance: {
        offline: { job: pass },
        live: {
          orchestrator: { ...pass, ok: false, reason: 'Check account login' },
        },
      },
    },
  },
  async play({ canvasElement }) {
    const canvas = within(canvasElement);
    await expect(
      canvas.getByRole('button', { name: /Run conformance for Copilot/ })
    ).toBeVisible();
    await expect(canvas.getByText('Check account login')).toBeVisible();
    await expect(canvas.queryByText(/Verified as job/)).toBeNull();
  },
};
