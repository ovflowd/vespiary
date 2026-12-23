import { expect, userEvent, within } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { AccountCard } from '../../pages/git/account-card.mjs';
import {
  AccountField,
  ProjectAccount,
  ProjectSource,
} from '../../pages/projects/project-git.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const DAY = 86_400_000;

const GITHUB = {
  id: 'ga_1',
  label: 'work',
  host: 'github.com',
  hostType: 'github',
  method: 'oauth',
  username: null,
  isDefault: true,
  expiresAt: Date.now() + 8 * DAY,
  lastCheck: {
    status: 'ok',
    at: Date.now() - DAY,
    detail: 'as ovflowd, 3/3 repositories reachable',
    login: 'ovflowd',
  },
};

const FORGE = {
  id: 'ga_2',
  label: 'forge',
  host: 'git.example.org',
  hostType: 'gitea',
  method: 'ssh',
  username: 'deploy',
  isDefault: false,
  expiresAt: null,
  lastCheck: null,
};

const PROJECTS = [
  {
    id: 'p1',
    name: 'vespiary',
    sourceKind: 'git',
    source: 'https://github.com/ovflowd/vespiary.git',
    icon: 'github',
    row: {
      repo: { host: 'github.com' },
      accountId: 'ga_1',
      accountFrom: 'host-default',
    },
  },
  {
    id: 'p2',
    name: 'site',
    sourceKind: 'git',
    source: 'git@git.example.org:team/site.git',
    icon: 'gitea',
    row: {
      repo: { host: 'git.example.org' },
      accountId: 'ga_2',
      accountFrom: 'mapping',
    },
  },
  {
    id: 'p3',
    name: 'reports',
    sourceKind: 'sftp',
    source: 'reports/2026',
    icon: 'sftp',
    remote: { host: 'nas.lan', share: null },
    row: { repo: null, accountId: null, accountFrom: null },
  },
];

/** @type {Meta<typeof ProjectSource>} */
export default {
  title: 'Pages/ProjectGit',
  component: ProjectSource,
  subcomponents: { ProjectAccount, AccountCard },
  render: () =>
    html`<div class="card flush table-wrap">
      <table>
        <caption class="sr-only">
          Projects
        </caption>
        <thead>
          <tr>
            <th scope="col">Name</th>
            <th scope="col">Source</th>
            <th scope="col">Account</th>
          </tr>
        </thead>
        <tbody>
          ${PROJECTS.map(
            project =>
              html`<tr>
                <th scope="row">${project.name}</th>
                <td class="small">
                  <${ProjectSource}
                    project=${project}
                    icon=${project.icon}
                    remote=${project.remote}
                  />
                </td>
                <td class="small">
                  <${ProjectAccount}
                    row=${project.row}
                    accounts=${[GITHUB, FORGE]}
                  />
                </td>
              </tr>`
          )}
        </tbody>
      </table>
    </div>`,
};

/**
 * A repository shows as `owner/repo`, linking to its page, with the clone
 * URL to copy; the account says whether it is the host's default.
 *
 * @type {StoryObj<typeof ProjectSource>}
 */
export const Table = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(
      canvas.getByRole('link', { name: 'ovflowd/vespiary' })
    ).toHaveAttribute('href', 'https://github.com/ovflowd/vespiary');
    await expect(
      canvas.getByRole('link', { name: 'team/site' })
    ).toHaveAttribute('href', 'https://git.example.org/team/site');
    await expect(canvas.getByText('Default for github.com')).toBeVisible();
    await expect(canvas.getByText('nas.lan:reports/2026')).toBeVisible();
    await expect(
      canvas.getByRole('button', { name: 'Copy the clone URL of site' })
    ).toBeVisible();
  },
};

/**
 * Git accounts as cards: who each signs in as, its host and whether it is
 * that host's default.
 *
 * @type {StoryObj<typeof ProjectSource>}
 */
export const AccountCards = {
  render: () =>
    html`<div class="grid wide">
      ${[GITHUB, FORGE].map(
        account =>
          html`<${AccountCard}
            account=${account}
            onTest=${async () => {}}
            onRemove=${async () => {}}
          />`
      )}
    </div>`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText('@ovflowd')).toBeVisible();
    await expect(canvas.getByText('@deploy')).toBeVisible();
    await expect(canvas.getByText('Default for github.com')).toBeVisible();
    await userEvent.click(
      canvas.getByRole('button', { name: 'More actions for forge' })
    );
    await expect(canvas.getByRole('button', { name: 'Remove' })).toBeVisible();
  },
};

/**
 * The Git account field follows the URL as typed: moved to another host, it
 * offers that host's accounts, and an account of the old host falls back to
 * the default.
 *
 * @type {StoryObj<typeof ProjectSource>}
 */
export const GitAccountField = {
  render: () =>
    html`<${AccountField}
      source="git@git.example.org:team/site.git"
      accounts=${[GITHUB, FORGE]}
      value="ga_1"
      onChange=${() => {}}
    />`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const field = canvas.getByRole('combobox', { name: 'Git account' });
    await expect(field).toHaveValue('');
    await expect(
      within(field)
        .getAllByRole('option')
        .map(option => option.textContent)
    ).toEqual(['Default for git.example.org (none yet)', 'forge']);
  },
};
