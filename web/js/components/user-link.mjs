import {
  actorJob,
  actorOf,
  actorText,
  quoted,
  senderText,
} from '../lib/actors.mjs';
import { viaLabel } from '../lib/approvals.mjs';
import { actorLabel } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import { useJobTitles } from '../lib/job-titles.mjs';
import { usePeople } from '../lib/people.mjs';
import { isAdmin, pageAllowed, rights } from '../lib/rights.mjs';
import { href as routeHref, jobPath } from '../lib/router.mjs';
import { authState } from '../lib/session.mjs';
import { Icon } from './icons.mjs';
import { Toggletip, Tooltip, useTruncated } from './tooltip.mjs';
import { workTitle } from './truncated-text.mjs';

/** @import { Person } from '../lib/people.mjs' */
/** @import { RefCallback } from 'preact' */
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
 * @returns {Person|undefined} Verified person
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

/** @typedef {{personId?:string|null,detail?:string, actor?:string|null, displayOnly?:boolean, name?:string, via?:string|null, onClick?:()=>void, ip?:string|null, location?:string|null, jobHref?:string}} IdentityProps */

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
 * @param {string} actor - Recorded principal
 * @param {string|null} role - Parsed actor kind
 * @returns {boolean} Whether an agent, an orchestrator or Vespiary acted
 */
const isMachine = (actor, role) =>
  ['agent', 'orchestrator'].includes(role ?? '') ||
  /^(?:agent:|orchestrator:|[\w-]+-autopilot$|vespiary$|daemon$|agent$|orchestrator$)/.test(
    actor
  );

/** What a principal's prefix says about how its holder signed in. */
const METHODS = new Map([
  ['passkey', 'Passkey'],
  ['token', 'Token'],
  ['chat', 'Chat'],
]);

/**
 * How the actor signed in, with the credential's own label unless that is the
 * visible name.
 * @param {string} raw - Recorded principal
 * @param {string} label - Visible name
 * @param {string} sender - Original sender label
 * @returns {string|null} Additional credential information
 */
const credentialOf = (raw, label, sender) => {
  if (sender) {
    return sender === label ? null : `Sender: ${sender}`;
  }
  if (
    !raw ||
    personActorId(raw) ||
    ['cli', 'vespiary'].includes(raw) ||
    raw.includes('[redacted]')
  ) {
    return null;
  }
  if (raw === label || /^token:orchestrator(?::|$)/.test(raw)) {
    return null;
  }
  const [, kind = '', value = raw] =
    /^(passkey|token|chat):(.*)$/s.exec(raw) ?? [];
  const method = METHODS.get(kind);
  return value === label
    ? (method ?? null)
    : `${method ?? 'Account'}: ${value}`;
};

/**
 * @param {string|null} role - Parsed actor kind
 * @param {string} label - Visible name
 * @returns {string|null} The kind, unless another detail or the name tells it */
const kindOf = (role, label) =>
  ['passkey', 'token'].includes(role ?? '') || label.includes(role ?? '')
    ? null
    : role;

/**
 * @param {IdentityProps} props - Recorded event
 * @param {string} label - Visible identity
 * @returns {string[]} Only the additional event details
 */
const eventDetails = ({ via, ip, location }, label) => {
  const channel = viaLabel(via)
    ?.replace(/^the /, '')
    .replace(/^(api|cli)$/i, value => value.toUpperCase());
  const details = [];
  const name = label.toLowerCase().replace(/^the /, '');
  if (channel && name !== channel.toLowerCase()) {
    details.push(`via ${channel}`);
  }
  if (isAdmin()) {
    details.push(ip, location);
  }
  return details.filter(value => typeof value === 'string');
};

/**
 * Render the same evidence for linked and historical actors.
 * @param {IdentityProps & {label:string, person?:Person, clipped?:boolean, labelRef?:RefCallback<HTMLElement>}} props - Resolved actor and action context
 * @returns {Markup} Single-line trigger and description
 */
export const IdentityChip = ({
  actor,
  displayOnly,
  label,
  person,
  via = null,
  onClick,
  ip,
  location,
  jobHref,
  clipped,
  detail,
  labelRef,
}) => {
  const { principal: raw, sender } = identityOf({ actor, displayOnly, via });
  const { role } = actorOf(raw);
  const details = [
    ...(person?.roles ?? []),
    kindOf(role, label),
    credentialOf(raw, label, sender),
    ...eventDetails({ via, ip, location }, label),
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
      ${isMachine(raw, role) && html`<${Icon} name="robot" />`}
      <span class="truncate" ref=${labelRef}>${label}</span>
    <//>
  <//>`;
};

/**
 * The job an actor worked for, linked once its title is known. The title is
 * marked as the name of a job: its parent's agent chose it, and it could read
 * like a person or the orchestrator.
 * @param {string|null} id - Job behind the actor
 * @returns {{label:string,href:string|undefined}|undefined} Nothing for anyone else
 */
const useActorJob = id => {
  const title = useJobTitles([id]).get(id ?? '');
  if (!id) {
    return undefined;
  }
  return title
    ? { label: `Job ${quoted(workTitle(title))}`, href: routeHref(jobPath(id)) }
    : { label: 'A job', href: undefined };
};

/** @param {string} principal - Trusted actor
 * @param {string} sender - Label a sender may have chosen
 * @returns {string} Its words, or nothing without either */
const recordedName = (principal, sender) =>
  sender ? senderText(sender) : principal && actorText(principal);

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
  const job = useActorJob(name ? null : actorJob(principal));
  const label =
    person?.name ||
    name ||
    job?.label ||
    recordedName(principal, sender) ||
    'Unknown person';
  const [labelRef, clipped] = useTruncated(label);
  return html`<${IdentityChip}
    ...${props}
    label=${label}
    person=${person}
    labelRef=${labelRef}
    clipped=${clipped}
    jobHref=${props.jobHref ?? job?.href}
  />`;
};

/**
 * Their groups say more than the roles versions before them know.
 *
 * @param {any} user - The signed-in caller
 * @returns {string | undefined} What the footer calls their roles
 */
const roleLine = user => {
  const groups = isAdmin()
    ? ''
    : rights.value.groups
        ?.map(group => group.name)
        .filter(Boolean)
        .join(', ');

  return (
    groups ||
    user?.roles?.join(', ') ||
    (user?.person && isAdmin() ? 'owner' : user?.role)
  );
};

/**
 * @returns {Markup} The signed-in person's profile and account shortcuts
 */
export const FooterIdentity = () => {
  const user = authState.value?.user;
  const name = user?.person?.name ?? actorLabel(user?.actor);
  const person = user?.person;
  const role = roleLine(user);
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
