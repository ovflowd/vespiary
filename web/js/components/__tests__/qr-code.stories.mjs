import { expect, userEvent, waitFor, within } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { LoginProgress } from '../../pages/accounts/sign-in.mjs';
import { DeviceSignInLayout } from '../device-sign-in-layout.mjs';
import { Modal } from '../dialog.mjs';
import { FormActions } from '../fields.mjs';
import { DeviceCode, QrCode, SIGN_IN_QR_ALT } from '../qr-code.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const LINK = 'https://example.com/device';

/** The modules of LINK's code, one row a line, as the daemon draws them. */
const MODULES = [
  'M2 2.5h7m1 0h2m2 0h1m1 0h1m3 0h7',
  'M2 3.5h1m5 0h1m1 0h2m1 0h1m4 0h1m1 0h1m5 0h1',
  'M2 4.5h1m1 0h3m1 0h1m1 0h1m3 0h3m1 0h1m1 0h1m1 0h3m1 0h1',
  'M2 5.5h1m1 0h3m1 0h1m3 0h4m2 0h1m1 0h1m1 0h3m1 0h1',
  'M2 6.5h1m1 0h3m1 0h1m1 0h1m4 0h2m1 0h1m1 0h1m1 0h3m1 0h1',
  'M2 7.5h1m5 0h1m4 0h2m1 0h1m1 0h1m1 0h1m5 0h1',
  'M2 8.5h7m1 0h1m1 0h1m1 0h1m1 0h1m1 0h1m1 0h7',
  'M11 9.5h5m1 0h2',
  'M2 10.5h1m2 0h6m1 0h3m3 0h2m2 0h1m1 0h3',
  'M4 11.5h1m1 0h1m2 0h1m1 0h2m1 0h6m1 0h5',
  'M3 12.5h1m1 0h1m1 0h2m1 0h3m1 0h2m1 0h3m1 0h3m2 0h1',
  'M3 13.5h1m2 0h1m2 0h2m5 0h1m2 0h3m1 0h4',
  'M2 14.5h4m1 0h2m5 0h1m2 0h2m1 0h2m4 0h1',
  'M2 15.5h6m1 0h2m1 0h1m1 0h5m3 0h1m2 0h1',
  'M2 16.5h2m2 0h1m1 0h4m3 0h4m1 0h1m1 0h5',
  'M2 17.5h1m1 0h1m5 0h3m3 0h1m2 0h3m1 0h2m1 0h1',
  'M2 18.5h1m1 0h1m2 0h4m2 0h3m2 0h5m1 0h2',
  'M10 19.5h2m6 0h1m3 0h1m1 0h2',
  'M2 20.5h7m1 0h2m1 0h1m1 0h1m2 0h1m1 0h1m1 0h1m3 0h1',
  'M2 21.5h1m5 0h1m1 0h1m2 0h3m1 0h2m3 0h1',
  'M2 22.5h1m1 0h3m1 0h1m1 0h1m3 0h1m1 0h7',
  'M2 23.5h1m1 0h3m1 0h1m1 0h2m1 0h1m4 0h3m4 0h2',
  'M2 24.5h1m1 0h3m1 0h1m2 0h1m1 0h1m1 0h1m1 0h1m1 0h1m2 0h5',
  'M2 25.5h1m5 0h1m4 0h2m2 0h1m3 0h2m1 0h3',
  'M2 26.5h7m1 0h3m1 0h1m3 0h1m1 0h1m2 0h1m2 0h1',
].join('');

/** LINK's QR code, as the daemon's sign-in QR routes answer it. */
const SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 29 29" shape-rendering="crispEdges">' +
  '<path fill="#ffffff" d="M0 0h29v29H0z"/>' +
  `<path stroke="#000000" d="${MODULES}"/></svg>`;

/** @type {Meta<typeof QrCode>} */
export default {
  title: 'Data/QrCode',
  component: QrCode,
  subcomponents: { DeviceCode, DeviceSignInLayout },
  args: { svg: SVG, alt: SIGN_IN_QR_ALT },
};

