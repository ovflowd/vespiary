import { render } from 'preact';
import { expect, mocked, spyOn, waitFor, within } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { location } from '../../lib/router.mjs';
import { MessagingPage } from '../../pages/messaging.mjs';
import { ConfirmHost } from '../dialog.mjs';
import { Roles } from '../forms/person-roles.mjs';
import { RolePicker } from '../forms/role-picker.mjs';
import { PersonActions } from '../people/actions.mjs';
import { GitAccountList, PersonGit, PersonLinks } from '../people/git.mjs';
import { GroupList } from '../people/groups.mjs';
import { ProfileIdentities } from '../people/identities.mjs';
import { PersonLayout } from '../people/layout.mjs';
import { expectCardGaps, expectPagePadding, main } from './card-spacing.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const person = {
  id: 'person_story',
  name: 'Rae Kim',
  roles: ['owner'],
  identities: {},
  groups: [
    { group: 'owner', name: 'Owner', permissions: ['ask'], projects: null },
  ],
};

/** The roles of `GET /groups`, as far as the picker reads them. */
const GROUPS = [
  'Owner',
  'Admin',
  'Developer',
  'Write',
  'SRE',
  'Triage',
  'Read',
  'Ops',
].map(name => ({
  id: name === 'Ops' ? 'gr_ops' : name.toLowerCase(),
  name,
  builtIn: name !== 'Ops',
  permissions: name === 'SRE' ? ['ask', 'operate'] : ['ask'],
}));

/**
 * Answers every read of the page.
 *
 * @param {Record<string, unknown>} body - The people, channels, passkeys and
 * invites
 * @returns {(path: string) => Promise<any>} The `api.get` of the stories
 */
const answer = body => async path => {
  if (path === '/groups') {
    return { groups: GROUPS };
  }

  return path === '/projects'
    ? { projects: [{ id: 'p_web', name: 'web' }] }
    : body;
};

/** @type {Meta<typeof MessagingPage>} */
export default {
  title: 'Pages/People',
  component: MessagingPage,
  beforeEach:
    ({ canvasElement }) =>
    () => {
      // A detached directory would still correct the next story's page number.
      render(null, canvasElement);
    },
  subcomponents: {
    ProfileIdentities,
    PersonActions,
    PersonLayout,
    PersonGit,
    PersonLinks,
    GitAccountList,
    GroupList,
    Roles,
    RolePicker,
  },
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
  const get = spyOn(api, 'get').mockImplementation(
    answer({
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
    })
  );
  const post = spyOn(api, 'post').mockImplementation(async path =>
    path.endsWith('/link-code')
      ? { code: 'K7QM4WZD', expiresAt: Date.UTC(2027, 0, 1) }
      : { learned: 0 }
  );
  return () => {
    window.history.replaceState(window.history.state, '', url);
    location.value = previous;
    get.mockRestore();
    post.mockRestore();
  };
};

/**
 * An owner sees on each card of the list which Git accounts somebody linked,
 * as they do chat accounts.
 *
 * @type {StoryObj<typeof MessagingPage>}
 */
export const LinkedOnTheList = {
  beforeEach: () => {
    const previous = location.value;
    location.value = { path: '/people', query: new URLSearchParams() };
    const people = ['Rae Kim', 'Sam Ode'].map((name, index) => ({
      ...person,
      id: `person_${index}`,
      name,
      roles: ['member'],
      links: [
        { id: `gl_${index}`, host: 'github.com', login: `login${index}` },
      ],
    }));
    const get = spyOn(api, 'get').mockResolvedValue({
      people,
      channels: [],
      passkeys: [],
      invites: [],
    });
    return () => {
      location.value = previous;
      get.mockRestore();
    };
  },
  render: () => html`<${MessagingPage} />`,
  play: async ({ canvas, userEvent }) => {
    for (const [index, name] of ['Rae Kim', 'Sam Ode'].entries()) {
      const more = await canvas.findByRole('button', {
        name: `More about ${name}`,
      });
      await userEvent.click(more);
      const linked = await canvas.findByRole('region', {
        name: `Linked Git accounts of ${name}`,
      });
      await expect(linked).toHaveTextContent(`login${index}`);
    }
  },
};

