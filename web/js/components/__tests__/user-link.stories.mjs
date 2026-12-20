import { expect, spyOn, waitFor } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { location } from '../../lib/router.mjs';
import { MessagingPage } from '../../pages/messaging.mjs';
import { IdentityChip, UserLink } from '../user-link.mjs';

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
  subcomponents: { IdentityChip },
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
      <${UserLink} personId=${person.id} via="discord:demo" />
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
    await expect(web).toHaveAccessibleDescription('approver · Passkey: Laptop');
    await expect(chat).toHaveAccessibleDescription(/approver · via Discord/);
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
  args: {
    name: person.name,
    personId: person.id,
    ip: '192.0.2.1',
    location: 'Berlin',
  },
  play: async ({ canvas }) => {
    await expect(canvas.getByText(person.name)).toBeVisible();
    await expect(canvas.queryByRole('link')).toBeNull();
    await expect(
      canvas.getByText(person.name).parentElement
    ).not.toHaveAccessibleDescription(/192|Berlin/);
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
    await expect(
      canvas.getAllByText(person.id, { selector: '.truncate' })
    ).toHaveLength(2);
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

/** @type {StoryObj<typeof UserLink>} */
export const NarrowActors = {
  render: () =>
    html`<div class="stack">
      ${[
        {
          personId: person.id,
          actor: 'passkey:Linux PC',
          via: 'web',
          ip: '192.0.2.1',
          location: 'Berlin',
        },
        { name: 'Sam Lee', actor: 'token:CI runner', via: 'token' },
        { actor: 'token:job j_example' },
        { actor: 'review-autopilot' },
        { name: 'Morgan', actor: 'cli', via: 'socket' },
        {
          name: 'Former member with a very long display name',
          personId: 'removed',
          via: 'web',
        },
        { actor: null },
      ].map(props => html`<div><${UserLink} ...${props} at=${0} /></div>`)}
    </div>`,
  play: async ({ canvas, canvasElement }) => {
    await canvas.findByRole('link', { name: person.name });
    const chips = canvasElement.querySelectorAll('.user-link');
    await expect(chips).toHaveLength(7);
    for (const chip of chips) {
      const label = /** @type {HTMLElement} */ (
        chip.querySelector('.truncate')
      );
      const tip = document.getElementById(
        chip.getAttribute('aria-describedby') ?? ''
      );
      await expect(tip?.textContent?.includes(label.innerText)).toBe(
        label.scrollWidth > label.clientWidth
      );
      await expect(chip.querySelectorAll('svg')).toHaveLength(
        label.innerText === 'Unknown person' ? 0 : 1
      );
    }
    await expect(chips[0]).toHaveAccessibleDescription(/192.0.2.1 · Berlin/);
    await expect(chips[1]).toHaveAccessibleDescription(
      /Token: CI runner · via API/
    );
  },
};
