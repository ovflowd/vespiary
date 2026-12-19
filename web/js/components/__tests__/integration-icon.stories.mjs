import { expect } from 'storybook/test';

import { PROVIDERS } from '../../lib/constants.mjs';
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

const providers = [...PROVIDERS, { id: 'local', label: 'Local' }];

/** @type {StoryObj<typeof IntegrationIcon>} */
export const ProviderSizes = {
  render: () =>
    html`<ul class="stack">
      ${providers.map(
        ({ id, label }) =>
          html`<li class="row">
            <${IntegrationIcon} kind=${id} group="agent" />
            <${IntegrationIcon} kind=${id} group="agent" size="small" />
            <span class="agent-label">
              <${IntegrationIcon} kind=${id} group="agent" size="small" />
              <span>${label}</span>
            </span>
          </li>`
      )}
    </ul>`,
  play: async ({ canvasElement }) => {
    const tiles = canvasElement.querySelectorAll('.integration-icon');
    await expect(tiles).toHaveLength(providers.length * 3);
    for (const tile of tiles) {
      const svg = /** @type {SVGSVGElement} */ (tile.querySelector('svg'));
      const box = tile.getBoundingClientRect();
      const bounds = svg.getBBox();
      const stroke = svg.classList.contains('icon')
        ? Number.parseFloat(getComputedStyle(svg).strokeWidth)
        : 0;
      const scale =
        svg.getBoundingClientRect().width / svg.viewBox.baseVal.width;
      const ink = (Math.max(bounds.width, bounds.height) + stroke) * scale;
      await expect(ink / box.width).toBeCloseTo(0.625, 2);
      if (tile.closest('.agent-label')) {
        const label = /** @type {Element} */ (
          tile.nextElementSibling
        ).getBoundingClientRect();
        await expect(
          Math.abs(box.top + box.height / 2 - label.top - label.height / 2)
        ).toBeLessThan(1);
      }
    }
  },
};