/**
 * What an owner sees of the Git accounts somebody else connected.
 *
 * @type {StoryObj<typeof MessagingPage>}
 */
export const OwnGitAccounts = {
  beforeEach: () => {
    const previous = location.value;
    const other = {
      ...person,
      id: 'person_other',
      roles: ['member'],
      groups: [
        {
          group: 'triage',
          name: 'Triage',
          permissions: ['ask', 'request'],
          projects: null,
        },
      ],
    };
    location.value = {
      path: '/people',
      query: new URLSearchParams(`person=${other.id}`),
    };
    const get = spyOn(api, 'get').mockImplementation(async path =>
      path === `/people/${other.id}`
        ? {
            ...other,
            git: [
              { id: 'ga_1', host: 'github.com', login: 'raekim' },
              { id: 'ga_2', host: 'git.example.com', login: null },
            ],
          }
        : {
            people: [
              {
                ...other,
                links: [{ id: 'gl_1', host: 'gitlab.com', login: 'rae.kim' }],
              },
            ],
            channels: [{ platform: 'telegram' }],
            passkeys: [],
            invites: [],
          }
    );
    const del = spyOn(api, 'del').mockResolvedValue(null);
    return () => {
      location.value = previous;
      get.mockRestore();
      del.mockRestore();
    };
  },
  render: () => html`<${MessagingPage} /><${ConfirmHost} />`,
  play: async ({ canvas, userEvent }) => {
    const list = await canvas.findByRole('region', {
      name: 'Git accounts of Rae Kim',
    });
    await expect(list).toHaveTextContent('raekim');
    await userEvent.click(
      within(list).getByRole('button', {
        name: 'Remove the github.com account of Rae Kim',
      })
    );
    const dialog = await canvas.findByRole('alertdialog');
    await expect(dialog).toHaveTextContent('Only Rae Kim can connect it again');
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'Remove' })
    );
    await waitFor(() =>
      expect(api.del).toHaveBeenCalledWith('/people/person_other/git/ga_1')
    );
    const linked = await canvas.findByRole('region', {
      name: 'Linked Git accounts of Rae Kim',
    });
    await userEvent.click(
      within(linked).getByRole('button', {
        name: 'Remove the linked gitlab.com account of Rae Kim',
      })
    );
    const unlink = await canvas.findByRole('alertdialog');
    await expect(unlink).toHaveTextContent('Only Rae Kim can link it again');
    await userEvent.click(
      within(unlink).getByRole('button', { name: 'Remove' })
    );
    await waitFor(() =>
      expect(api.del).toHaveBeenCalledWith(
        '/people/person_other/git-links/gl_1'
      )
    );
    await userEvent.click(
      canvas.getByRole('button', { name: /^Remove person/ })
    );
    const removal = await canvas.findByRole('alertdialog');
    await expect(removal).toHaveTextContent(
      'deletes the Git accounts they connected'
    );
    await userEvent.click(
      within(removal).getByRole('button', { name: 'Cancel' })
    );
  },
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
    const more = canvas.getByRole('button', {
      name: `More about ${person.name}`,
    });
    await expect(
      canvas.queryByRole('button', { name: 'Link code' })
    ).toBeNull();
    await userEvent.click(more);
    await expect(
      canvas.getByRole('button', { name: 'Link code' })
    ).toBeVisible();
    await expect(
      canvas.getByRole('region', {
        name: `Dashboard passkeys for ${person.name}`,
      })
    ).toBeVisible();
    await expect(
      canvas.queryByRole('button', { name: /^Remove person/ })
    ).toBeNull();
    await expect(
      canvas.getByText('No chat channel is connected.')
    ).toBeVisible();
    await userEvent.keyboard('{Escape}');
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

/**
 * Changes the person in their dialog. Saving reads the session again, which
 * the stub ends, so a story saves once.
 *
 * @param {Parameters<NonNullable<StoryObj<typeof MessagingPage>['play']>>[0]} context - The story
 * @param {(dialog: ReturnType<typeof within>) => Promise<void>} change - What
 * to do in the dialog
 * @returns {Promise<any>} The body that was sent
 */
