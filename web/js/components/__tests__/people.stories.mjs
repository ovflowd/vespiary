import { expect, spyOn, waitFor } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { location } from '../../lib/router.mjs';
import { MessagingPage } from '../../pages/messaging.mjs';
import { ProfileIdentities } from '../people/identities.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const person = {
  id: 'pe_01ma4x5v3pxxekvtdmf97q',
  name: 'Rae Kim',
  roles: ['approver'],
  identities: {},
};

/** @type {Meta<typeof MessagingPage>} */
export default {
  title: 'Pages/People',
  component: MessagingPage,
  subcomponents: { ProfileIdentities },
};

/**
 * Renders the directory or a deep link with the requested channels.
 *
 * @param {string} query - People page query
 * @param {string[]} platforms - Connected platforms
 * @returns {() => void} Restores the route and API
 */
const showPeople = (query, platforms = []) => {
  const previous = location.value;
  const url = window.location.href;
  location.value = { path: '/people', query: new URLSearchParams(query) };
  const people = query.startsWith('person=')
    ? Array.from({ length: 60 }, (_, i) => ({
        ...person,
        id: String(i),
        name: 'Another person',
      }))
    : [];
  const get = spyOn(api, 'get').mockResolvedValue({
    people: [
      ...people,
      platforms.length
        ? { ...person, identities: { telegram: ['123'] } }
        : person,
    ],
    channels: platforms.map(platform => ({ platform })),
    passkeys: [],
    invites: [],
  });
  const post = spyOn(api, 'post').mockResolvedValue({ learned: 0 });
  return () => {
    window.history.replaceState(window.history.state, '', url);
    location.value = previous;
    get.mockRestore();
    post.mockRestore();
  };
};

/** @type {StoryObj<typeof MessagingPage>} */
export const Directory = {
  beforeEach: () => showPeople(''),
  render: () => html`<${MessagingPage} />`,
  play: async ({ canvas, userEvent }) => {
    const profile = await canvas.findByRole('link', { name: person.name });
    await expect(profile).toHaveAttribute(
      'href',
      `#/people?person=${person.id}`
    );
    await expect(canvas.queryByText('Chat channels')).toBeNull();
    await expect(
      canvas.getByRole('button', { name: 'Invite person' })
    ).toBeVisible();
    const search = canvas.getByRole('searchbox');
    await userEvent.type(search, 'Morgan');
    await canvas.findByText('No matching people');
    await userEvent.clear(search);
    await canvas.findByRole('link', { name: person.name });
  },
};

/** @type {StoryObj<typeof MessagingPage>} */
export const LegacyChannels = {
  beforeEach: () => showPeople('tab=channels'),
  render: Directory.render,
  play: async () => {
    await waitFor(() => expect(location.value.path).toBe('/integrations/chat'));
  },
};

/** @type {StoryObj<typeof MessagingPage>} */
export const Profile = {
  beforeEach: () => showPeople(`person=${person.id}`),
  render: Directory.render,
  play: async ({ canvas }) => {
    const profile = await canvas.findByText(person.name);
    await expect(profile).toBeVisible();
    await expect(canvas.queryByText('Another person')).toBeNull();
    await expect(
      canvas.getByRole('link', { name: 'All people' })
    ).toHaveAttribute('href', '#/people');
    await expect(canvas.getByText('Chat identities')).toBeVisible();
    await expect(canvas.getByText(/No chat channel connected/)).toBeVisible();
    await expect(
      canvas.getByRole('link', { name: 'Connect a channel' })
    ).toHaveAttribute('href', '#/integrations/chat');
  },
};

/** @type {StoryObj<typeof MessagingPage>} */
export const ConnectedProfile = {
  beforeEach: () =>
    showPeople(`person=${person.id}`, [
      'telegram',
      'discord',
      'slack',
      'whatsapp',
      'web',
    ]),
  render: Directory.render,
  play: async ({ canvas, userEvent }) => {
    await canvas.findByText('Chat identities');
    await expect(
      canvas.getByRole('button', { name: 'Unlink Telegram ID 123' })
    ).toBeVisible();
    await expect(canvas.getByText(/Web chat · Rae Kim/)).toBeVisible();
    await expect(canvas.queryByText('Connect a channel')).toBeNull();
    await expect(
      canvas.getAllByRole('button', { name: /Add identity/ })
    ).toHaveLength(3);
    await userEvent.click(
      canvas.getByRole('button', { name: 'Add identity for Discord' })
    );
    await canvas.findByRole('dialog');
  },
};
