import { html } from '../../lib/html.mjs';
import {
  INTEGRATION_KINDS,
  LOCAL_KINDS,
} from '../../lib/integration-kinds.mjs';
import { IntegrationIcon } from '../integration-icon.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/** @type {Meta<typeof IntegrationIcon>} */
export default {
  title: 'Foundations/IntegrationIcon',
  component: IntegrationIcon,
  args: { kind: 'github' },
  render: args =>
    html`<span class="row"
      ><${IntegrationIcon} ...${args} />${args.kind}</span
    >`,
};

/**
 * A brand mark from Simple Icons.
 *
 * @type {StoryObj<typeof IntegrationIcon>}
 */
export const BrandMark = {};

/**
 * A kind with no Simple Icons mark the dashboard may use gets one of its own
 * icons.
 *
 * @type {StoryObj<typeof IntegrationIcon>}
 */
export const OwnIcon = { args: { kind: 'slack' } };

/**
 * A kind a newer server added shows its group's icon.
 *
 * @type {StoryObj<typeof IntegrationIcon>}
 */
export const UnknownKind = { args: { kind: 'matrix', group: 'chat' } };

/**
 * A project's local folder is no integration, and has an icon of its own.
 *
 * @type {StoryObj<typeof IntegrationIcon>}
 */
export const LocalFolder = { args: { kind: 'path' } };

/**
 * On a line of text, as before a project's name in a table row.
 *
 * @type {StoryObj<typeof IntegrationIcon>}
 */
export const Small = {
  render: () =>
    html`<ul class="stack">
      ${['github', 'gitlab', 'gitea', 'git', 'sftp', 'scp', 'smb', 'path'].map(
        kind =>
          html`<li class="with-icon">
            <${IntegrationIcon} kind=${kind} size="small" />
            <strong>acme-${kind}</strong>
          </li>`
      )}
    </ul>`,
};

/** @type {StoryObj<typeof IntegrationIcon>} */
export const AllKinds = {
  render: () =>
    html`<ul class="grid">
      ${Object.entries({ ...INTEGRATION_KINDS, ...LOCAL_KINDS }).map(
        ([kind, info]) =>
          html`<li class="row small">
            <${IntegrationIcon} kind=${kind} />${info.label}
            <code>${kind}</code>
          </li>`
      )}
    </ul>`,
};