const edit = async ({ canvas, userEvent }, change) => {
  const button = await canvas.findByRole('button', {
    name: `Edit person ${person.name}`,
  });
  await userEvent.click(button);
  const dialog = await canvas.findByRole('dialog', {
    name: `Edit ${person.name}`,
  });
  const form = within(dialog);
  await change(form);
  await userEvent.click(form.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(api.patch).toHaveBeenCalledOnce());
  return mocked(api.patch).mock.calls[0]?.[1];
};

/**
 * Shows the person's page, where an edit is saved to nowhere.
 *
 * @returns {() => void} Restores the route and API
 */
const showEdited = () => {
  const restore = showPeople(`person=${person.id}`);
  const patch = spyOn(api, 'patch').mockResolvedValue(person);
  return () => {
    restore();
    patch.mockRestore();
  };
};

/** @type {StoryObj<typeof MessagingPage>} */
export const EditedName = {
  beforeEach: showEdited,
  render: Directory.render,
  play: async context => {
    const sent = await edit(context, form =>
      context.userEvent.type(form.getByLabelText(/^Name/), ' Jr')
    );
    await expect(sent.name).toBe(`${person.name} Jr`);
    // Sent back, the roles would replace groups this form does not show.
    await expect(sent).not.toHaveProperty('roles');
    await expect(sent).not.toHaveProperty('permissions');
  },
};

/** @type {StoryObj<typeof MessagingPage>} */
export const EditedRoles = {
  beforeEach: showEdited,
  render: Directory.render,
  play: async context => {
    const sent = await edit(context, async form => {
      const triage = await form.findByRole('checkbox', { name: /^Triage/ });
      await context.userEvent.click(triage);
    });
    await expect(sent.groups).toEqual([
      { group: 'owner', projects: null },
      { group: 'triage', projects: null },
    ]);
    await expect(sent).not.toHaveProperty('roles');
    await expect(sent).not.toHaveProperty('permissions');
  },
};

/** Reads everywhere, and works in one project. */
const inGroups = {
  ...person,
  roles: ['observer'],
  permissions: {
    actions: ['ask'],
    projects: null,
    chats: ['dm', 'group'],
    channels: null,
  },
  groups: [
    { group: 'read', name: 'Read', permissions: ['ask'], projects: null },
    {
      group: 'gr_ops',
      name: 'Ops',
      permissions: ['approve', 'queue'],
      projects: ['p_web'],
      projectNames: ['web'],
    },
  ],
};

/**
 * Shows the page of somebody in groups, where an edit is saved to nowhere.
 *
 * @param {any} member - The person
 * @returns {() => void} Restores the route and API
 */
const showInGroups = member => {
  const restore = showEdited();
  mocked(api.get).mockImplementation(
    answer({ people: [member], channels: [], passkeys: [], invites: [] })
  );
  return restore;
};

/** @type {StoryObj<typeof MessagingPage>} */
export const EditedChats = {
  beforeEach: () => showInGroups(inGroups),
  render: Directory.render,
  play: async context => {
    await context.canvas.findByText(
      'Can ask questions in every project; decide approvals and steer the queue for the project web.'
    );
    const sent = await edit(context, async form => {
      // Groups that say more than roles can take no list of their own.
      await expect(
        form.queryByRole('checkbox', { name: /^Set permissions/ })
      ).toBeNull();
      await context.userEvent.click(
        form.getByRole('checkbox', { name: /^Group chats/ })
      );
    });
    await expect(sent.permissions).toEqual({ chats: ['dm'], channels: null });
    await expect(sent).not.toHaveProperty('roles');
    await expect(sent).not.toHaveProperty('groups');
  },
};

/** Reads one project only. */
const limited = {
  ...inGroups,
  permissions: { ...inGroups.permissions, projects: ['p_web'] },
  groups: [
    {
      group: 'read',
      name: 'Read',
      permissions: ['ask'],
      projects: ['p_web'],
      projectNames: ['web'],
    },
  ],
};

