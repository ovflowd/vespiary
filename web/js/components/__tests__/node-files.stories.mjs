import { useState } from 'preact/hooks';
import { expect, userEvent, within } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { NodeDialog } from '../../pages/nodes.mjs';
import { SetupSteps } from '../setup-steps.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const NODE = {
  id: 'satellite',
  name: 'office',
  role: 'satellite',
  tunnel: { connected: true },
  supported: ['files'],
};

const SHARE = {
  manifest: {
    platform: 'linux',
    usedToday: 0,
    limits: { maxBytesPerDay: 10485760, inboxQuotaBytes: 1048576 },
    roots: [
      { name: 'papers', mode: 'read', maxFileBytes: 1048576 },
      {
        name: 'outbox',
        mode: 'outbox',
        maxFileBytes: 26214400,
        problem: 'The folder does not exist.',
      },
    ],
  },
  policy: {
    outboxFetch: 'auto',
    readFetch: 'ask',
    writes: 'ask',
    queueWhileAsleep: false,
  },
};

/**
 * Serves the satellite's files and simulates its response to enabling Files.
 *
 * @param {'success' | 'pending' | 'error'} result - Switch outcome
 * @returns {() => () => void} Story setup with cleanup
 */
const mockFiles = result => () => {
  const real = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (
      url.endsWith('/nodes/satellite/capabilities') &&
      init?.method === 'PATCH'
    ) {
      if (result === 'pending') {
        return new Promise(() => {});
      }
      return result === 'error'
        ? Response.json(
            { error: { message: 'The node is offline.' } },
            { status: 503 }
          )
        : Response.json({});
    }
    if (url.endsWith('/nodes/satellite/files')) {
      return Response.json(SHARE);
    }
    if (
      url.endsWith('/files/queue') ||
      url.endsWith('/approvals?state=pending')
    ) {
      return Response.json({});
    }
    return real(input, init);
  };
  return () => {
    globalThis.fetch = real;
  };
};

/** @type {Meta<typeof NodeDialog>} */
export default {
  title: 'Nodes/Files',
  component: NodeDialog,
  subcomponents: { SetupSteps },
  render: () => {
    const [enabled, setEnabled] = useState(false);
    const node = { ...NODE, capabilities: enabled ? ['files'] : [] };
    return html`<${NodeDialog}
      dialog=${{ kind: 'files', node }}
      onClose=${() => {}}
      reload=${async () => setEnabled(true)}
    />`;
  },
};

/** @type {StoryObj<typeof NodeDialog>} */
export const NoShares = {
  beforeEach: mockFiles('success'),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const dialog = canvas.getByRole('dialog');
    await expect(
      canvas.getByRole('heading', { name: /^Files on / })
    ).toHaveFocus();
    await expect(dialog).toHaveTextContent('(outbox, inbox or read).');
    await expect(
      canvas.getByRole('button', { name: 'Copy config' })
    ).toBeVisible();
    await expect(dialog.scrollWidth).toBeLessThanOrEqual(dialog.clientWidth);
  },
};

/** @type {StoryObj<typeof NodeDialog>} */
export const SharesConfigured = {
  beforeEach: mockFiles('success'),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(
      canvas.getByRole('button', { name: 'Switch Files on' })
    );
    const root = await canvas.findByText('papers');
    await expect(root).toBeVisible();
    await expect(canvas.getByText('File sharing is on')).toBeVisible();
    const wrap = /** @type {HTMLElement} */ (root.closest('.table-wrap'));
    await expect(wrap.scrollWidth).toBeLessThanOrEqual(wrap.clientWidth);
  },
};

/** @type {StoryObj<typeof NodeDialog>} */
export const Switching = {
  beforeEach: mockFiles('pending'),
  play: async ({ canvasElement }) => {
    const button = within(canvasElement).getByRole('button', {
      name: 'Switch Files on',
    });
    await userEvent.click(button);
    await expect(button).toHaveAttribute('aria-disabled', 'true');
    await expect(button).toHaveAttribute('aria-busy', 'true');
  },
};

/** @type {StoryObj<typeof NodeDialog>} */
export const SwitchError = {
  beforeEach: mockFiles('error'),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const button = canvas.getByRole('button', { name: 'Switch Files on' });
    await userEvent.click(button);
    const alert = await canvas.findByRole('alert');
    await expect(alert).toHaveTextContent('The node is offline.');
    await expect(button).toBeEnabled();
  },
};
