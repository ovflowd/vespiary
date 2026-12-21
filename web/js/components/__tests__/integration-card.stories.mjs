import { expect, fn, spyOn, userEvent, waitFor, within } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import {
  connectedStatus,
  INTEGRATION_KINDS,
  INTEGRATION_STATUSES,
} from '../../lib/integration-kinds.mjs';
import { IntegrationItem } from '../../pages/integrations/card.mjs';
import { CardAction, CardActions } from '../card-actions.mjs';
import { EmptyIntegrationCard, IntegrationCard } from '../integration-card.mjs';
import { InlineCode } from '../markdown.mjs';
import { expectCardPadding } from './card-padding.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/**
 * The details and actions the Integrations page puts below the tags.
 *
 * @param {{ step?: 'pair' | 'setup' }} props - The step left
 * @returns The details and actions
 */
const Body = ({ step }) =>
  html`<p class="muted small">Used by project acme-web · checked 2 hours ago</p>
    <${CardActions}
      leading=${html`
        ${step === 'pair' ? html`<button type="button" class="small primary">Pair</button>` : null}
        ${step === 'setup' ? html`<a class="button small primary" href="#/integrations/files">Set up</a>` : null}
      `}
    >
      <${CardAction} label="Test" icon="check" onClick=${fn()} />
      <${CardAction} label="Manage" icon="settings" onClick=${fn()} />
    <//>`;

/** @type {Meta<typeof IntegrationCard>} */
export default {
  title: 'Layout/IntegrationCard',
  component: IntegrationCard,
  subcomponents: { EmptyIntegrationCard },
  args: {
    kind: 'github',
    group: 'git',
    name: 'acme',
    description: 'GitHub · github.com · token · default',
    tags: ['Git host'],
    status: INTEGRATION_STATUSES.ok,
  },
  render: args =>
    html`<div class="integration-grid">
      <${IntegrationCard} ...${args}><${Body} /><//>
    </div>`,
};

/** @type {StoryObj<typeof IntegrationCard>} */
export const Connected = {
  render: () => agent('ok'),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.queryByText('Sign in')).toBeNull();
    await expect(canvas.queryByText('Disconnect')).toBeNull();
    const manage = canvas.getByRole('button', { name: 'Manage' });
    for (const name of ['Test', 'Models']) {
      await expect(canvas.getByRole('button', { name }).offsetTop).toBe(
        manage.offsetTop
      );
    }
    await userEvent.click(manage);
    const opened = await canvas.findByRole('dialog');
    const dialog = within(opened);
    await expect(dialog.getByText('Disconnect')).toBeVisible();
    await userEvent.click(dialog.getByText('Sign in again'));
    await expect(onSignIn).toHaveBeenCalled();
  },
};

const onSignIn = fn();

/**
 * Render the live actions in the integrations grid.
 * @param {string} status - Account status
 * @returns The integration card
 */
const agent = status =>
  html`<div class="integration-grid">
    <${IntegrationItem}
      item=${{ name: 'Work', kind: 'codex', group: 'agent', status, signIn: true, removable: true, lastErrorClass: status === 'failing' ? 'auth' : null, detail: 'Codex CLI login', acceptance: { person: 'Owner', at: 1 } }}
      onSignIn=${onSignIn}
      onPair=${fn()}
      reload=${fn()}
    />
  </div>`;

/** @type {StoryObj<typeof IntegrationCard>} */
export const Failing = {
  render: () => agent('failing'),
  play: async ({ canvasElement }) => {
    await expect(
      within(canvasElement).getByRole('button', { name: 'Sign in' })
    ).toBeVisible();
  },
};

/** @type {StoryObj<typeof IntegrationCard>} */
export const NeedsLogin = {
  render: () => agent('untested'),
  play: Failing.play,
};

/**
 * A WhatsApp channel with no phone linked yet: a step left, not an error, so
 * its own tag and icon, and Pair right on the card.
 *
 * @type {StoryObj<typeof IntegrationCard>}
 */