/** @type {StoryObj<typeof MessagingPage>} */
export const RoleForLimitedPerson = {
  beforeEach: () => showInGroups(limited),
  render: Directory.render,
  play: async context => {
    const sent = await edit(context, async form => {
      const list = await form.findByRole('list', { name: 'Projects for Read' });
      const projects = within(list);
      await expect(projects.getByText('web')).toBeVisible();
      await expect(
        projects.getByRole('button', { name: 'Remove web' })
      ).toBeVisible();
      await context.userEvent.click(
        form.getByRole('checkbox', { name: /^Triage/ })
      );
    });
    await expect(sent.groups).toEqual([
      { group: 'read', projects: ['p_web'] },
      { group: 'triage', projects: null },
    ]);
    await expect(sent).not.toHaveProperty('roles');
    await expect(sent).not.toHaveProperty('permissions');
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
      canvas.queryByRole('button', { name: 'Manage groups' })
    ).toBeNull();
    await expect(
      canvas.queryByRole('button', { name: 'Invite person' })
    ).toBeNull();
    await expect(
      canvas.queryByRole('button', { name: 'Add person' })
    ).toBeNull();
  },
};

/**
 * Who manages every project and is no owner adds people and gives roles, and
 * changes nothing else of them.
 *
 * @type {StoryObj<typeof MessagingPage>}
 */
