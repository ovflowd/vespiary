import { expect, spyOn, waitFor } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { location } from '../../lib/router.mjs';
import { MessagingPage } from '../../pages/messaging.mjs';
import { UserLink } from '../user-link.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const person = {
  id: 'pe_01ma4x5v3pxxekvtdmf97q',
  name: 'Rae Kim',
  roles: ['approver'],
  identities: {},
};
const path = `#/people?person=${person.id}`;

/** @type {Meta<typeof UserLink>} */
export default {
  title: 'Data/UserLink',
  component: UserLink,
  beforeEach: () => {
    const get = spyOn(api, 'get').mockResolvedValue({ people: [person] });
    return () => get.mockRestore();
  },
};

/** @type {StoryObj<typeof UserLink>} */
export const Linked = {
  render: () =>
    html`<p>
      <${UserLink} personId=${person.id} actor="passkey:Laptop" />
      approved a request from
      <${UserLink} actor=${`person:${person.id}`} via="discord:demo" />
    </p>`,
  play: async ({ canvas }) => {
    await waitFor(() =>
      expect(canvas.getAllByRole('link', { name: person.name })).toHaveLength(2)
    );
    const [web, chat] = canvas.getAllByRole('link');
    await expect(api.get).toHaveBeenCalledTimes(1);
    await expect(web).toHaveAttribute('href', path);
    await expect(web).toHaveTextContent('RK');
    web.focus();
    await expect(web).toHaveAccessibleDescription(
      'Rae Kim · approver · Passkey: Laptop'
    );
    await expect(chat).toHaveAccessibleDescription(/approver · Chat · Discord/);
  },
};

/** @type {StoryObj<typeof UserLink>} */
export const Removed = {
  args: { name: person.name, personId: 'pe_01ma4x5v3pxxekvtdmf97r' },
  play: async ({ canvas }) => {
    await waitFor(() => expect(api.get).toHaveBeenCalledTimes(1));
    await expect(canvas.getByText(person.name)).toBeVisible();
    await expect(canvas.queryByRole('link')).toBeNull();
  },
};

/** @type {StoryObj<typeof UserLink>} */
export const Restricted = {
  parameters: { rights: { admin: false, actions: [], projects: [] } },
  args: { name: person.name, personId: person.id },
  play: async ({ canvas }) => {
    await expect(canvas.getByText(person.name)).toBeVisible();
    await expect(canvas.queryByRole('link')).toBeNull();
    await expect(api.get).not.toHaveBeenCalled();
  },
};

/** @type {StoryObj<typeof UserLink>} */
export const Labels = {
  render: () =>
    html`<p><${UserLink} actor=${`token:${person.id}`} /></p>
      <p><${UserLink} actor=${`passkey:${person.id}`} /></p>
      <p><${UserLink} name=${person.name} /></p>
      <p><${UserLink} actor="token:service" personId=${person.id} /></p>`,
  play: async ({ canvas }) => {
    await expect(canvas.getByText(`token:${person.id}`)).toBeVisible();
    await expect(canvas.queryByRole('link')).toBeNull();
    await expect(api.get).not.toHaveBeenCalled();
  },
};

/** @type {StoryObj<typeof UserLink>} */
export const Unavailable = {
  beforeEach: () => {
    const get = spyOn(api, 'get').mockRejectedValue(new Error('Unavailable'));
    return () => get.mockRestore();
  },
  args: { name: person.name, personId: person.id },
  play: Removed.play,
};

/** @type {StoryObj<typeof UserLink>} */
export const Profile = {
  beforeEach: () => {
    const previous = location.value;
    location.value = {
      path: '/people',
      query: new URLSearchParams({ person: person.id }),
    };
    const people = Array.from({ length: 60 }, (_, i) => ({
      ...person,
      id: String(i),
      name: 'Another person',
    }));
    const get = spyOn(api, 'get').mockResolvedValue({
      people: [...people, person],
      channels: [],
      passkeys: [],
      invites: [],
    });
    const post = spyOn(api, 'post').mockResolvedValue({ learned: 0 });
    return () => {
      location.value = previous;
      get.mockRestore();
      post.mockRestore();
    };
  },
  render: () => html`<${MessagingPage} />`,
  play: async ({ canvas }) => {
    const profile = await canvas.findByText(person.name);
    await expect(profile).toBeVisible();
    await expect(canvas.queryByText('Another person')).toBeNull();
    await expect(
      canvas.getByRole('link', { name: 'All people' })
    ).toHaveAttribute('href', '#/people');
  },
};

/** @type {StoryObj<typeof UserLink>} */
export const Historical = {
  args: { actor: 'local-model' },
  play: async ({ canvas }) => {
    await expect(canvas.getByText('local-model')).toBeVisible();
    await expect(canvas.queryByRole('link')).toBeNull();
  },
};

/** @type {StoryObj<typeof UserLink>} */
export const Person = {
  args: { personId: person.id },
  play: async ({ canvas }) => {
    const author = await canvas.findByRole('link', { name: person.name });
    await expect(author).toHaveAttribute('href', path);
  },
};
