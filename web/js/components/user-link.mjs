import { actorOf, viaLabel } from '../lib/approvals.mjs';
import { actorLabel, dateTime } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import { usePeople } from '../lib/people.mjs';
import { isAdmin, pageAllowed } from '../lib/rights.mjs';
import { href as routeHref } from '../lib/router.mjs';
import { authState } from '../lib/session.mjs';
import { CopyButton } from './buttons.mjs';
import { Icon } from './icons.mjs';
import { Toggletip, Tooltip, useTruncated } from './tooltip.mjs';

/** @import { Markup } from '../types.d.ts' */

/**
 * Up to two letters for an avatar: the first and last word's initials.
 *
 * @param {string} name - A person's name, or a passkey's label
 * @returns {string} e.g. `CW` for Claudio Wunder, `?` for nothing
 */
export const initials = name => {
  const words = name.trim().split(/\s+/).filter(Boolean);
  const letters =
    words.length > 1
      ? [words[0]?.[0], words.at(-1)?.[0]]
      : [...(words[0] ?? '')].slice(0, 2);

  return letters.join('').toUpperCase() || '?';
};

/**
 * Resolve only typed person actors. A passkey label, chat name or token can
 * look exactly like another person's name or id.
 * @param {string|null|undefined} actor - Recorded principal
 * @returns {string|undefined} Explicit person id
 */
const personActorId = actor =>
  /^person:(pe_[0-9a-hjkmnp-tv-z]{22})$/.exec(actor ?? '')?.[1];

/**
 * @param {string|null|undefined} id - An explicit person reference
 * @returns {import('../lib/people.mjs').Person|undefined} Verified person
 */
const usePerson = id => {
  const self = authState.value?.user?.person;
  const current = self && self.id === id && pageAllowed('/people');
  const people = usePeople(Boolean(id && !current));
  if (current) {
    return { ...self, roles: ['owner'] };
  }
  return id ? people?.get(id) : undefined;
};

/** @typedef {{personId?:string|null,detail?:string, actor?:string|null, displayOnly?:boolean, copyName?:boolean, name?:string, via?:string|null, onClick?:()=>void, at?:number|null, ip?:string|null, location?:string|null, jobHref?:string}} IdentityProps */

/**
 * Chat decisions record a display name. Request labels can also contain
 * sender-supplied text, including strings that resemble typed principals.
 * @param {IdentityProps} props - Recorded identity
 * @returns {{principal:string, sender:string}} Separate trusted and display text
 */
const identityOf = ({ actor, displayOnly, via }) => {
  const raw = typeof actor === 'string' ? actor : '';
  return displayOnly || via === 'chat' || via?.includes(':')
    ? { principal: '', sender: raw }
    : { principal: raw, sender: '' };
};

/**
 * Prefer the principal's method to the transport used for the action.
 * @param {string} actor - Recorded principal
 * @param {string|null} via - Transport
 * @param {string|null} role - Parsed actor kind
 * @returns {string} Icon name
 */
const methodIcon = (actor, via, role) => {
  if (
    ['agent', 'orchestrator'].includes(role ?? '') ||
    /^(?:job:|agent:|orchestrator:|[\w-]+-autopilot$|vespiary$|daemon$|agent$|orchestrator$)/.test(
      actor
    )
  ) {
    return 'robot';
  }
  if (actor.startsWith('passkey:')) {
    return 'key';
  }
  if (actor.startsWith('token:') || via === 'token') {
    return 'token';
  }
  if (actor === 'cli' || ['socket', 'cli'].includes(String(via))) {
    return 'terminal';
  }
  if (['web', 'dashboard'].includes(via ?? '')) {
    return 'browser';
  }
  return via === 'chat' || via?.includes(':') || actor.startsWith('chat:')
    ? 'messaging'
    : '';
};

/**
 * Keep credential labels distinct from the person's display name.
 * @param {string} raw - Recorded principal
 * @param {string} label - Visible name
 * @param {string} sender - Original sender label
 * @returns {string|null} Additional credential information
 */
const credentialOf = (raw, label, sender) => {
  if (sender) {
    return sender === label ? null : `Sender: ${sender}`;
  }
  if (!raw || personActorId(raw) || ['cli', 'vespiary'].includes(raw)) {
    return null;
  }
  const value = raw.replace(/^(?:passkey|token|chat):/, '');
  if (
    value === label ||
    raw === label ||
    raw === `token:job ${label}` ||
    raw === `token:orchestrator:${label}`
  ) {
    return null;
  }
  if (raw.startsWith('passkey:')) {
    return `Passkey: ${value}`;
  }
  return raw.startsWith('token:') ? `Token: ${value}` : `Account: ${value}`;
};

/**
 * @param {IdentityProps['at']} at - Recorded event time
 * @returns {Date | null} A timestamp safe to format or copy
 */
const eventDate = at => {
  const date = typeof at === 'number' ? new Date(at) : null;
  return date && Number.isFinite(date.getTime()) ? date : null;
};