export const AdminDirectory = {
  parameters: {
    rights: {
      admin: false,
      actions: ['ask', 'request', 'approve', 'queue'],
      projects: null,
      groups: [
        {
          group: 'admin',
          permissions: ['ask', 'request', 'approve', 'queue', 'manage'],
          projects: null,
        },
      ],
    },
  },
  beforeEach: () => {
    const restore = showInGroups({
      ...limited,
      id: person.id,
      identities: undefined,
    });
    location.value = { path: '/people', query: new URLSearchParams() };
    const put = spyOn(api, 'put').mockResolvedValue({});
    return () => {
      restore();
      put.mockRestore();
    };
  },
  render: Directory.render,
  play: async ({ canvas, userEvent }) => {
    await canvas.findByRole('link', { name: person.name });
    await expect(
      canvas.queryByRole('button', { name: 'Manage groups' })
    ).toBeNull();
    await userEvent.click(
      canvas.getByRole('button', { name: `More about ${person.name}` })
    );
    await expect(
      canvas.queryByRole('region', { name: /Dashboard passkeys/ })
    ).toBeNull();
    const button = await canvas.findByRole('button', {
      name: `Edit person ${person.name}`,
    });
    await userEvent.click(button);
    const opened = await canvas.findByRole('dialog', {
      name: `Roles of ${person.name}`,
    });
    const dialog = within(opened);
    await expect(dialog.queryByLabelText(/^Name/)).toBeNull();
    const triage = await dialog.findByRole('checkbox', { name: /^Triage/ });
    await userEvent.click(triage);
    await userEvent.click(dialog.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(api.put).toHaveBeenCalledWith(`/people/${person.id}/groups`, {
        project: null,
        groups: ['triage'],
      })
    );
    await expect(
      canvas.queryByRole('button', { name: 'Invite person' })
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
    const shown = await canvas.findByRole('dialog');
    const dialog = within(shown);
    await expect(dialog.getByText('/link K7QM4WZD')).toBeVisible();
    // Rae is who is signed in.
    await expect(dialog.getByText(/^Send this/)).toBeVisible();
  },
};

/**
 * Somebody who can sign in links their own accounts: an owner only removes.
 *
 * @type {StoryObj<typeof MessagingPage>}
 */
export const LinkedByThemselves = {
  beforeEach: () => {
    const other = { ...person, id: 'person_other' };
    const restore = showPeople(`person=${other.id}`, ['telegram', 'discord']);
    mocked(api.get).mockImplementation(
      answer({
        people: [{ ...other, identities: { telegram: ['123'] } }],
        channels: [{ platform: 'telegram' }, { platform: 'discord' }],
        passkeys: [{ id: 'pk_1', label: 'Laptop', person: other }],
        invites: [],
      })
    );
    return restore;
  },
  render: Directory.render,
  play: async ({ canvas }) => {
    const note = await canvas.findByText(
      /^Only Rae Kim can link their chat accounts/
    );
    await expect(note).toBeVisible();
    await expect(
      canvas.getByRole('button', { name: 'Unlink Telegram ID 123' })
    ).toBeVisible();
    await expect(
      canvas.queryByRole('button', { name: /^Link (Discord|code)/ })
    ).toBeNull();
  },
};

/** @type {StoryObj<typeof MessagingPage>} */
export const EditPerson = {
  beforeEach: Profile.beforeEach,
  render: Directory.render,
  play: async ({ canvas, userEvent }) => {
    const patch = spyOn(api, 'patch').mockResolvedValue(person);
    const button = await canvas.findByRole('button', {
      name: `Edit person ${person.name}`,
    });
    await userEvent.click(button);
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
      'name',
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

/**
 * Serve snapshots so a write cannot silently change an earlier GET result.
 * @param {typeof GROUPS} initial - Starting groups
 * @returns {() => void} Restores the page and API
 */
const showGroups = initial => {
  const restore = showPeople('');
  const read = mocked(api.get).getMockImplementation();
  const groups = [...initial];
  mocked(api.get).mockImplementation(async path =>
    path === '/groups' ? { groups: [...groups] } : read?.(path)
  );
  mocked(api.post).mockImplementation(async (path, body) => {
    if (path !== '/groups') {
      return { learned: 0 };
    }
    const group = {
      id: `gr_${groups.length}`,
      builtIn: false,
      .../** @type {{name:string, permissions:string[]}} */ (body),
    };
    groups.push(group);
    return group;
  });
  const patch = spyOn(api, 'patch').mockImplementation(async (path, body) => {
    const index = groups.findIndex(group => path === `/groups/${group.id}`);
    groups[index] = { ...groups[index], .../** @type {object} */ (body) };
    return groups[index];
  });
  const del = spyOn(api, 'del').mockImplementation(async path => {
    const index = groups.findIndex(group => path === `/groups/${group.id}`);
    groups.splice(index, 1);
    return null;
  });
  return () => {
    restore();
    patch.mockRestore();
    del.mockRestore();
  };
};

/** @type {StoryObj<typeof MessagingPage>} */
export const Groups = {
  beforeEach: () => showGroups(GROUPS),
  render: () => html`<${MessagingPage} /><${ConfirmHost} />`,
  play: async ({ canvas, userEvent }) => {
    const manage = await canvas.findByRole('button', { name: 'Manage groups' });
    await userEvent.click(manage);
    await canvas.findByText('SRE');
    await expect(
      canvas.queryByRole('button', { name: /^(Edit|Delete) SRE$/ })
    ).toBeNull();
    await userEvent.click(canvas.getByRole('button', { name: 'New group' }));
    const create = within(canvas.getByRole('dialog'));
    await userEvent.type(create.getByRole('textbox'), 'Guests');
    await userEvent.click(create.getByRole('button', { name: 'Create' }));
    await waitFor(() =>
      expect(api.post).toHaveBeenCalledWith('/groups', {
        name: 'Guests',
        permissions: [],
      })
    );
    await userEvent.click(canvas.getByRole('button', { name: 'Copy SRE' }));
    const copy = within(canvas.getByRole('dialog'));
    await expect(copy.getByRole('checkbox', { name: 'Ask' })).toBeChecked();
    await userEvent.type(copy.getByRole('textbox'), 'Support');
    await userEvent.click(copy.getByRole('button', { name: 'Create' }));
    await waitFor(() =>
      expect(api.post).toHaveBeenCalledWith('/groups', {
        name: 'Support',
        permissions: ['ask'],
      })
    );
    await userEvent.click(canvas.getByRole('button', { name: 'Edit Ops' }));
    const editor = within(canvas.getByRole('dialog'));
    await userEvent.type(editor.getByRole('textbox'), ' team');
    await userEvent.click(editor.getByRole('checkbox', { name: 'Queue' }));
    await userEvent.click(editor.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(api.patch).toHaveBeenCalledWith('/groups/gr_ops', {
        name: 'Ops team',
        permissions: ['ask', 'queue'],
      })
    );
    await userEvent.click(
      canvas.getByRole('button', { name: 'Delete Ops team' })
    );
    const confirm = within(canvas.getByRole('alertdialog'));
    await userEvent.click(confirm.getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(api.del).toHaveBeenCalledWith('/groups/gr_ops'));
  },
};

/** @type {StoryObj<typeof MessagingPage>} */
export const CopyGroup = {
  beforeEach: Directory.beforeEach,
  render: Directory.render,
  play: async ({ canvas, userEvent }) => {
    const manage = await canvas.findByRole('button', { name: 'Manage groups' });
    await userEvent.click(manage);
    const copy = await canvas.findByRole('button', { name: 'Copy SRE' });
    await userEvent.click(copy);
    await userEvent.click(canvas.getByRole('checkbox', { name: 'Approve' }));
    await canvas.findByText(/approve server actions/);
  },
};

const revocations = [
  { name: 'Ops', permission: 'Approve' },
  { name: 'Support', permission: 'Request' },
];

/** @type {StoryObj<typeof MessagingPage>} */
export const GroupEditsAfterFailedRefresh = {
  beforeEach: () =>
    showGroups(
      revocations.map(({ name, permission }) => ({
        id: name.toLowerCase(),
        name,
        builtIn: false,
        permissions: ['ask', permission.toLowerCase()],
      }))
    ),
  render: Directory.render,
  play: async ({ canvas, userEvent }) => {
    const manage = await canvas.findByRole('button', { name: 'Manage groups' });
    await userEvent.click(manage);
    for (const { name, permission } of revocations) {
      const editGroup = await canvas.findByRole('button', {
        name: `Edit ${name}`,
      });
      await userEvent.click(editGroup);
      await userEvent.click(canvas.getByRole('checkbox', { name: permission }));
      mocked(api.get).mockRejectedValueOnce(new Error('Groups unavailable'));
      await userEvent.click(canvas.getByRole('button', { name: 'Save' }));
      await canvas.findByText('Groups unavailable');
      const path = `/groups/${name.toLowerCase()}`;
      await expect(api.patch).toHaveBeenLastCalledWith(path, {
        permissions: ['ask'],
      });

      await userEvent.click(editGroup);
      await userEvent.click(canvas.getByRole('checkbox', { name: 'Queue' }));
      await userEvent.click(canvas.getByRole('button', { name: 'Save' }));
      await waitFor(() =>
        expect(api.patch).toHaveBeenLastCalledWith(path, {
          permissions: ['ask', 'queue'],
        })
      );
    }
  },
};

/** @type {StoryObj<typeof MessagingPage>} */
export const GroupEditDuringSlowDelete = {
  beforeEach: () =>
    showGroups([
      { id: 'ops', name: 'Ops', builtIn: false, permissions: ['approve'] },
      { id: 'old', name: 'Old', builtIn: false, permissions: [] },
    ]),
  render: Groups.render,
  play: async ({ canvas, userEvent }) => {
    const manage = await canvas.findByRole('button', { name: 'Manage groups' });
    await userEvent.click(manage);
    const deleted = Promise.withResolvers();
    mocked(api.del).mockReturnValueOnce(deleted.promise);
    const remove = await canvas.findByRole('button', { name: 'Delete Old' });
    await userEvent.click(remove);
    const confirm = within(canvas.getByRole('alertdialog'));
    await userEvent.click(confirm.getByRole('button', { name: 'Delete' }));

    const change = canvas.getByRole('button', { name: 'Edit Ops' });
    await userEvent.click(change);
    await userEvent.click(canvas.getByRole('checkbox', { name: 'Approve' }));
    await userEvent.click(canvas.getByRole('button', { name: 'Save' }));
    await canvas.findByText('Read only', { selector: 'li:first-child *' });

    mocked(api.get).mockRejectedValueOnce(new Error('Groups unavailable'));
    deleted.resolve(null);
    await canvas.findByText('Groups unavailable');
    await userEvent.click(change);
    await expect(
      canvas.getByRole('checkbox', { name: 'Approve' })
    ).not.toBeChecked();
  },
};

const longName = 'Alexandra Montgomery-Wellington de la Cruz';
const description =
  'Coordinates releases across every project and helps new maintainers prepare their first deployment, from the initial review to the last check.';

/**
 * @param {number} count - People to show, including a member with many roles
 * @returns {() => void} Restores the page and API
 */
const directoryOf = count => {
  const restore = showPeople('rows=50');
  const names = [
    longName,
    'Jordan Lee',
    'Maya Patel',
    'Noah Reyes',
    'Sam Ode',
    'Alex Chen',
    'Riley Soto',
    'Avery Wood',
    'Taylor Park',
    'Casey Yu',
    'Morgan Wells',
  ];
  const people = names.slice(0, count).map((name, index) => ({
    ...inGroups,
    id: String(index),
    name,
    groups:
      index === 0
        ? GROUPS.slice(2).map(group => ({
            ...group,
            group: group.id,
            projects: null,
          }))
        : inGroups.groups.slice(0, (index % 2) + 1),
    description: index === 0 ? description : '',
    aliases: index === 10 ? ['Kit'] : [],
  }));
  mocked(api.get).mockImplementation(
    answer({ people, channels: [], passkeys: [], invites: [] })
  );
  return restore;
};

/** @type {StoryObj<typeof MessagingPage>} */
export const FewPeople = {
  beforeEach: () => directoryOf(2),
  render: Directory.render,
  decorators: [main],
  play: async ({ canvas }) => {
    await canvas.findByRole('link', { name: longName });
    await expect(
      canvas.queryByRole('navigation', { name: 'Pagination' })
    ).toBeNull();
  },
};

/** @type {StoryObj<typeof MessagingPage>} */
export const ManyPeople = {
  beforeEach: () => directoryOf(11),
  render: Directory.render,
  decorators: [main],
  play: async ({ canvas, canvasElement }) => {
    await canvas.findByText('1–9 of 11');
    const cards = [...canvasElement.querySelectorAll('.people-grid > article')];
    await expect(cards).toHaveLength(9);
    const boxes = cards.map(card => card.getBoundingClientRect());
    await expect(new Set(boxes.map(box => box.height)).size).toBe(1);
    const summary = cards[0].querySelector(':scope > p');
    if (!summary) {
      throw new Error('Missing description on the card');
    }
    const line = Number.parseFloat(getComputedStyle(summary).lineHeight);
    await expect(summary.clientHeight).toBeCloseTo(2 * line, 0);
    const columns = boxes.filter(box => box.top === boxes[0].top).length;
    await expect(columns).toBe(
      1 + Number(innerWidth >= 540) + Number(innerWidth >= 960)
    );
    await expect(canvas.queryByLabelText('Rows per page')).toBeNull();
    await expectCardGaps(cards, 6);
  },
};

/** @type {StoryObj<typeof MessagingPage>} */
export const SearchAcrossPages = {
  beforeEach: ManyPeople.beforeEach,
  render: Directory.render,
  play: async ({ canvas, userEvent }) => {
    const next = await canvas.findByRole('button', { name: 'Next' });
    await userEvent.click(next);
    await canvas.findByText('10–11 of 11');
    await expect(location.value.query.get('page')).toBe('2');
    const profile = canvas.getByRole('link', { name: 'Morgan Wells' });
    window.location.hash = profile.getAttribute('href') ?? '';
    const back = await canvas.findByRole('link', { name: 'All people' });
    window.location.hash = back.getAttribute('href') ?? '';
    await canvas.findByText('10–11 of 11');
    const search = canvas.getByRole('searchbox');
    await userEvent.type(search, 'Alexandra');
    await canvas.findByRole('link', { name: longName });
    await expect(location.value.query.has('page')).toBe(false);
    await userEvent.clear(search);
    await userEvent.type(search, 'Kit');
    await canvas.findByRole('link', { name: 'Morgan Wells' });
  },
};

/** @type {StoryObj<typeof MessagingPage>} */
export const PersonDetails = {
  beforeEach: FewPeople.beforeEach,
  render: Directory.render,
  play: async ({ canvas, userEvent }) => {
    const more = await canvas.findByRole('button', {
      name: `More about ${longName}`,
    });
    await userEvent.click(more);
    const panel = within(
      canvas.getByRole('group', { name: `More about ${longName}` })
    );
    await expect(panel.getByText(description)).toBeVisible();
    await expect(panel.getByText('Ops')).toBeVisible();
    await expect(
      panel.getByRole('button', { name: `Remove person ${longName}` })
    ).toBeVisible();
  },
};
