import { expect, fn, userEvent, waitFor, within } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { toasts } from '../../lib/toast.mjs';
import { LoginPage } from '../../pages/auth.mjs';
import { BrowserPush } from '../../pages/profile/push.mjs';
import { expectInsideCards } from './card-spacing.mjs';

/** @import {StoryObj} from '@storybook/preact-vite' */
export default {
  title: 'Profile/BrowserNotifications',
  component: BrowserPush,
};

/** Simulate this browser without touching its permission or worker.
 * @param {string} state - Initial browser state
 * @returns {StoryObj<typeof BrowserPush>} Story
 */
function scenario(state) {
  return {
    afterEach: ({ canvasElement }) => expectInsideCards(canvasElement),
    beforeEach: () => {
      const { get, post, del } = api;
      const previous = localStorage.getItem('vespiary.push');
      const on = ['on', 'login', 'unknown', 'broken', 'stuck'].includes(state);
      if (on || state === 'stopped') {
        localStorage.setItem('vespiary.push', 'phone');
      } else {
        localStorage.removeItem('vespiary.push');
      }
      let subscribed = on;
      const sub = {
        endpoint: 'https://example.invalid/fake',
        unsubscribe: fn(async () => {
          if (state === 'stuck') {
            throw new Error('refused');
          }
          subscribed = false;
          return true;
        }),
        toJSON: () => ({ keys: {} }),
      };
      const reg = {
        active: { state: 'activated' },
        scope: new URL('/push/', location.href).href,
        getNotifications: async () => [],
        unregister: async () => {
          throw new Error('refused');
        },
        pushManager: {
          getSubscription: async () => (subscribed ? sub : null),
          subscribe: async () => sub,
        },
      };
      const restore = [
        [
          navigator,
          'serviceWorker',
          { register: fn(async () => reg), getRegistration: async () => reg },
        ],
        [window, 'PushManager', state === 'unsupported' ? undefined : {}],
        [
          window,
          'Notification',
          { permission: state === 'blocked' ? 'denied' : 'default' },
        ],
      ].map(([target, name, value]) => {
        const key = String(name);
        const old = Object.getOwnPropertyDescriptor(target, key);
        Object.defineProperty(target, key, { configurable: true, value });
        return () => {
          if (old) {
            Object.defineProperty(target, key, old);
          } else {
            Reflect.deleteProperty(Object(target), key);
          }
        };
      });
      api.get = async () => {
        if (state === 'loading') {
          return new Promise(() => {});
        }
        if (state === 'error') {
          throw new Error('Manage browser notifications on the primary.');
        }
        return {
          publicKey: 'fake',
          devices: subscribed
            ? [
                { id: 'phone', label: 'Phone' },
                { id: 'other', label: 'Laptop', broken: true },
              ]
            : [],
        };
      };
      api.post = fn(async path => {
        if (path === '/notifications/push') {
          subscribed = true;
          return { id: 'phone', sent: state !== 'refused' };
        }
        if (state === 'unknown') {
          throw new Error('Offline');
        }
        return {
          mine: state !== 'stuck',
          id: 'phone',
          broken: state === 'broken',
          sent: true,
        };
      });
      api.del = fn(async () => {
        subscribed = false;
        return {};
      });
      return () => {
        Object.assign(api, { get, post, del });
        for (const reset of restore) {
          reset();
        }
        if (previous === null) {
          localStorage.removeItem('vespiary.push');
        } else {
          localStorage.setItem('vespiary.push', previous);
        }
      };
    },
  };
}

