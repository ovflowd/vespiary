import { expect, spyOn, waitFor, within } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { location } from '../../lib/router.mjs';
import { MessagingPage } from '../../pages/messaging.mjs';
import { ProfileIdentities } from '../people/identities.mjs';
import { expectCardGaps, expectPagePadding, main } from './card-spacing.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const person = {
  id: 'person_story',
  name: 'Rae Kim',
  roles: ['owner'],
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
 * @param {number} count - Additional people in the directory
 * @returns {() => void} Restores the route and API
 */
const showPeople = (query, platforms = [], count = 0) => {
  const previous = location.value;
  const url = window.location.href;
  location.value = { path: '/people', query: new URLSearchParams(query) };
  const people = Array.from(
    { length: query.startsWith('person=') ? 60 : count },
    (_, i) => ({ ...person, id: String(i), name: `Another person ${i}` })
  );
  const get = spyOn(api, 'get').mockResolvedValue({
    people: [
      ...people,
      platforms.length
        ? { ...person, identities: { telegram: ['123'] } }
        : person,
    ],
    channels: platforms.map(platform => ({ platform })),
    passkeys: [],
    invites: [
      { person, idHash: 'invite_story', expiresAt: Date.UTC(2027, 0, 1) },
    ],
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
  name: 'Owner directory',
  beforeEach: () => showPeople(''),
  render: () => html`<${MessagingPage} />`,
  play: async ({ canvas, userEvent }) => {
    const profile = await canvas.findByRole('link', { name: person.name });
    await expect(profile).toHaveAttribute(
      'href',
      `#/people?person=${person.id}`
    );
    await expect(canvas.queryByText('Chat channels')).toBeNull();
    // The profile says the same, with the link to change it.
    await expect(
      canvas.getByText('No chat channel is connected.')
    ).toBeVisible();
    const header = within(canvas.getByRole('banner'));
    const invite = header.getByRole('button', { name: 'Invite person' });
    const add = header.getByRole('button', { name: 'Add person' });
    await expect(invite).toHaveClass('primary');
    await expect(add).toBeVisible();
    await expect(canvas.getAllByRole('button', { name: 'Add person' })).toEqual(
      [add]
    );
    await expect(invite.parentElement).toBe(add.parentElement);
    await expect(invite.getBoundingClientRect().height).toBe(
      add.getBoundingClientRect().height
    );
    await expect(invite.getBoundingClientRect().top).toBe(
      add.getBoundingClientRect().top
    );
    await expect(header.getByText(/sign-in link/)).toBeVisible();
    await userEvent.click(invite);
    const inviteDialog = await canvas.findByRole('dialog', {
      name: 'Invite a person',
    });
    await expect(
      within(inviteDialog).getByRole('checkbox', { name: 'Observer' })
    ).toHaveAccessibleDescription('Can read the dashboard and ask questions.');
    await userEvent.click(
      within(inviteDialog).getByRole('button', { name: 'Cancel' })
    );
    await userEvent.click(add);
    const addDialog = await canvas.findByRole('dialog', {
      name: 'Add a person',
    });
    await userEvent.click(
      within(addDialog).getByRole('button', { name: 'Cancel' })
    );
    const search = canvas.getByRole('searchbox');
    await userEvent.type(search, 'Morgan');
    await canvas.findByText('No matching people');
    await userEvent.click(
      canvas.getByRole('button', { name: 'Reset filters' })
    );
    await canvas.findByRole('link', { name: person.name });
  },
};

/** @type {StoryObj<typeof MessagingPage>} */
export const MemberDirectory = {
  parameters: { rights: { admin: false, actions: ['ask'], projects: null } },
  beforeEach: Directory.beforeEach,
  render: Directory.render,
  play: async ({ canvas }) => {
    await canvas.findByRole('link', { name: person.name });
    await expect(
      canvas.queryByRole('button', { name: 'Invite person' })
    ).toBeNull();
    await expect(
      canvas.queryByRole('button', { name: 'Add person' })
    ).toBeNull();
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
    await expect(canvas.queryByText(/Another person/)).toBeNull();
    await expect(
      canvas.getByRole('link', { name: 'All people' })
    ).toHaveAttribute('href', '#/people');
    await expect(canvas.getByText('Chat accounts')).toBeVisible();
    await expect(
      canvas.getByText(/No chat channel is connected/)
    ).toBeVisible();
    await expect(
      canvas.getByRole('link', { name: 'Connect a channel' })
    ).toHaveAttribute('href', '#/integrations/chat');
    const section = within(
      canvas.getByRole('region', {
        name: `Dashboard passkeys for ${person.name}`,
      })
    );
    const register = section.getByRole('button', {
      name: 'Add a passkey here',
    });
    const invite = section.getByRole('button', {
      name: `Invite ${person.name} to add a passkey`,
    });
    await expect(register).toBeVisible();
    await expect(invite).toBeVisible();
    const list = await section.findByRole('list');
    await expect(invite.getBoundingClientRect().bottom).toBeLessThanOrEqual(
      list.getBoundingClientRect().top
    );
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
    await canvas.findByText('Chat accounts');
    await expect(
      canvas.getByRole('button', { name: 'Unlink Telegram ID 123' })
    ).toBeVisible();
    await expect(canvas.getByText('Dashboard chat')).toBeVisible();
    await expect(canvas.queryByText('Connect a channel')).toBeNull();
    await expect(
      canvas.getAllByRole('button', { name: /^Link (?!code)/ })
    ).toHaveLength(3);
    await userEvent.click(canvas.getByRole('button', { name: 'Link Discord' }));
    await canvas.findByRole('dialog');
  },
};

/** @type {StoryObj<typeof MessagingPage>} */
export const EditPerson = {
  beforeEach: Profile.beforeEach,
  render: Directory.render,
  play: async ({ canvas, userEvent }) => {
    const patch = spyOn(api, 'patch').mockResolvedValue(person);
    const edit = await canvas.findByRole('button', {
      name: `Edit person ${person.name}`,
    });
    await userEvent.click(edit);
    const shown = await canvas.findByRole('dialog');
    const dialog = within(shown);
    await userEvent.type(dialog.getByLabelText(/^Name/), ' Jr');
    await userEvent.click(dialog.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(patch).toHaveBeenCalledOnce());
    const [path, body] = patch.mock.calls[0];
    await expect(path).toBe(`/people/${person.id}`);
    await expect(Object.keys(/** @type {object} */ (body)).toSorted()).toEqual([
      'aliases',
      'description',
      'identities',
      'name',
      'roles',
    ]);
    patch.mockRestore();
  },
};

/** @type {StoryObj<typeof MessagingPage>} */
export const CardSpacing = {
  beforeEach: () => showPeople('', [], 4),
  decorators: [main],
  render: Directory.render,
  play: async ({ canvas, canvasElement }) => {
    await canvas.findByRole('link', { name: person.name });
    const cards = [...canvasElement.querySelectorAll('.grid > .card')];
    await expect(cards).toHaveLength(5);
    await expectCardGaps(cards, 1);
    await expectPagePadding(cards[4]);
  },
};
