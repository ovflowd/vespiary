import { expect, waitFor, within } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { CopyValue } from '../buttons.mjs';
import { Modal } from '../dialog.mjs';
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
  subcomponents: { DeviceCode },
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
  render: args =>
    html`<div class="stack">
      <p>
        Open this link in a browser, on any device, or scan its QR code with a
        phone:
      </p>
      <${CopyValue} value=${LINK} label="Copy link" link=${true} />
      <${QrCode} ...${args} />
    </div>`,
};

/**
 * A device sign-in in its dialog: the code centred under it, large, with its
 * copy button. The dialog opens on its title, not on the link.
 *
 * @type {StoryObj<typeof QrCode>}
 */
export const SignInDialog = {
  render: args =>
    html`<${Modal}
      open=${true}
      title="Sign in with a device code"
      onClose=${() => {}}
      focusTitle=${true}
    >
      <p>
        Open
        <a href=${LINK} target="_blank" rel="noopener noreferrer">${LINK}</a>,
        or scan its QR code with a phone:
      </p>
      <${QrCode} ...${args} />
      <p>Then enter this code:</p>
      <${DeviceCode} code="WDJB-MJHT" />
    <//>`,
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
    const box = qr.getBoundingClientRect();
    const outer = body.getBoundingClientRect();
    await expect(
      Math.abs(box.left - outer.left - (outer.right - box.right))
    ).toBeLessThan(2);
  },
};
