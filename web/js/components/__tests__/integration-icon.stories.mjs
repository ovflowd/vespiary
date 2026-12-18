import { html } from '../../lib/html.mjs';
import { INTEGRATION_KINDS } from '../../lib/integration-kinds.mjs';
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

/** @type {StoryObj<typeof IntegrationIcon>} */
export const AllKinds = {
  render: () =>
    html`<ul class="grid">
      ${Object.entries(INTEGRATION_KINDS).map(
        ([kind, info]) =>
          html`<li class="row small">
            <${IntegrationIcon} kind=${kind} />${info.label}
            <code>${kind}</code>
          </li>`
      )}
    </ul>`,
};
