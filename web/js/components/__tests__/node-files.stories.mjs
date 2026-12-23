import { useState } from 'preact/hooks';
import { expect, userEvent, waitFor, within } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { NodeDialog } from '../../pages/nodes.mjs';
import { ConfirmHost } from '../dialog.mjs';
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

/** What the story's node was told to do, in order. */
const sent = /** @type {string[]} */ ([]);

/**
 * Serves a node with approvals and held drops that wait, and takes what is
 * decided off the lists as the daemon does.
 *
 * @returns {() => void} Cleanup
 */
const mockWaiting = () => {
  const real = globalThis.fetch;
  let approvals = ['plan.md', 'notes.md', 'report.csv'].map((path, i) => ({
    ref: `FILE${i}`,
    kind: 'node.files.fetch',
    summary: `Fetch papers/${path} from office`,
    requestedBy: 'token:orchestrator',
    createdAt: Date.now() - 60000,
    detail: { node: NODE.id, root: 'papers', path },
  }));
  let holds = ['a.txt', 'b.txt', 'c.txt'].map(path => ({
    id: `drop-${path}`,
    kind: 'drop',
    root: 'inbox',
    path,
    size: 20,
    at: Date.now() - 60000,
    allowedUntil: null,
  }));
  sent.length = 0;
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (init?.method === 'POST') {
      const [, id, decision] = /\/([^/]+)\/(\w+)$/.exec(url) ?? [];
      sent.push(`${decision} ${id}`);
      approvals = approvals.filter(approval => approval.ref !== id);
      holds = holds.filter(hold => hold.id !== id);
      return Response.json({});
    }
    if (url.endsWith('/nodes/satellite/files')) {
      return Response.json(SHARE);
    }
    if (url.endsWith('/files/held')) {
      return Response.json({ holds });
    }
    if (url.includes('/approvals?')) {
      return Response.json({ approvals });
    }
    return url.endsWith('/files/queue') ? Response.json({}) : real(input, init);
  };
  return () => {
    globalThis.fetch = real;
  };
};

/**
 * What waits on a node's files is decided one at a time. Approve and Accept
 * ask first and start on Cancel, so a held key decides nothing. Reject acts
 * at once, and a held key rejects the one row it was pressed on: the next
 * row gets focus, not its button.
 *
 * @type {StoryObj<typeof NodeDialog>}
 */
export const WaitingDecidedOneAtATime = {
  beforeEach: mockWaiting,
  render: () =>
    html`<${NodeDialog}
        dialog=${{ kind: 'files', node: { ...NODE, capabilities: ['files'] } }}
        selfId=${NODE.id}
        onClose=${() => {}}
        reload=${async () => {}}
      /><${ConfirmHost} />`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const user = userEvent.setup({ delay: 30 });
    for (const [action, question] of [
      ['Approve', 'Approve FILE0?'],
      ['Accept', 'Accept this drop?'],
    ]) {
      const [first] = await canvas.findAllByRole('button', { name: action });
      first.focus();
      await user.keyboard('{Enter>12/}');
      await expect(sent).toEqual([]);
      if (!canvas.queryByRole('dialog', { name: question })) {
        await user.keyboard('{Enter}');
      }
      const asked = await canvas.findByRole('dialog', { name: question });
      const cancel = within(asked).getByRole('button', { name: 'Cancel' });
      await waitFor(() => expect(cancel).toHaveFocus());
      await user.keyboard('{Enter}');
      await waitFor(() => expect(asked).not.toBeVisible());
    }
    await expect(sent).toEqual([]);
    const [reject] = canvas.getAllByRole('button', { name: 'Reject' });
    reject.focus();
    await user.keyboard('{Enter>12/}');
    await waitFor(() =>
      expect(canvas.getAllByRole('button', { name: 'Reject' })).toHaveLength(2)
    );
    await expect(sent).toEqual(['reject drop-a.txt']);
    await userEvent.click(canvas.getAllByRole('button', { name: 'Accept' })[0]);
    const asked = await canvas.findByRole('dialog', {
      name: 'Accept this drop?',
    });
    await expect(asked).toHaveTextContent('b.txt (20 B) lands in inbox');
    await userEvent.click(
      within(asked).getByRole('button', { name: 'Accept' })
    );
    await waitFor(() =>
      expect(sent).toEqual(['reject drop-a.txt', 'accept drop-b.txt'])
    );
  },
};
