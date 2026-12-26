import { expect, spyOn, userEvent, within } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { connectLive, disconnectLive } from '../../lib/live.mjs';
import { SignIn } from '../../pages/accounts/sign-in/dialog.mjs';
import { PairingPanel } from '../channels/pairing-panel.mjs';
import { Modal } from '../dialog.mjs';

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

const live = new EventTarget();

/**
 * @param {string} accountId - What the orchestrator runs on
 * @param {string} state - Its new state
 */
const orchestratorIs = (accountId, state) => {
  const type = 'orchestrator.state';
  const event = { type, data: { orchestratorId: 'main', accountId, state } };
  live.dispatchEvent(new MessageEvent(type, { data: JSON.stringify(event) }));
};

/**
 * The dialog up to its end, with an orchestrator that waited for the account.
 *
 * @type {StoryObj<typeof SignIn>}
 */
export const OrchestratorStarts = {
  beforeEach: () => {
    const session = { id: 'login_1', method: 'claudeai' };
    const get = spyOn(api, 'get').mockImplementation(async path => {
      if (path === '/login-tools') {
        return { tools: [] };
      }
      if (path === '/accounts/ac_1/login') {
        return {
          command: 'claude auth login',
          flows: [{ method: 'claudeai', label: 'Claude subscription' }],
        };
      }
      if (path === '/login-sessions/login_1') {
        return { ...session, state: 'done', url: null, detail: 'logged in' };
      }
      throw new Error(`Unexpected GET ${path}`);
    });
    const post = spyOn(api, 'post').mockResolvedValue({
      ...session,
      state: 'verifying',
      url: null,
    });
    const stream = spyOn(api, 'stream').mockReturnValue(
      /** @type {any} */ (Object.assign(live, { close: () => {} }))
    );
    connectLive();
    return () => {
      disconnectLive();
      for (const mock of [get, post, stream]) {
        mock.mockRestore();
      }
    };
  },
  render: () =>
    html`<${Modal} open=${true} title="Sign in to Personal" onClose=${() => {}}>
      <${SignIn}
        account=${{ id: 'ac_1', provider: 'claude', label: 'Personal' }}
        onClose=${() => {}}
      />
    <//>`,
  play: async ({ canvas }) => {
    const start = await canvas.findByRole('button', { name: 'Start sign-in' });
    await userEvent.click(start);
    await canvas.findByText('Claude Code is signed in as Personal');
    orchestratorIs('ac_other', 'starting');
    await expect(canvas.queryByText(/orchestrator/i)).toBeNull();
    orchestratorIs('ac_1', 'starting');
    const line = await canvas.findByText('The orchestrator is starting.');
    await expect(line).toBeVisible();
    await expect(canvas.queryByText(/logged in|^done$/)).toBeNull();
    await expect(canvas.getByRole('button', { name: 'Done' })).toHaveFocus();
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
