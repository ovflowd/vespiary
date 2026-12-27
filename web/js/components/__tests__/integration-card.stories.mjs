import { expect, fn, spyOn, userEvent, within } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import {
  connectedStatus,
  INTEGRATION_KINDS,
  INTEGRATION_STATUSES,
} from '../../lib/integration-kinds.mjs';
import { IntegrationItem } from '../../pages/integrations/card.mjs';
import { IntegrationsList } from '../../pages/integrations/overview.mjs';
import { AgentDefault, AgentModels } from '../agent-default.mjs';
import { CardAction, CardActions } from '../card-actions.mjs';
import { ConfirmHost } from '../dialog.mjs';
import { EmptyIntegrationCard, IntegrationCard } from '../integration-card.mjs';
import { modelSetting } from '../model-settings.mjs';
import { expectCardPadding } from './card-padding.mjs';

/** @import { VNode } from 'preact' */
/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/**
 * The details and actions the Integrations page puts below the tags.
 *
 * @param {{ step?: 'pair' }} props - The step left
 * @returns {VNode} The details and actions
 */
const Body = ({ step }) =>
  html`<p class="muted small">Used by project acme-web · checked 2 hours ago</p>
    <${CardActions}
      leading=${step === 'pair' ? html`<button type="button" class="small">Pair</button>` : null}
    >
      <${CardAction} label="Test" icon="check" onClick=${fn()} />
    <//>`;

/** @type {Meta<typeof IntegrationCard>} */
export default {
  title: 'Layout/IntegrationCard',
  component: IntegrationCard,
  subcomponents: { AgentDefault, AgentModels, EmptyIntegrationCard },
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
  beforeEach: () => defaultFixture(),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.queryByText('Sign in')).toBeNull();
    await expect(canvas.queryByText('Open Agents')).toBeNull();
    const renew = canvas.getByRole('button', { name: 'Sign in again' });
    await expect(renew).not.toHaveClass('primary');
    await userEvent.click(renew);
    await expect(onSignIn).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Work' })
    );
    const remove = canvas.getByRole('button', { name: 'Disconnect Work' });
    await expect(remove.closest('.card-action-remove')).toBeTruthy();
    for (const name of [
      'Models for OpenAI Codex',
      'Account settings for Work',
      'Provider settings for all OpenAI Codex accounts',
      'Disable Work',
      'Open Work',
      'Test Work',
    ]) {
      await expect(canvas.getByRole('button', { name }).offsetTop).toBe(
        remove.offsetTop
      );
    }
    await userEvent.click(remove);
    const dialog = await canvas.findByRole('alertdialog', {
      name: 'Disconnect Work?',
    });
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'Cancel' })
    );
  },
};

const onSignIn = fn();
const connect = fn();

/**
 * Render the live actions in the integrations grid.
 * @param {string} status - Account status
 * @param {boolean} [accepted] - Whether terms have been accepted
 * @returns {VNode} The integration card
 */
const agent = (status, accepted = true) =>
  html`<div class="integration-grid">
    <${IntegrationItem}
      item=${{ name: 'Work', ref: 'ac_1', id: 'agent:ac_1', kind: 'codex', group: 'agent', status, signIn: true, removable: true, lastErrorClass: status === 'failing' ? 'auth' : null, detail: 'Codex CLI login', acceptance: accepted ? { person: 'Owner', at: 1 } : null }}
      onSignIn=${onSignIn}
      onPair=${fn()}
      reload=${fn()}
    />
    <${ConfirmHost} />
  </div>`;

/** @type {StoryObj<typeof IntegrationCard>} */
export const Failing = {
  render: () => agent('failing'),
  beforeEach: () => defaultFixture(),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText('Sign-in needed')).toBeVisible();
    await expect(canvas.getByRole('button', { name: 'Sign in' })).toHaveClass(
      'primary'
    );
    await expect(
      canvas.queryByRole('button', { name: 'Sign in again' })
    ).toBeNull();
  },
};

