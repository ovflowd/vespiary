import { expect, userEvent, waitFor, within } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { toasts } from '../../lib/toast.mjs';
import { PendingView } from '../../pages/approvals/pending.mjs';
import { SingleView } from '../../pages/approvals/single.mjs';
import { ConfirmHost } from '../dialog.mjs';
import { Toasts } from '../toasts.mjs';
import layout from './story-layout.module.css';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

let refreshing = Promise.withResolvers();
let refreshed = Promise.withResolvers();

/** @type {Meta<typeof PendingView>} */
export default {
  title: 'Pages/PendingApprovals',
  component: PendingView,
  render: () =>
    html`<h1 id="page-title" tabindex="-1">Approvals</h1>
      <h2>Pending</h2>
      <${PendingView} /><${ConfirmHost} /><${Toasts} />`,
  beforeEach: () => {
    refreshing = Promise.withResolvers();
    refreshed = Promise.withResolvers();
    const real = globalThis.fetch;
    let approvals = Array.from({ length: 36 }, (_, i) => ({
      id: String(i + 1),
      ref: `R${i + 1}`,
      kind: 'deploy',
      summary: `Deploy release ${i + 1}`,
      detail: {},
      requestedBy: 'token:orch',
      state: 'pending',
      createdAt: Date.now(),
      expiresAt: Date.now() + 600000,
    }));
    const single = approvals[17];
    globalThis.fetch = async input => {
      const { pathname } = new URL(String(input), location.href);
      if (pathname.endsWith('/approvals/R18')) {
        return Response.json({
          ...single,
          summary: 'Deploy the release branch.\n\n'.repeat(50),
          state: approvals.includes(single) ? 'pending' : 'approved',
        });
      }
      if (pathname.endsWith('/approvals')) {
        if (approvals.length === 35) {
          refreshing.resolve(undefined);
          await refreshed.promise;
        }
        return Response.json({ approvals });
      }
      if (pathname.endsWith('/approve') || pathname.endsWith('/deny')) {
        approvals = approvals.filter(item => item.id !== '18');
      }
      return Response.json({});
    };
    return () => {
      globalThis.fetch = real;
      toasts.value = [];
    };
  },
};

/** @param {HTMLElement} root - Story canvas
 * @param {string} action - Decision to confirm
 * @param {boolean} [elsewhere] - Move to another control before the list refreshes */
const decide = async (root, action, elsewhere) => {
  const canvas = within(root);
  const button = await canvas.findByRole('button', { name: `${action} R18` });
  const next = canvas
    .getByRole('button', { name: 'Approve R19' })
    .closest('article');
  button.scrollIntoView({ block: 'center' });
  const top = window.scrollY;
  const card = button.closest('article');
  const height = card?.offsetHeight;
  await expect(top).toBeGreaterThan(0);
  await userEvent.click(button);
  const dialog = await canvas.findByRole('dialog');
  await userEvent.click(within(dialog).getByRole('button', { name: action }));
  await refreshing.promise;
  await expect(card).toBeInTheDocument();
  await expect(card?.offsetHeight).toBe(height);
  await expect(window.scrollY).toBe(top);
  const other = canvas.getByRole('button', { name: 'Deny R20' });
  if (elsewhere) {
    other.focus({ preventScroll: true });
  }
  refreshed.resolve(undefined);
  await canvas.findByText(/35 approvals shown/);
  await new Promise(requestAnimationFrame);
  await expect(window.scrollY).toBe(top);
  await expect(elsewhere ? other : next).toHaveFocus();
};

/** @type {StoryObj<typeof PendingView>} */
export const Approve = {
  play: ({ canvasElement }) => decide(canvasElement, 'Approve'),
};
/** @type {StoryObj<typeof PendingView>} */
export const Deny = {
  play: ({ canvasElement }) => decide(canvasElement, 'Deny'),
};
/** @type {StoryObj<typeof PendingView>} */
export const FocusMoved = {
  play: ({ canvasElement }) => decide(canvasElement, 'Approve', true),
};

/** @type {StoryObj<typeof PendingView>} */
export const Single = {
  render: () =>
    html`<h1 id="page-title" tabindex="-1">Approvals</h1>
      <h2>Pending</h2>
      <div class=${layout.viewportSpacer}></div>
      <${SingleView} reference="R18" />
      <div class=${layout.viewportSpacer}></div>
      <${ConfirmHost} />`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const button = await canvas.findByRole('button', { name: 'Approve R18' });
    const card = button.closest('article');
    button.scrollIntoView({ block: 'center' });
    const top = window.scrollY;
    await expect(top).toBeGreaterThan(0);
    await userEvent.click(button);
    const dialog = await canvas.findByRole('dialog');
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'Approve' })
    );
    await waitFor(() => expect(card).toHaveFocus());
    await expect(button).not.toBeInTheDocument();
    await expect(window.scrollY).toBe(top);
  },
};
