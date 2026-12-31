import { useState } from 'preact/hooks';
import { expect, spyOn, userEvent, waitFor, within } from 'storybook/test';

import { api, ApiError } from '../../lib/api.mjs';
import { PAIRING_POLL_MS } from '../../lib/constants.mjs';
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

/** A sign-in that waits for the person. */
const WAITING = {
  id: 'login_1',
  accountId: 'claude',
  method: 'console',
  state: 'waiting_for_code',
  url: 'https://platform.claude.com/oauth/authorize',
  userCode: null,
  detail: null,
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
      if (path === '/login-sessions/login_1') {
        return WAITING;
      }
      if (path === '/login-sessions/login_1/qr?format=svg') {
        return { svg: null };
      }
      throw new Error(`Unexpected GET ${path}`);
    });
    const post = spyOn(api, 'post').mockResolvedValue(WAITING);
    const del = spyOn(api, 'del').mockResolvedValue(null);
    return () => {
      for (const spy of [get, post, del]) {
        spy.mockRestore();
      }
    };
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

    await userEvent.click(
      canvas.getByRole('button', { name: 'Start sign-in' })
    );
    await canvas.findByLabelText(/^Code from the sign-in page/);
    await userEvent.click(
      canvas.getByText('Run the login command by hand instead')
    );
    await expect(
      canvas.getByText('claude auth login --console', {
        selector: '.disclosure-body > code',
      })
    ).toBeVisible();
  },
};

let started = Promise.withResolvers();

/**
 * A dialog that can be closed.
 *
 * @param {any} props - What the sign-in gets
 * @returns {any} Markup for the dialog.
 */
const Closable = props => {
  const [open, setOpen] = useState(true);

  return open
    ? html`<${SignIn} ...${props} onClose=${() => setOpen(false)} />`
    : html`<p>Closed</p>`;
};

/**
 * Closed before the node answered the start, so nobody follows the sign-in:
 * it is stopped as soon as its id is known.
 *
 * @type {StoryObj<typeof SignIn>}
 */
export const ClosedWhileStarting = {
  args: {
    account: { id: 'claude', provider: 'claude' },
    node: { id: 'n_gpu-box', name: 'gpu-box' },
    onClose: () => {},
  },
  render: args => html`<${Closable} ...${args} />`,
  beforeEach: () => {
    started = Promise.withResolvers();
    const get = spyOn(api, 'get').mockImplementation(async path =>
      path === '/login-tools'
        ? { tools: [] }
        : { flows: [{ method: 'claudeai', label: 'Claude account' }] }
    );
    const post = spyOn(api, 'post').mockImplementation(() => started.promise);
    const del = spyOn(api, 'del').mockResolvedValue(null);
    return () => {
      for (const spy of [get, post, del]) {
        spy.mockRestore();
      }
    };
  },
  play: async ({ canvas }) => {
    const start = await canvas.findByRole('button', { name: 'Start sign-in' });
    await userEvent.click(start);
    await userEvent.click(canvas.getByRole('button', { name: 'Close' }));
    await canvas.findByText('Closed');
    await expect(api.del).not.toHaveBeenCalled();
    started.resolve(WAITING);
    await waitFor(() =>
      expect(api.del).toHaveBeenCalledExactlyOnceWith(
        '/login-sessions/login_1',
        { keepalive: true }
      )
    );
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

/**
 * Who cancels the passkey prompt is not asked again by the next poll.
 *
 * @type {StoryObj<typeof SignIn>}
 */
export const PairingDeclined = {
  render: () => html`<${PairingPanel} channelId="whatsapp" />`,
  beforeEach: () => {
    const get = spyOn(api, 'get').mockResolvedValue({ status: 'stopped' });
    const post = spyOn(api, 'post').mockRejectedValue(
      new ApiError(403, 'E_CONFIRM', 'Not confirmed, so nothing was changed.')
    );
    return () => {
      get.mockRestore();
      post.mockRestore();
    };
  },
  play: async ({ canvasElement }) => {
    await within(canvasElement).findByText(/nothing was changed/);
    await new Promise(resolve => setTimeout(resolve, PAIRING_POLL_MS + 200));
    // The sign-in of an earlier story may still ask for its own state.
    await expect(api.get).not.toHaveBeenCalledWith(
      expect.stringContaining('whatsapp'),
      expect.anything()
    );
  },
};
