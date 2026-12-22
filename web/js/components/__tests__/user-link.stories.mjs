import { expect, spyOn, userEvent, waitFor } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { ProfilePage } from '../../pages/profile.mjs';
import { ProfileIdentities } from '../people/identities.mjs';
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
  subcomponents: { IdentityChip, ProfileIdentities },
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
export const Historical = {
  args: { actor: 'local-model' },
  play: async ({ canvas }) => {
    await expect(canvas.getByText('local-model')).toBeVisible();
    await expect(canvas.queryByRole('link')).toBeNull();
  },
};

/** @type {StoryObj<typeof UserLink>} */
export const Person = {
  args: { personId: person.id, at: 1700000000000 },
  play: async ({ canvas }) => {
    const author = await canvas.findByRole('link', { name: person.name });
    await expect(author).toHaveAttribute('href', path);
    const copy = spyOn(navigator.clipboard, 'writeText').mockResolvedValue(
      undefined
    );
    try {
      await userEvent.click(
        canvas.getByRole('button', { name: 'Copy ISO timestamp' })
      );
      await expect(copy).toHaveBeenCalledWith('2023-11-14T22:13:20.000Z');
    } finally {
      copy.mockRestore();
    }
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

/** @type {StoryObj<typeof UserLink>} */
export const OwnProfile = {
  parameters: { rights: { admin: false, actions: [], projects: [] } },
  beforeEach: () => {
    const get = spyOn(api, 'get').mockResolvedValue({
      person: {
        ...person,
        id: 'person_story',
        name: 'Claudio',
        aliases: ['C'],
      },
      passkeys: [{ id: 'pk_1', label: 'Work laptop' }],
      sessions: [],
    });
    return () => get.mockRestore();
  },
  render: () => html`<${ProfilePage} />`,
  play: async ({ canvas }) => {
    await canvas.findByText('Also known as C.');
    await expect(canvas.getByText('approver')).toBeVisible();
    await expect(canvas.getByText('Work laptop')).toBeVisible();
    await expect(
      canvas.getByRole('tab', { name: 'Notifications' })
    ).toBeVisible();
    await expect(canvas.getByRole('tab', { name: 'Sessions' })).toBeVisible();
    await expect(
      canvas.queryByRole('button', { name: /Edit person/ })
    ).toBeNull();
    await expect(api.get).toHaveBeenCalledTimes(1);
    await expect(api.get).toHaveBeenCalledWith(
      '/auth/profile',
      expect.anything()
    );
  },
};