/** @type {StoryObj<typeof IntegrationCard>} */
export const NeedsLogin = {
  render: () => agent('untested'),
  beforeEach: () => defaultFixture(),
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
 * An SFTP remote whose host key is not pinned yet: Set up, on its own page,
 * before Test, and the command in its detail as code, not backticks.
 *
 * @type {StoryObj<typeof IntegrationCard>}
 */
export const NeedsSetup = {
  render: () =>
    html`<div class="integration-grid">
      <${IntegrationItem}
        item=${{ ref: 'fr_1', name: 'web', kind: 'sftp', group: 'file', status: 'needs_setup', usedBy: 0, users: [], signIn: false, removable: true, detail: 'deploy@files.example.com:22 · host key not pinned yet: `vespiary integrations pin file:web`', acceptance: { person: 'Owner', at: 1 } }}
        onSignIn=${fn()}
        onPair=${fn()}
        reload=${fn()}
      />
    </div>`,
  play: async ({ canvas, canvasElement }) => {
    const code = canvasElement.querySelector('.integration-description code');
    await expect(code).toHaveTextContent('vespiary integrations pin file:web');
    await expect(canvasElement.textContent).not.toContain('`');
    await expect(
      canvas.getByRole('link', { name: 'Set up web' })
    ).toHaveAttribute('href', '#/integrations/files/fr_1');
  },
};

/**
 * Groups with nothing in them yet, one line each.
 *
 * @type {StoryObj<typeof IntegrationCard>}
 */
export const EmptyGroup = {
  render: () =>
    html`<div class="integration-slots">
      ${[
        ['agent', 'Agent accounts', 'Connect an agent provider'],
        ['git', 'Git hosts', 'Connect a git host'],
        ['ci', 'GitHub Actions runners', 'Connect a runner pool'],
      ].map(
        ([group, name, label]) =>
          html`<${EmptyIntegrationCard}
            group=${group}
            name=${name}
            label=${label}
            onConnect=${connect}
          />`
      )}
    </div>`,
  play: async ({ canvas }) => {
    const button = canvas.getByRole('button', { name: 'Connect a git host' });
    const line = button.parentElement?.getBoundingClientRect();
    const name = canvas.getByText('Git hosts').getBoundingClientRect();
    await expect(button.getBoundingClientRect().left).toBeGreaterThan(
      name.right
    );
    await expect(line?.height).toBeLessThan(64);
    await userEvent.click(button);
    await expect(connect).toHaveBeenCalled();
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
            description="Telegram · connected as @team_bot"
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
        ['github', 'Git hosts', 'GitHub · github.com · token · default'],
        ['sftp', 'File remotes', 'SFTP · deploy@files.example.com'],
        ['telegram', 'Chat', 'Telegram'],
      ].map(
        ([kind, title, description]) =>
          html`<section class="stack integration-group">
            <h2>${title}</h2>
            <div class="integration-grid">
              <${IntegrationCard}
                kind=${kind}
                name="acme"
                description=${description}
                status=${INTEGRATION_STATUSES.ok}
                ><${Body}
              /><//>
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

/**
 * @param {boolean} [automatic] - Start without saved defaults
 * @returns {() => void} Cleanup callback that restores the original test state.
 */
const defaultFixture = (automatic = false) => {
  let preferredModels = automatic ? [] : ['gpt-5.5'];
  let defaultEffort = automatic ? null : 'high';
  const efforts = ['low', 'medium', 'high'];
  const get = spyOn(api, 'get').mockImplementation(async path =>
    path === '/settings/providers'
      ? { version: 1, value: { codex: { preferredModels } } }
      : {
          preferredModels,
          defaults: { effort: defaultEffort },
          efforts,
          models: [
            {
              name: 'gpt-5.5',
              label: 'GPT-5.5',
              efforts,
              defaultEffort: 'medium',
            },
            {
              name: 'gpt-5.4',
              label: 'GPT-5.4',
              efforts,
              defaultEffort: 'medium',
            },
          ],
        }
  );
  const patch = spyOn(api, 'patch').mockImplementation(async (_path, body) => {
    const { codex } =
      /** @type {{codex:{preferredModels?:string[],defaultEffort?:string|null}}} */ (
        body
      );
    preferredModels = codex.preferredModels ?? preferredModels;
    if (codex.defaultEffort !== undefined) {
      defaultEffort = codex.defaultEffort;
    }
    return {};
  });
  return () => {
    get.mockRestore();
    patch.mockRestore();
  };
};

/** @type {StoryObj<typeof IntegrationCard>} */
export const ProviderDefault = {
  render: () => agent('ok'),
  beforeEach: () => defaultFixture(),
  play: async ({ canvas }) => {
    const original = await canvas.findByText('Default model · GPT-5.5');
    await expect(original).toBeVisible();
    await expect(canvas.getByText('Default effort · High')).toBeVisible();
    await userEvent.click(
      canvas.getByRole('button', { name: 'Models for OpenAI Codex' })
    );
    const dialog = await canvas.findByRole('dialog', {
      name: 'Models for OpenAI Codex',
    });
    const editor = within(dialog);
    await expect(
      editor.getByText('Changes apply to all OpenAI Codex accounts.')
    ).toBeVisible();
    const model = await editor.findByRole('button', {
      name: 'Provider default (GPT-5.5)',
    });
    await userEvent.click(model);
    const option = await editor.findByRole('option', { name: 'GPT-5.4' });
    await userEvent.click(option);
    await userEvent.click(editor.getByRole('button', { name: 'low' }));
    await userEvent.click(
      editor.getByRole('button', { name: 'Make provider default' })
    );
    const updated = await canvas.findByText('Default model · GPT-5.4');
    await expect(updated).toBeVisible();
    await expect(canvas.getByText('Default effort · Low')).toBeVisible();
    await expect(api.patch).toHaveBeenCalledWith(
      '/settings/providers',
      {
        codex: {
          preferredModels: ['gpt-5.4', 'gpt-5.5'],
          defaultEffort: 'low',
        },
      },
      { headers: { 'if-match': '"1"' } }
    );
    await userEvent.click(
      editor.getByRole('button', { name: 'Clear provider default' })
    );
    const cleared = await canvas.findByText(
      'Default model · OpenAI Codex chooses'
    );
    await expect(cleared).toBeVisible();
    await expect(
      canvas.getByText('Default effort · OpenAI Codex chooses')
    ).toBeVisible();
  },
};

/** @type {StoryObj<typeof IntegrationCard>} */
export const AutomaticDefault = {
  parameters: { rights: { admin: false, actions: [], projects: null } },
  render: () => agent('ok'),
  beforeEach: () => defaultFixture(true),
  play: async ({ canvas }) => {
    const automatic = await canvas.findByText(
      'Default model · OpenAI Codex chooses'
    );
    await expect(automatic).toBeVisible();
    await expect(
      canvas.queryByRole('button', { name: 'Models for OpenAI Codex' })
    ).toBeNull();
  },
};

/**
 * @param {Record<string, unknown>} defaults - What the provider reports
 * @param {string[]} efforts - The levels of its saved model
 * @returns {() => () => void} The `beforeEach` of a story
 */
const savedModel = (defaults, efforts) => () => {
  const get = spyOn(api, 'get').mockResolvedValue({
    preferredModels: ['gpt-5.5'],
    defaults,
    efforts: ['low', 'high'],
    models: [{ name: 'gpt-5.5', label: 'GPT-5.5', efforts }],
  });
  return () => get.mockRestore();
};

/** @type {StoryObj<typeof IntegrationCard>} */
export const EffortSetElsewhere = {
  render: () => agent('ok'),
  beforeEach: savedModel({ effortOverride: true }, ['low', 'high']),
  play: async ({ canvas }) => {
    const line = await canvas.findByText(
      'Default effort · Set by environment or arguments'
    );
    await expect(line).toBeVisible();
  },
};

/** @type {StoryObj<typeof IntegrationCard>} */
export const ModelWithoutEffort = {
  render: () => agent('ok'),
  beforeEach: savedModel({}, []),
  play: async ({ canvas }) => {
    const line = await canvas.findByText('Default model · GPT-5.5');
    await expect(line).toBeVisible();
    await expect(canvas.queryByText(/^Default effort/)).toBeNull();
  },
};

/** @type {StoryObj<typeof IntegrationCard>} */
export const SavedDefault = {
  render: () => agent('ok'),
  beforeEach: () => defaultFixture(),
};

/** @type {StoryObj<typeof IntegrationCard>} */
export const LocalDefault = {
  beforeEach: () => {
    const get = spyOn(api, 'get').mockImplementation(async path =>
      path === '/settings/providers'
        ? { version: 3, value: {} }
        : {
            running: true,
            models: [{ name: 'qwen3:8b' }],
            defaults: { model: 'llama3.1:8b' },
          }
    );
    const patch = spyOn(api, 'patch').mockResolvedValue({});
    return () => {
      get.mockRestore();
      patch.mockRestore();
    };
  },
  render: () =>
    html`<div class="stack">
      <${IntegrationItem}
        item=${{ name: 'Ollama', ref: 'ollama', kind: 'ollama', group: 'agent', status: 'disabled', removable: false, acceptance: { person: 'Owner', at: 1 } }}
        onSignIn=${fn()}
        onPair=${fn()}
        reload=${fn()}
      />
      ${modelSetting('providers.ollama', 'model', { model: 'llama3.1:8b' }, fn())}
    </div>`,
  play: async ({ canvas }) => {
    const warning = await canvas.findByText(/This model is unavailable/);
    await expect(warning).toBeVisible();
    await userEvent.click(
      canvas.getByRole('button', { name: /Default model Llama/ })
    );
    await userEvent.click(canvas.getByRole('button', { name: 'llama3.1:8b' }));
    await expect(
      canvas.getByRole('option', { name: /llama3.1:8b/ })
    ).toBeDisabled();
    await expect(
      canvas.getByRole('option', { name: 'qwen3:8b' })
    ).toBeEnabled();
    await userEvent.keyboard('{Escape}{Escape}');
    await expect(
      canvas.queryByRole('button', { name: /Account settings|Disconnect/ })
    ).toBeNull();
    await userEvent.click(
      canvas.getByRole('button', { name: 'Enable Ollama (local)' })
    );
    await expect(api.patch).toHaveBeenCalledWith(
      '/settings/providers',
      { ollama: { enabled: true } },
      { headers: { 'if-match': '"3"' } }
    );
  },
};

/** @type {StoryObj<typeof IntegrationCard>} */
export const ReviewTerms = {
  render: () => agent('ok', false),
  beforeEach: () => defaultFixture(),
  play: async ({ canvas }) => {
    for (const name of [
      'Account settings for Work',
      'Disable Work',
      'Disconnect Work',
      'Test Work',
      'Models for OpenAI Codex',
      'Provider settings for all OpenAI Codex accounts',
    ]) {
      const button = canvas.getByRole('button', { name });
      await expect(button).toHaveAttribute('aria-disabled', 'true');
    }
    await userEvent.hover(canvas.getByRole('button', { name: 'Disable Work' }));
    const tip = await canvas.findByRole('tooltip');
    await expect(tip).toHaveTextContent(/Review the current terms/);
  },
};

/** @type {StoryObj<typeof IntegrationCard>} */
export const DisabledAccount = {
  render: () => agent('disabled'),
  beforeEach: () => {
    const get = spyOn(api, 'get').mockImplementation(async path =>
      path === '/accounts/ac_1'
        ? { id: 'ac_1', label: 'Work', weight: 3 }
        : { models: [] }
    );
    const patch = spyOn(api, 'patch').mockResolvedValue({
      label: 'Team',
      weight: 3,
    });
    return () => {
      get.mockRestore();
      patch.mockRestore();
    };
  },
  play: async ({ canvas }) => {
    await expect(
      canvas.getByRole('button', { name: 'Sign in again' })
    ).toBeVisible();
    await userEvent.click(canvas.getByRole('button', { name: 'Enable Work' }));
    await expect(api.patch).toHaveBeenCalledWith('/accounts/ac_1', {
      enabled: true,
    });
    await userEvent.click(
      canvas.getByRole('button', { name: 'Account settings for Work' })
    );
    const field = await canvas.findByRole('textbox', { name: 'Label' });
    await expect(field).toHaveValue('Work');
    await userEvent.clear(field);
    await userEvent.type(field, 'Team');
    await userEvent.click(canvas.getByRole('button', { name: 'Save' }));
    await expect(api.patch).toHaveBeenCalledWith('/accounts/ac_1', {
      label: 'Team',
      weight: 3,
    });
  },
};

const CONNECTIONS = [
  ['git', 'github', 'acme'],
  ['git', 'gitlab', 'mirror'],
  ['file', 'sftp', 'deploy'],
  ['chat', 'telegram', 'team'],
].map(([group, kind, name]) => ({
  group,
  kind,
  name,
  ref: name,
  id: `${group}:${name}`,
  status: 'ok',
  usedBy: 0,
  acceptance: { person: 'cli', at: 1 },
}));

/**
 * A kind's Select button is on top where it shows, and its open selection bar
 * sits above the kind's boxes. Kinds side by side keep their boxes level.
 *
 * @type {StoryObj<typeof IntegrationCard>}
 */
export const Selecting = {
  globals: { viewport: { value: 'large' } },
  render: () =>
    html`<${IntegrationsList}
      groups=${['git', 'file', 'chat']}
      items=${CONNECTIONS}
      list=${{ loading: false, reload: fn() }}
      onConnect=${fn()}
    />`,
  play: async ({ canvas, canvasElement }) => {
    const buttons = canvas.getAllByRole('button', { name: 'Select' });
    await expect(buttons).toHaveLength(3);
    for (const button of buttons) {
      button.scrollIntoView({ block: 'center' });
      const box = button.getBoundingClientRect();
      const hit = canvasElement.ownerDocument.elementFromPoint(
        box.left + box.width / 2,
        box.top + box.height / 2
      );
      await expect(hit).toBe(button);
    }

    const cards = [...canvasElement.querySelectorAll('.integration-card')];
    const [files, chat] = cards.slice(2).map(e => e.getBoundingClientRect());
    if (chat.left > files.left) {
      await expect(chat.top).toBe(files.top);
      await expect(chat.height).toBe(files.height);
    }

    for (const button of buttons.slice(0, 2)) {
      const group = /** @type {Element} */ (
        button.closest('.integration-group')
      );
      await userEvent.click(button);
      const bar = within(/** @type {HTMLElement} */ (group))
        .getByRole('group', { name: 'Bulk actions' })
        .getBoundingClientRect();
      await expect(bar.height).toBeLessThan(120);
      for (const card of group.querySelectorAll('.integration-card')) {
        await expect(card.getBoundingClientRect().top).toBeGreaterThanOrEqual(
          bar.bottom
        );
      }
    }
  },
};

/** @type {StoryObj<typeof IntegrationCard>} */
export const NarrowSelecting = {
  ...Selecting,
  globals: { viewport: { value: 'compact' } },
};
