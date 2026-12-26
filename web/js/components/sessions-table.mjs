import { html } from '../lib/html.mjs';
import { ActionButton } from './buttons/action-button.mjs';
import { CopyButton } from './buttons/copy-button.mjs';
import { Icon } from './icons.mjs';
import { ActionsCell } from './row-actions.mjs';
import { Tooltip } from './tooltip.mjs';
import { TruncatedText } from './truncated-text.mjs';
import { Badge } from './ui/badge.mjs';
import { ACTIONS_COLUMN, DataTable } from './ui/data-table.mjs';
import { Time } from './ui/time.mjs';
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
    return 'Unknown browser';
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
 * A passkey by the device it is on.
 *
 * @param {{ passkey: any, children?: Markup }} props - Credential or session
 * fallback, and what follows its name
 * @returns {Markup} Device icon and name
 */
const PasskeyName = ({ passkey, children }) => {
  const label = passkey.label || 'Passkey';
  return html`<div class="security-name">
    <${Icon} name=${deviceIcon(label, passkey.transports)} />
    <${TruncatedText} text=${label}><strong>${label}</strong><//>
    ${children}
  </div>`;
};

/**
 * A passkey on its owner's card, with what tells it from the others.
 *
 * @param {{ passkey: any }} props - Credential
 * @returns {Markup} Device, copy control and credential dates
 */
export const PasskeyDetails = ({ passkey }) => {
  const label = passkey.label || 'Passkey';
  return html`<div class="passkey-details">
    <${PasskeyName} passkey=${passkey}>
      ${passkey.id && html`<${CopyButton} compact text=${passkey.id} label="Copy credential ID" name=${`Copy credential ID for ${label}`} />`}
      ${passkey.current && html`<${Badge} plain tone="info">This browser<//>`}
    <//>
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
          name=${name}
          actor=${session.label && `passkey:${session.label}`}
          via="web"
          location=${session.location}
        />
        ${session.current && html`<${Badge} plain tone="info">This browser<//>`}
      </div>
    </th>
    <td data-label="Passkey">
      <${PasskeyName}
        passkey=${passkey ?? { id: session.credentialId, label: session.label }}
      />
    </td>
    <td data-label="Browser" class="small">
      <${Tooltip} content=${session.userAgent} toggleOnClick=${false}
        ><div tabindex=${session.userAgent ? 0 : undefined}>
          ${browserLabel(session.userAgent)}
        </div><//
      >
      ${
        session.ip &&
        html`<${TruncatedText} text=${session.ip}
          ><div class="muted">${session.ip}</div><//
        >`
      }
    </td>
    <td data-label="Last seen" class="small">
      <${Time} at=${session.lastSeenAt} />
      <div class="muted">
        ${session.expiresAt < Date.now() ? 'Expired ' : 'Expires '}<${Time}
          at=${session.expiresAt}
        />
      </div>
    </td>
    ${
      onRevoke &&
      html`<${ActionsCell} label="Actions">
        <${ActionButton}
          class="small icon"
          label=${session.current ? 'Sign out' : `End session for ${name} on ${session.label ?? 'this device'}`}
          title=${session.current ? 'Sign out' : 'End session'}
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
    class="card flush table-wrap people-table sessions-list"
    caption="Sessions"
    columns=${['Person', 'Passkey', 'Browser and address', 'Last seen', ...(onRevoke ? [ACTIONS_COLUMN] : [])]}
  >
    ${sessions.map(session => html`<${SessionRow} key=${session.id} session=${session} passkey=${credentials.get(session.credentialId)} onRevoke=${onRevoke} />`)}
  <//>`;
};