export const NeedsPairing = {
  args: {
    kind: 'whatsapp',
    group: 'chat',
    name: 'Team',
    description: 'WhatsApp · no group yet · no phone linked yet',
    tags: ['Chat'],
    status: INTEGRATION_STATUSES.needs_pairing,
  },
  render: args =>
    html`<div class="integration-grid">
      <${IntegrationCard} ...${args}><${Body} step="pair" /><//>
    </div>`,
  play: async ({ canvasElement }) => {
    const card = within(canvasElement);
    await expect(card.getByText('Needs pairing')).toBeVisible();
    await expect(card.queryByText('Error')).toBeNull();
    await expect(card.getByRole('button', { name: 'Pair' })).toBeVisible();
  },
};

/**
 * An SFTP remote whose host key is not pinned yet: Set up before Manage,
 * and the command in its detail as code, not backticks.
 *
 * @type {StoryObj<typeof IntegrationCard>}
 */
export const NeedsSetup = {
  args: {
    kind: 'sftp',
    group: 'file',
    name: 'web',
    description: html`<${InlineCode}
      text="SFTP · deploy@files.example.com:22 · host key not pinned yet: \`vespiary integrations pin file:web\`"
    />`,
    tags: ['File remote'],
    status: INTEGRATION_STATUSES.needs_setup,
  },
  render: args =>
    html`<div class="integration-grid">
      <${IntegrationCard} ...${args}><${Body} step="setup" /><//>
    </div>`,
  play: async ({ canvasElement }) => {
    const code = canvasElement.querySelector('.integration-description code');
    await expect(code).toHaveTextContent('vespiary integrations pin file:web');
    await expect(canvasElement.textContent).not.toContain('`');
  },
};

/**
 * A group with nothing in it yet: one box in the same grid, with Connect.
 *
 * @type {StoryObj<typeof IntegrationCard>}
 */
export const EmptyGroup = {
  render: () =>
    html`<div class="integration-grid">
      <${EmptyIntegrationCard}
        group="git"
        text="No git accounts yet. Jobs use the daemon user’s own git credentials."
        label="Connect a git host"
        onConnect=${() => {}}
      />
    </div>`,
  play: async ({ canvasElement }) => {
    await expect(
      within(canvasElement).getByRole('button', { name: 'Connect a git host' })
    ).toBeVisible();
  },
};

/**
 * Every status, side by side in the page's grid.
 *
 * @type {StoryObj<typeof IntegrationCard>}
 */
