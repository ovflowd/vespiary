import { html } from '../../lib/html.mjs';
import {
  connectedStatus,
  INTEGRATION_KINDS,
  INTEGRATION_STATUSES,
} from '../../lib/integration-kinds.mjs';
import { IntegrationCard } from '../integration-card.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/**
 * The details and actions the Integrations page puts below the tags.
 *
 * @param {{ signIn?: boolean }} props - Whether it has a sign-in
 * @returns The details and actions
 */
const Body = ({ signIn = false }) =>
  html`<p class="muted small">Used by project acme-web · checked 2 hours ago</p>
    <div class="row integration-actions">
      ${signIn ? html`<button type="button" class="small">Sign in</button>` : null}
      <button type="button" class="small">Test</button>
      <a class="button small" href="#/integrations/git">Manage</a>
      <button type="button" class="small danger">Disconnect</button>
    </div>`;

/** @type {Meta<typeof IntegrationCard>} */
export default {
  title: 'Layout/IntegrationCard',
  component: IntegrationCard,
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
export const Connected = {};

/** @type {StoryObj<typeof IntegrationCard>} */
export const Failing = {
  args: {
    kind: 'claude',
    group: 'agent',
    name: 'night-shift',
    description:
      'Claude Code CLI login · not logged in: run the CLI’s login with CLAUDE_CONFIG_DIR, then test it again so the card picks the new login up',
    tags: ['Agent provider'],
    status: INTEGRATION_STATUSES.failing,
  },
  render: args =>
    html`<div class="integration-grid">
      <${IntegrationCard} ...${args}><${Body} signIn=${true} /><//>
    </div>`,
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