/** @type {StoryObj<typeof QrCode>} */
export const Default = {};

/**
 * A sign-in's steps: the link stays text, with its copy button.
 *
 * @type {StoryObj<typeof QrCode>}
 */
export const WithLink = {
  render: args => html`<${DeviceSignInLayout} url=${LINK} qr=${args.svg} />`,
};

/**
 * Shows a provider session inside the wide integration picker.
 *
 * @param {string} state - The provider session state
 * @returns {import('preact').VNode} The open dialog
 */
const signIn = state =>
  html`<${Modal}
    open=${true}
    wide=${true}
    title="Sign in with a device code"
    onClose=${() => {}}
    focusTitle=${true}
  >
    <${LoginProgress}
      session=${{ state, url: LINK, userCode: 'WDJB-MJHT', detail: state === 'failed' ? 'The provider declined access.' : null }}
      command="codex login --device-auth"
      qr=${SVG}
      update=${() => {}}
    />
    <${FormActions}>
      <button type="button">
        ${state === 'waiting_for_user' ? 'Cancel' : 'Close'}
      </button>
    <//>
  <//>`;

/** @type {StoryObj<typeof QrCode>} */
export const Waiting = {
  render: () => signIn('waiting_for_user'),
  play: async ({ canvasElement }) => {
    const dialog = await within(canvasElement).findByRole('dialog');
    await waitFor(() =>
      expect(document.activeElement).toBe(
        within(dialog).getByRole('heading', {
          name: 'Sign in with a device code',
        })
      )
    );
    await expect(
      within(dialog).getByRole('button', { name: 'Copy code WDJB-MJHT' })
    ).toBeVisible();
    const qr = /** @type {HTMLElement} */ (dialog.querySelector('.qr'));
    const body = /** @type {HTMLElement} */ (
      dialog.querySelector('.dialog-body')
    );
    await expect(dialog.scrollWidth).toBe(dialog.clientWidth);
    await expect(dialog.clientWidth).toBeLessThanOrEqual(
      26 *
        Number.parseFloat(getComputedStyle(document.documentElement).fontSize)
    );
    const link = within(dialog).getByRole('link');
    await expect(link).toHaveAttribute('href', LINK);
    await expect(
      within(dialog).getByRole('button', { name: 'Copy link' })
    ).toBeVisible();
    const box = qr.getBoundingClientRect();
    const outer = body.getBoundingClientRect();
    await expect(
      Math.abs(box.left - outer.left - (outer.right - box.right))
    ).toBeLessThan(2);
  },
};

/** @type {StoryObj<typeof QrCode>} */
export const Succeeded = { render: () => signIn('done') };

/** @type {StoryObj<typeof QrCode>} */
export const Failed = { render: () => signIn('failed') };

/** @type {StoryObj<typeof QrCode>} */
export const LongLink = {
  render: () =>
    html`<${Modal} open=${true} title="Sign in" onClose=${() => {}}>
      <${DeviceSignInLayout} url=${`${LINK}?state=${'a'.repeat(160)}`} />
    <//>`,
  play: async ({ canvasElement }) => {
    const dialog = within(canvasElement).getByRole('dialog', {
      name: 'Sign in',
    });
    const link = within(dialog).getByRole('link');
    await expect(link.scrollWidth).toBeGreaterThan(link.clientWidth);
    await expect(getComputedStyle(link).textOverflow).toBe('ellipsis');
    await waitFor(() =>
      expect(
        link.parentElement?.querySelector('[role="tooltip"]')
      ).toBeInTheDocument()
    );
    await userEvent.hover(link);
    await waitFor(() =>
      expect(within(dialog).getByRole('tooltip').textContent).toBe(
        link.getAttribute('href')
      )
    );
    await expect(dialog.scrollWidth).toBe(dialog.clientWidth);
  },
};