export const AllStates = {
  render: () =>
    html`<div class="integration-grid">
      ${Object.entries(INTEGRATION_STATUSES).map(
        ([status, badge]) =>
          html`<${IntegrationCard}
            kind="telegram"
            group="chat"
            name=${`Team chat (${status})`}
            description="Telegram · group -1000000000001"
            tags=${['Chat']}
            status=${badge}
          >
            <${Body} />
          <//>`
      )}
    </div>`,
};

/**
 * Every kind as Add integration offers it: one button per card.
 *
 * @type {StoryObj<typeof IntegrationCard>}
 */
export const Picker = {
  render: () =>
    html`<div class="integration-grid picker">
      ${Object.entries(INTEGRATION_KINDS).map(
        ([kind, info], index) =>
          html`<${IntegrationCard}
            kind=${kind}
            group=${info.group}
            name=${info.label}
            description=${info.description}
            tags=${[info.tag]}
            status=${connectedStatus(index % 3)}
            onPick=${() => {}}
          />`
      )}
    </div>`,
};

/**
 * A kind when the integrations did not load: no count, so no status tag.
 *
 * @type {StoryObj<typeof IntegrationCard>}
 */
export const Uncounted = {
  args: {
    kind: 'smb',
    group: 'file',
    name: 'Samba share',
    description: 'A Windows or Samba file share',
    tags: ['File remote'],
    status: null,
    onPick: () => {},
  },
  render: args =>
    html`<div class="integration-grid picker">
      <${IntegrationCard} ...${args} />
    </div>`,
};

/**
 * A kind a newer server added: its group's icon and tag, no description.
 *
 * @type {StoryObj<typeof IntegrationCard>}
 */
export const UnknownKind = {
  args: {
    kind: 'matrix',
    group: 'chat',
    name: 'matrix',
    description: undefined,
    tags: ['Chat'],
    status: connectedStatus(0),
    onPick: () => {},
  },
  render: args =>
    html`<div class="integration-grid picker">
      <${IntegrationCard} ...${args} />
    </div>`,
};

/** @type {StoryObj<typeof IntegrationCard>} */
export const AllGroups = {
  globals: { viewport: { value: 'large' } },
  render: () =>
    html`<div class="integration-groups">
      ${[
        [
          'git',
          'Git hosts',
          'No git accounts yet. Jobs use the daemon user’s own git credentials.',
        ],
        ['file', 'File remotes', 'No file remotes yet.'],
        ['ci', 'CI', 'No CI connections yet.'],
      ].map(
        ([group, name, text]) =>
          html`<section class="stack integration-group">
            <h2>${name}</h2>
            <div class="integration-grid">
              <${EmptyIntegrationCard}
                group=${group}
                text=${text}
                label=${`Connect ${name}`}
                onConnect=${() => {}}
              />
            </div>
          </section>`
      )}
    </div>`,
  play: async ({ canvasElement }) => {
    const groups = canvasElement.querySelectorAll('.integration-group');
    await expect(groups).toHaveLength(3);
    const first = groups[0].getBoundingClientRect();
    const second = groups[1].getBoundingClientRect();
    await expect(second.left).toBeGreaterThan(first.left);
    await expect(second.top).toBe(first.top);

    const cards = canvasElement.querySelectorAll('.integration-card');
    await expect(cards).toHaveLength(3);
    for (const item of cards) {
      await expectCardPadding(item);
    }
    const card = cards[0].getBoundingClientRect();
    for (const group of groups) {
      const bounds = group.getBoundingClientRect();
      if (bounds.left <= first.left) {
        continue;
      }
      await expect(bounds.top).toBe(first.top);
      const adjacent = group
        .querySelector('.integration-card')
        ?.getBoundingClientRect();
      await expect(adjacent?.top).toBe(card.top);
      await expect(adjacent?.height).toBe(card.height);
    }
  },
};

/** @type {StoryObj<typeof IntegrationCard>} */
export const NarrowGroups = {
  globals: { viewport: { value: 'small' } },
  render: AllGroups.render,
  play: async ({ canvasElement }) => {
    const grid = canvasElement.querySelector('.integration-groups');
    const cards = canvasElement.querySelectorAll('.integration-card');
    await expect(cards).toHaveLength(3);
    const width = grid?.getBoundingClientRect().width;
    let bottom = 0;
    for (const card of cards) {
      await expectCardPadding(card);
      const rect = card.getBoundingClientRect();
      await expect(rect.width).toBe(width);
      await expect(rect.top).toBeGreaterThanOrEqual(bottom);
      bottom = rect.bottom;
    }
  },
};

/** @type {StoryObj<typeof IntegrationCard>} */
export const ResizeDuringEdit = {
  render: () => agent('failing'),
  beforeEach: () => {
    const get = spyOn(api, 'get').mockResolvedValue({
      version: 1,
      value: { codex: { preferredModels: ['gpt-5.5'] } },
      models: [],
    });
    const patch = spyOn(api, 'patch').mockResolvedValue({});
    return () => {
      get.mockRestore();
      patch.mockRestore();
    };
  },
  play: async ({ canvas }) => {
    const card = canvas.getByRole('article');
    for (const name of ['Models', 'Manage']) {
      card.style.width = '22rem';
      const trigger = await canvas.findByRole('button', { name });
      await userEvent.click(trigger);
      const dialog = await canvas.findByRole('dialog');
      const editor = within(dialog);
      if (name === 'Models') {
        await userEvent.click(editor.getByText('Remove 1'));
      }
      card.style.width = name === 'Models' ? '14rem' : '11rem';
      await waitFor(() => expect(trigger).not.toBeInTheDocument());
      await expect(dialog).toBeVisible();
      await expect(editor.queryByText('Remove 1')).toBeNull();
      card.style.width = '22rem';
      await waitFor(() =>
        expect(card.querySelector('.card-action-menu')).toBeNull()
      );
      await expect(dialog).toBeVisible();
      if (name === 'Models') {
        await userEvent.click(editor.getByText('Save'));
        await expect(api.patch).toHaveBeenCalledWith(
          '/settings/providers',
          { codex: { preferredModels: [] } },
          { headers: { 'if-match': '"1"' } }
        );
      } else {
        await userEvent.keyboard('{Escape}');
      }
    }
    card.style.removeProperty('width');
  },
};
