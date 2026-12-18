import { platformLabel } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import { identityText } from '../lib/identities.mjs';
import { kindInfo } from '../lib/integration-kinds.mjs';
import { SIMPLE_ICONS } from '../vendor/simple-icons/icons.mjs';
import { Icon } from './icons.mjs';

/** @import { Markup } from '../types.d.ts' */

/**
 * A chat platform's brand mark from Simple Icons, or the dashboard's chat
 * icon for one without, at the size of the text beside it. `label` names it
 * where no text does; otherwise it is decorative.
 *
 * @param {{ platform: string, label?: string }} props - Platform id, and its
 * accessible name when nothing beside it says the platform
 * @returns {Markup} The icon
 */
export const PlatformIcon = ({ platform, label }) => {
  const info = kindInfo(platform, 'chat');
  const mark = info.brand ? SIMPLE_ICONS[info.brand] : undefined;

  if (!mark) {
    return html`<${Icon} name=${info.icon ?? 'messaging'} label=${label} />`;
  }

  return label
    ? html`<svg
        class="brand-icon platform-icon"
        viewBox="0 0 24 24"
        role="img"
        aria-label=${label}
      >
        <path d=${mark.path} />
      </svg>`
    : html`<svg
        class="brand-icon platform-icon"
        viewBox="0 0 24 24"
        aria-hidden="true"
        focusable="false"
      >
        <path d=${mark.path} />
      </svg>`;
};

/**
 * A chat identity as people read it: the platform's icon, then a phone number
 * formatted, a username after an `@`, or a user id, muted and said to be one.
 *
 * @param {{ platform: string, id: string }} props - Platform id and the
 * identity as stored
 * @returns {Markup} The identity
 */
export const Identity = ({ platform, id }) => {
  const { kind, text } = identityText(platform, id);

  return html`<span class="identity">
    <${PlatformIcon} platform=${platform} label=${platformLabel(platform)} />
    ${
      kind === 'id'
        ? html`<span class="identity-id"
            ><span class="identity-id-tag">ID</span> ${text}</span
          >`
        : html`<span>${text}</span>`
    }
  </span>`;
};
