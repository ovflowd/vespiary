import { expect, fn, userEvent, within } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { LoginPage } from '../../pages/auth.mjs';
import { BrowserPush } from '../../pages/profile/push.mjs';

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
    beforeEach: () => {
      const { get, post, del } = api;
      const previous = localStorage.getItem('vespiary.push');
      const on = state === 'on' || state === 'login' || state === 'unknown';
      if (on || state === 'stopped') {
        localStorage.setItem('vespiary.push', 'phone');
      } else {
        localStorage.removeItem('vespiary.push');
      }
      const sub = {
        endpoint: 'https://example.invalid/fake',
        unsubscribe: fn(async () => true),
        toJSON: () => ({ keys: {} }),
      };
      let subscribed = on;
      const reg = {
        active: { state: 'activated' },
        scope: new URL('/push/', location.href).href,
        getNotifications: async () => [],
        pushManager: {
          getSubscription: async () => (subscribed ? sub : null),
          subscribe: async () => sub,
        },
      };
      const restore = [
        [
          navigator,
          'serviceWorker',
          { register: async () => reg, getRegistration: async () => reg },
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
          return { id: 'phone' };
        }
        if (state === 'unknown') {
          throw new Error('Offline');
        }
        return { mine: true };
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
export const SignedOut = {
  ...scenario('login'),
  render: () => html`<${LoginPage} />`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const button = await canvas.findByText(
      'Stop notifications on this browser'
    );
    await userEvent.click(button);
    await expect(api.post).not.toHaveBeenCalled();
    await expect(button).not.toBeInTheDocument();
  },
};
