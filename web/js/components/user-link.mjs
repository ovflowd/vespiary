import { viaLabel } from '../lib/approvals.mjs';
import { classes, html } from '../lib/html.mjs';
import { usePeople } from '../lib/people.mjs';
import { pageAllowed } from '../lib/rights.mjs';
import { authState } from '../lib/session.mjs';
import { Tooltip } from './tooltip.mjs';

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
 * Describe how the person signed in, without guessing from their name.
 * @param {string} actor - Original label
 * @param {string|null|undefined} via - Surface of the action
 * @returns {string} Sign-in method
 */
const method = (actor, via) => {
  if (actor.startsWith('passkey:')) {
    return `Passkey: ${actor.slice('passkey:'.length)}`;
  }
  if (
    via === 'web' ||
    via === 'merge-queue' ||
    (!via && personActorId(actor))
  ) {
    return 'Passkey';
  }
  if (via === 'chat' || actor.startsWith('chat:') || via?.includes(':')) {
    return via && via !== 'chat' ? `Chat · ${viaLabel(via)}` : 'Chat';
  }
  return 'Sign-in method unknown';
};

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

/**
 * Link verified people only. The signed-in owner is already identified by
 * the session, so the sidebar never needs a directory request.
 * @param {{personId?:string|null, actor?:string|null, name?:string, via?:string|null, footer?:boolean, onClick?:()=>void}} props - Stable identity, original actor, fallback label and source
 * @returns {Markup} A person link or the recorded text
 */
export const UserLink = ({ personId, actor, name, via, footer, onClick }) => {
  const raw = typeof actor === 'string' ? actor : '';
  const fallback = name || raw || 'Unknown person';
  const token = via === 'token' || raw.startsWith('token:');
  const id = token ? null : (personId ?? personActorId(raw));
  const person = usePerson(id);
  if (!person) {
    return fallback;
  }
  const label = person.name;
  const source = typeof via === 'string' ? via : null;
  const description = [label, ...person.roles, method(raw, source)].join(' · ');
  return html`<${Tooltip} content=${description}>
    <a
      onClick=${onClick}
      class=${classes('user-link', footer && 'footer-who')}
      href=${`#/people?person=${encodeURIComponent(person.id)}`}
    >
      <span class="avatar" aria-hidden="true">${initials(label)}</span>
      <span class="truncate">${label}</span>
    </a>
  <//>`;
};
