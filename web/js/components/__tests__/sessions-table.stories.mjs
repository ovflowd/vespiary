import { expect, fn, spyOn } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { PersonPasskeys } from '../people/passkeys.mjs';
import { PasskeyDetails, SessionsTable } from '../sessions-table.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/** @type {Meta<typeof SessionsTable>} */
export default {
  title: 'Data/SessionsTable',
  component: SessionsTable,
  subcomponents: { PasskeyDetails, PersonPasskeys },
  args: { onRevoke: fn() },
  beforeEach: () => {
    const get = spyOn(api, 'get').mockResolvedValue({
      people: [{ ...person, roles: ['owner'] }],
    });
    return () => get.mockRestore();
  },
};

const now = Date.now();
const person = { id: 'pe_01ma4psmfprhdfstpmh2yd', name: 'Alex Kim' };
const laptop = {
  id: 'credential-with-a-long-identifier',
  label: 'Linux PC',
  transports: ['internal'],
  createdAt: now - 86400000,
  lastUsedAt: now - 600000,
};
const phone = { ...laptop, id: 'mobile', label: 'iPhone' };
const key = {
  ...laptop,
  id: 'hardware',
  label: 'Office backup',
  transports: ['usb'],
};
const session = {
  id: 'session-hash',
  person,
  label: laptop.label,
  credentialId: laptop.id,
  ip: '192.0.2.1',
  userAgent: 'Mozilla/5.0 (X11; Linux x86_64) Gecko/20100101 Firefox/130.0',
  lastSeenAt: now - 60000,
  expiresAt: now + 86400000,
};
const current = { ...session, current: true };
const hardware = {
  ...session,
  id: 'other',
  label: key.label,
  credentialId: key.id,
};

/** @type {StoryObj<typeof SessionsTable>} */
export const OnePasskey = {
  args: { sessions: [session], passkeys: [laptop] },
  play: async ({ canvas, canvasElement }) => {
    await expect(canvas.getByText('Firefox on Linux')).toBeVisible();
    await expect(canvas.getByText(laptop.label)).toBeVisible();
    await expect(canvas.queryByRole('button', { name: /Copy/ })).toBeNull();
    for (const hidden of [
      session.id,
      person.id,
      laptop.id,
      session.userAgent,
    ]) {
      await expect(canvasElement.innerText).not.toContain(hidden);
    }
    // The browser's own text is all a tooltip adds.
    for (const hidden of [session.id, person.id, laptop.id]) {
      await expect(canvasElement.textContent).not.toContain(hidden);
    }
    await expect(
      canvasElement.querySelectorAll('time[aria-describedby]')
    ).toHaveLength(2);
  },
};

/** @type {StoryObj<typeof SessionsTable>} */
export const Several = {
  args: {
    sessions: [
      current,
      hardware,
      {
        ...session,
        id: 'third',
        credentialId: phone.id,
        label: phone.label,
        person: { id: 'another', name: 'Avery Singh' },
        userAgent:
          'Mozilla/5.0 (iPhone; CPU iPhone OS like Mac OS X) Version/17 Mobile Safari/605.1',
      },
    ],
    passkeys: [laptop, key, phone],
  },
  play: async ({ canvas }) => {
    await expect(canvas.getAllByText('This browser')).toHaveLength(1);
    await expect(canvas.getByText('Safari on iOS')).toBeVisible();
  },
};

/** @type {StoryObj<typeof SessionsTable>} */
export const CurrentBrowser = {
  args: { sessions: [current], passkeys: [laptop] },
  play: async ({ canvas }) => {
    await expect(
      canvas.getByRole('button', { name: 'Sign out' })
    ).toBeVisible();
  },
};

/** @type {StoryObj<typeof SessionsTable>} */
export const NoBrowser = {
  args: {
    sessions: [{ ...session, userAgent: null, ip: null }],
    passkeys: [laptop],
  },
  play: async ({ canvasElement }) => {
    await expect(
      canvasElement.querySelector('[data-label="Browser"]')
    ).toHaveTextContent(/^Unknown browser$/);
  },
};

/** @type {StoryObj<typeof SessionsTable>} */
export const SecurityKey = {
  args: { sessions: [hardware], passkeys: [key] },
};

/** @type {StoryObj<typeof SessionsTable>} */
export const SmallScreen = {
  globals: { viewport: { value: 'small', isRotated: false } },
  args: {
    sessions: [{ ...current, ip: '2001:db8:1234:abcd:1234:abcd:1234:abcd' }],
    passkeys: [
      {
        ...laptop,
        label: 'ExtraordinarilyLongUnbrokenDeviceNicknameForTheOffice',
      },
    ],
  },
  play: async ({ canvas }) => {
    const table = canvas.getByRole('table');
    await expect(table.scrollWidth).toBeLessThanOrEqual(table.clientWidth);
  },
};

/** @type {StoryObj<typeof SessionsTable>} */
export const ManagePasskeys = {
  render: () =>
    html`<${PersonPasskeys}
      person=${person}
      me=${false}
      access=${{ passkeys: [{ ...laptop, current: true }, key], invites: [] }}
      onEdit=${fn()}
      onInvite=${fn()}
      reload=${fn()}
    />`,
  play: async ({ canvas }) => {
    await expect(
      canvas.getByRole('button', { name: 'Rename or move passkey Linux PC' })
    ).toBeVisible();
    await expect(
      canvas.getByRole('button', { name: 'Copy credential ID for Linux PC' })
    ).toBeVisible();
    const name = canvas.getByText('Linux PC').getBoundingClientRect();
    const badge = canvas.getByText('This browser').getBoundingClientRect();
    await expect(
      Math.abs(name.top + name.height / 2 - badge.top - badge.height / 2)
    ).toBeLessThanOrEqual(2);
    await expect(
      canvas.getByRole('button', { name: 'Remove passkey Office backup' })
    ).toBeVisible();
  },
};
