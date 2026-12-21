import { DASH } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import { ActionButton, CopyButton } from './buttons.mjs';
import { Icon } from './icons.mjs';
import { ActionsCell } from './row-actions.mjs';
import { Tooltip } from './tooltip.mjs';
import { TruncatedText } from './truncated-text.mjs';
import { ACTIONS_COLUMN, Badge, DataTable, Time } from './ui.mjs';
import { UserLink } from './user-link.mjs';

/** @import { Markup } from '../types.d.ts' */

const BROWSERS = /** @type {const} */ ([
  [/Edg(e|A|iOS)?\//, 'Edge'],
  [/OPR\//, 'Opera'],
  [/SamsungBrowser\//, 'Samsung Internet'],
  [/Firefox\/|FxiOS\//, 'Firefox'],
  [/Chrome\/|CriOS\//, 'Chrome'],
  [/Safari\//, 'Safari'],
]);
const SYSTEMS = /** @type {const} */ ([
  [/Android/, 'Android'],
  [/iPhone|iPad|iPod/, 'iOS'],
  [/Windows/, 'Windows'],
  [/Mac OS X/, 'macOS'],
  [/CrOS/, 'ChromeOS'],
  [/Linux/, 'Linux'],
]);

/**
 * Summarizes the agent, testing derivatives before their compatibility tokens.
 *
 * @param {string | null} agent - Session user agent
 * @returns {string} Browser and system when available
 */
const browserLabel = agent => {
  if (!agent) {
    return DASH;
  }
  const browser = BROWSERS.find(([pattern]) => pattern.test(agent))?.[1];
  const system = SYSTEMS.find(([pattern]) => pattern.test(agent))?.[1];
  return system
    ? `${browser ?? 'Browser'} on ${system}`
    : (browser ?? 'Unknown browser');
};

/**
 * Prefer explicit hardware transports over hints in a nickname.
 *
 * @param {string} label - Passkey nickname
 * @param {string[]} transports - Authenticator transports
 * @returns {string} Device icon
 */
const deviceIcon = (label, transports = []) => {
  if (
    transports.some(value => ['usb', 'nfc', 'ble'].includes(value)) ||
    /yubikey|security key/i.test(label)
  ) {
    return 'key';
  }
  if (
    /phone|android|ipad|pixel/i.test(label) ||
    (transports.includes('hybrid') && !transports.includes('internal'))
  ) {
    return 'phone';
  }
  return 'monitor';
};

/**
 * The same credential can appear in several sessions and on its owner's card.
 *
 * @param {{ passkey: any }} props - Credential or session fallback
 * @returns {Markup} Device, copy control and credential dates
 */
export const PasskeyDetails = ({ passkey }) => {
  const label = passkey.label || 'Passkey';
  return html`<div class="passkey-details">
    <div class="security-name">
      <${Icon} name=${deviceIcon(label, passkey.transports)} />
      <${Tooltip} content=${passkey.id} toggleOnClick=${false}
        ><strong tabindex="0" class="truncate">${label}</strong><//
      >
      ${passkey.id && html`<${CopyButton} compact text=${passkey.id} label="Copy credential ID" name=${`Copy credential ID for ${label}`} />`}
    </div>
    ${
      passkey.createdAt &&
      html`<div class="muted small">
          Created <${Time} at=${passkey.createdAt} />
        </div>
        <div class="muted small">
          Last used <${Time} at=${passkey.lastUsedAt} />
        </div>`
    }
  </div>`;
};

/**
 * Keep the current browser distinct from other sessions of the same passkey.
 *
 * @param {{ session: any, passkey: any, onRevoke?: (session: any) => Promise<void> }} props - Session, credential and end action
 * @returns {Markup} The row
 */
const SessionRow = ({ session, passkey, onRevoke }) => {
  const name = session.person?.name || 'Unknown person';
  return html`<tr>
    <th data-label="Person" scope="row">
      <div class="security-name">
        <${UserLink}
          personId=${session.person?.id}
          detail=${session.person?.id}
          name=${name}
          actor=${session.label && `passkey:${session.label}`}
          via="web"
          ip=${session.ip}
          location=${session.location}
          at=${session.lastSeenAt}
        />
        ${session.current && html`<${Badge} plain tone="info">This browser<//>`}
      </div>
    </th>
    <td data-label="Passkey">
      <${PasskeyDetails}
        passkey=${passkey ?? { id: session.credentialId, label: session.label }}
      />
    </td>
    <td data-label="Browser" class="small">
      <${Tooltip} content=${session.userAgent} toggleOnClick=${false}
        ><div tabindex="0" class="security-name">
          <${Icon} name="browser" />${browserLabel(session.userAgent)}
        </div><//
      >
    </td>
    <td data-label="Address" class="small">
      <${TruncatedText} text=${session.ip ?? DASH}
        ><div>${session.ip ?? DASH}</div><//
      >
    </td>
    <td data-label="Last seen" class="muted small">
      <${Time} at=${session.lastSeenAt} />
    </td>
    <td data-label="Expires" class="muted small">
      <${Time} at=${session.expiresAt} />
    </td>
    ${
      onRevoke &&
      html`<${ActionsCell} label="Actions">
        <${ActionButton}
          class="small icon"
          label=${session.current ? 'Sign out' : `End session for ${name} on ${session.label ?? 'this device'}`}
          title=${`${session.current ? 'Sign out' : 'End session'} (${session.id})`}
          onClick=${() => onRevoke(session)}
        >
          <${Icon} name="logout" />
        <//>
      <//>`
    }
  </tr>`;
};

/**
 * Open sessions with optional credential metadata.
 *
 * @param {{busy?:boolean, footer?: Markup, sessions: any[], passkeys: any[], onRevoke?: (session: any) => Promise<void>}} props - Records and sign-out action
 * @returns {Markup} Responsive table
 */
export const SessionsTable = ({
  busy,
  sessions,
  passkeys,
  onRevoke,
  footer,
}) => {
  const credentials = new Map(passkeys.map(key => [key.id, key]));
  return html`<${DataTable}
    busy=${busy}
    footer=${footer}
    class="card flush table-wrap security-table sessions-table"
    caption="Sessions"
    columns=${['Person', 'Passkey', 'Browser', 'Address', 'Last seen', 'Expires', ...(onRevoke ? [ACTIONS_COLUMN] : [])]}
  >
    ${sessions.map(session => html`<${SessionRow} key=${session.id} session=${session} passkey=${credentials.get(session.credentialId)} onRevoke=${onRevoke} />`)}
  <//>`;
};
