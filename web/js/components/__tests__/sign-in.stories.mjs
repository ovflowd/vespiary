import { expect, spyOn, userEvent, within } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { SignIn } from '../../pages/accounts/sign-in.mjs';
import { PairingPanel } from '../channels/pairing-panel.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/** @type {Meta<typeof SignIn>} */
export default {
  title: 'Accounts/SignIn',
  component: SignIn,
};

/** @type {StoryObj<typeof SignIn>} */
export const ManualCommand = {
  args: { account: { id: 'claude', provider: 'claude' }, onClose: () => {} },
  beforeEach: () => {
    const get = spyOn(api, 'get').mockImplementation(async path => {
      if (path === '/login-tools') {
        return {
          tools: [
            {
              id: 'claude',
              installed: true,
              canInstall: false,
              message: null,
              command: 'vespiary install agents claude',
            },
          ],
        };
      }
      if (path === '/accounts/claude/login') {
        return {
          command: 'claude auth login',
          flows: ['claudeai', 'console'].map(method => ({
            method,
            label: method,
            command: `claude auth login --${method}`,
          })),
        };
      }
      throw new Error(`Unexpected GET ${path}`);
    });
    return () => get.mockRestore();
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const label = await canvas.findByText(
      'Run the login command by hand instead'
    );
    await userEvent.click(label);
    await expect(
      canvas.getByText('claude auth login --claudeai', {
        selector: '.disclosure-body > code',
      })
    ).toBeVisible();
    await userEvent.selectOptions(canvas.getByRole('combobox'), 'console');
    await expect(
      canvas.getByText('claude auth login --console', {
        selector: '.disclosure-body > code',
      })
    ).toBeVisible();
  },
};

let connected = Promise.withResolvers();

/** @type {StoryObj<typeof SignIn>} */
export const Pairing = {
  render: () => html`<${PairingPanel} channelId="whatsapp" />`,
  beforeEach: () => {
    connected = Promise.withResolvers();
    const post = spyOn(api, 'post').mockImplementation(async path => {
      if (path === '/messaging/channels/whatsapp/pair') {
        return connected.promise;
      }
      throw new Error(`Unexpected POST ${path}`);
    });
    return () => post.mockRestore();
  },
  play: async ({ canvasElement }) => {
    const regions = canvasElement.querySelectorAll(
      '[aria-live="polite"],[role="status"]'
    );
    await expect(regions).toHaveLength(1);
    await expect(regions[0]).toHaveTextContent('Waiting for a QR code');
    connected.resolve({ status: 'connected' });
    const paired = await within(canvasElement).findByText('Paired');
    await expect(regions[0]).toContainElement(paired);
  },
};