/**
 * @param {IdentityProps} props - Recorded event
 * @param {string} label - Visible identity
 * @returns {string[]} Only the additional event details
 */
const eventDetails = ({ via, at, ip, location }, label) => {
  const channel = viaLabel(via)
    ?.replace(/^the /, '')
    .replace(/^(api|cli)$/i, value => value.toUpperCase());
  const details = [];
  if (channel && label.toLowerCase() !== channel.toLowerCase()) {
    details.push(`via ${channel}`);
  }
  const date = eventDate(at);
  if (date) {
    details.push(dateTime(date.getTime()));
  }
  if (isAdmin()) {
    details.push(ip, location);
  }
  return details.filter(value => typeof value === 'string');
};

/**
 * Render the same evidence for linked and historical actors.
 * @param {IdentityProps & {label:string, person?:import('../lib/people.mjs').Person, clipped?:boolean, labelRef?:import('preact').RefCallback<HTMLElement>}} props - Resolved actor and action context
 * @returns {Markup} Single-line trigger and description
 */
export const IdentityChip = ({
  actor,
  displayOnly,
  label,
  person,
  via = null,
  onClick,
  at,
  ip,
  location,
  jobHref,
  clipped,
  detail,
  labelRef,
}) => {
  const { principal: raw, sender } = identityOf({ actor, displayOnly, via });
  const { role } = actorOf(raw);
  const icon = methodIcon(raw, via, role);

  const details = [
    ...(person?.roles ?? []),
    !['passkey', 'token'].includes(String(role)) && role,
    credentialOf(raw, label, sender),
    ...eventDetails({ via, at, ip, location }, label),
    detail,
    clipped && label,
  ].filter(Boolean);
  const href = person
    ? `#/people?person=${encodeURIComponent(person.id)}`
    : jobHref;
  const Tag = href ? 'a' : 'span';
  return html`<${Tooltip} content=${details.join(' · ')} toggleOnClick=${!href}>
    <${Tag}
      onClick=${href && onClick}
      class="user-link"
      href=${href}
      tabindex=${!href && details.length ? 0 : undefined}
    >
      ${icon !== 'robot' && html`<span class="avatar" aria-hidden="true">${initials(label)}</span>`}
      <span class="truncate" ref=${labelRef}>${label}</span>
      ${icon && html`<${Icon} name=${icon} />`}
    <//>
  <//>`;
};

/**
 * Only verified person references can lead to profiles. A token label
 * never proves ownership, even if it looks like a person id.
 * @param {IdentityProps} props - Actor and recorded action context
 * @returns {Markup} Compact identity with any additional evidence
 */
export const UserLink = props => {
  const { personId, via, name } = props;
  const { principal, sender } = identityOf(props);
  const token = via === 'token' || principal.startsWith('token:');
  const person = usePerson(
    token ? null : (personId ?? personActorId(principal))
  );
  const label =
    person?.name ||
    name ||
    sender ||
    (principal && actorOf(principal).name) ||
    'Unknown person';
  const date = eventDate(props.at);
  const copyText = props.copyName ? label : date?.toISOString();
  const copyLabel = props.copyName
    ? `Copy name: ${label}`
    : 'Copy ISO timestamp';
  const [labelRef, clipped] = useTruncated(label);
  const chip = html`<${IdentityChip}
    ...${props}
    label=${label}
    person=${person}
    labelRef=${labelRef}
    clipped=${clipped}
  />`;
  return copyText
    ? html`<span class="user-copy"
        >${chip}<${CopyButton} compact text=${copyText} label=${copyLabel}
      /></span>`
    : chip;
};

/**
 * @returns {Markup} The signed-in person's profile and account shortcuts
 */
export const FooterIdentity = () => {
  const user = authState.value?.user;
  const name = user?.person?.name ?? actorLabel(user?.actor);
  const person = user?.person;
  const role =
    user?.roles?.join(', ') || (person && isAdmin() ? 'owner' : user?.role);
  return html`<div class="footer-who">
      <span class="avatar" aria-hidden="true">${initials(name)}</span>
      <span class="footer-label">
        <span class="truncate">${name}</span>
        <small class="truncate muted">${role}</small>
      </span>
      <${Tooltip}
        content=${[name, role].filter(Boolean).join(' · ')}
        toggleOnClick=${false}
      >
        <a href=${routeHref('/profile')} aria-label="Open your profile"></a>
      <//>
    </div>
    <${Toggletip}
      label="Account menu"
      icon=${html`<${Icon} name="more" />`}
      closeOnSelect
    >
      <nav aria-label="Account" class="stack account-nav">
        <a href=${routeHref('/profile')}
          ><${Icon}
            name="person"
          />${person ? 'Profile and passkeys' : 'Profile'}</a
        >
        ${person && html`<a href=${routeHref('/profile/sessions')}><${Icon} name="monitor" />Sessions</a>`}
        <a href=${routeHref('/profile/notifications')}
          ><${Icon} name="bell" />Notification preferences</a
        >
      </nav>
    <//>`;
};