export const Off = scenario('off');
export const On = scenario('on');
export const CheckFailed = scenario('unknown');
export const Loading = scenario('loading');
export const Blocked = scenario('blocked');
export const Unsupported = scenario('unsupported');
export const Stopped = scenario('stopped');
export const ErrorOnPrimary = scenario('error');
/** @type {StoryObj<typeof BrowserPush>} */
export const TurnOn = {
  ...scenario('off'),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const button = await canvas.findByRole('button', {
      name: 'Turn on notifications',
    });
    await userEvent.click(button);
    await canvas.findByText('Phone');
    await expect(api.post).toHaveBeenCalledWith(
      '/notifications/push',
      expect.objectContaining({ endpoint: 'https://example.invalid/fake' })
    );
  },
};
/** @type {StoryObj<typeof BrowserPush>} */
export const Devices = {
  ...scenario('on'),
  globals: { viewport: { value: 'compact' } },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await canvas.findByText('Phone');
    await userEvent.click(
      canvas.getAllByRole('button', { name: /Send test/ })[0]
    );
    await expect(api.post).toHaveBeenCalledWith(
      '/notifications/push/phone/test'
    );
    await userEvent.click(canvas.getAllByRole('button', { name: /Remove/ })[0]);
    await expect(api.del).toHaveBeenCalledWith('/notifications/push/phone');
  },
};
/** @type {StoryObj<typeof BrowserPush>} */
export const TurnOnRefused = {
  ...scenario('refused'),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const button = await canvas.findByRole('button', {
      name: 'Turn on notifications',
    });
    await userEvent.click(button);
    await waitFor(() =>
      expect(toasts.value.at(-1)?.text).toMatch(/did not accept the test/)
    );
  },
};
/** @type {StoryObj<typeof BrowserPush>} */
export const Broken = {
  ...scenario('broken'),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await canvas.findByRole('button', { name: 'Turn on notifications' });
    await canvas.findByText(/Delivery to this browser failed/);
  },
};
/** @type {StoryObj<typeof BrowserPush>} */
export const StillOn = {
  ...scenario('stuck'),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await canvas.findByRole('button', { name: 'Turn off notifications' });
    await canvas.findByText(/still on/);
  },
};
/** @type {StoryObj<typeof BrowserPush>} */
export const SignedOutStillOn = {
  ...scenario('stuck'),
  globals: { viewport: { value: 'compact' } },
  render: () => html`<${LoginPage} />`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const button = await canvas.findByRole('button', {
      name: 'Stop notifications on this browser',
    });
    await userEvent.click(button);
    await waitFor(() => expect(toasts.value.at(-1)?.text).toMatch(/still on/));
    await expect(button).toBeVisible();
  },
};
/** Turn off while the server refuses the removal.
 * @param {string} message - The server's answer
 * @returns {StoryObj<typeof BrowserPush>['play']} Interaction */
const turnOff =
  message =>
  async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const button = await canvas.findByRole('button', {
      name: 'Turn off notifications',
    });
    api.del = fn(async () => {
      throw new Error(message);
    });
    await userEvent.click(button);
    await canvas.findByRole('button', { name: 'Turn on notifications' });
  };
/** @type {StoryObj<typeof BrowserPush>} */
export const TurnOffOffline = {
  ...scenario('on'),
  play: turnOff('Vespiary is not reachable.'),
};
/** @type {StoryObj<typeof BrowserPush>} */
export const RemovedElsewhere = {
  ...scenario('on'),
  play: turnOff('Browser not found.'),
};
/** @type {StoryObj<typeof BrowserPush>} */
export const TestRefused = {
  ...scenario('on'),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await canvas.findByText('Phone');
    api.post = fn(async () => ({ mine: true, sent: false }));
    await userEvent.click(
      canvas.getAllByRole('button', { name: /Send test/ })[0]
    );
    await waitFor(() =>
      expect(toasts.value.at(-1)?.text).toMatch(/did not accept the test/)
    );
  },
};
/** @type {StoryObj<typeof BrowserPush>} */
export const PromptDismissed = {
  ...scenario('off'),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const button = await canvas.findByRole('button', {
      name: 'Turn on notifications',
    });
    const { register } = navigator.serviceWorker;
    const reg = await navigator.serviceWorker.getRegistration();
    Object.assign(Object(reg?.pushManager), {
      subscribe: async () => {
        throw new DOMException('Registration failed', 'NotAllowedError');
      },
    });
    await userEvent.click(button);
    await waitFor(() =>
      expect(toasts.value.at(-1)?.text).toMatch(/choose Allow/)
    );
    // The stop fallback may have removed the worker, so it is registered again.
    await waitFor(() => expect(register).toHaveBeenCalledTimes(2));
  },
};
/** @type {StoryObj<typeof BrowserPush>} */
export const SignedOut = {
  ...scenario('login'),
  globals: { viewport: { value: 'compact' } },
  render: () => html`<${LoginPage} />`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const button = await canvas.findByText(
      'Stop notifications on this browser'
    );
    await expectInsideCards(canvasElement);
    await userEvent.click(button);
    await expect(api.post).not.toHaveBeenCalled();
    await expect(button).not.toBeInTheDocument();
  },
};
