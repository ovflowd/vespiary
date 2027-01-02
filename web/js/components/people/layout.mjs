import { sentenceCase } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { permissionsText } from '../../lib/people.mjs';
import { href, location } from '../../lib/router.mjs';
import { Icon } from '../icons.mjs';
import { ItemCard } from '../item-card.mjs';
import { Toggletip } from '../tooltip.mjs';
import { Badge } from '../ui/badge.mjs';

/** @import {Markup} from '../../types.d.ts' */

/**
 * A badge for each role somebody has, or what versions before groups called
 * them when they have none with a name.
 *
 * @param {{ person: any, brief?: boolean }} props - A person and whether to summarize their roles
 * @returns {Markup[]} The badges
 */
const RoleBadges = ({ person, brief }) => {
  const named = (person.groups ?? []).filter(
    (/** @type {any} */ group) => group.name
  );
  const roles = named.length
    ? named.map((/** @type {any} */ { group, name, projects }) => ({
        name,
        owner: group === 'owner' && !projects,
      }))
    : person.roles.map((/** @type {string} */ role) => ({
        name: sentenceCase(role),
        owner: role === 'owner',
      }));

  const visible = brief ? roles.slice(0, 2) : roles;
  const badges = visible.map(
    (/** @type {{name: string, owner: boolean}} */ { name, owner }) =>
      html`<${Badge} key=${name} tone=${owner ? 'info' : 'neutral'} plain
        >${name}<//
      >`
  );
  if (visible.length < roles.length) {
    badges.push(
      html`<span class="small muted">+${roles.length - visible.length}</span>`
    );
  }
  return badges;
};

/**
 * Keep account controls in a popover in the directory and inline on profiles.
 * @param {{person:any, me:boolean,directory?:boolean,children:Markup}} props - Identity and available details
 * @returns {Markup} A directory summary or a full profile
 */
export const PersonLayout = ({ person, me, directory, children }) => {
  const you = me && html`<span class="muted small">You</span>`;
  const roles = html`<div class="row"><${RoleBadges} person=${person} /></div>`;

  if (!directory) {
    return html`<${ItemCard}
      class="person-card"
      title=${person.name}
      aside=${html`<div class="row">${you}${roles}</div>`}
    >
      ${children}
    <//>`;
  }

  const query = new URLSearchParams(location.value.query);
  query.set('person', person.id);
  return html`<${ItemCard}
    class="person-card person-summary"
    title=${html`<a href=${href(`/people?${query}`)}>${person.name}</a>`}
    aside=${html`<${Toggletip}
      label=${`More about ${person.name}`}
      icon=${html`<${Icon} name="more" />`}
      class="person-details"
      alignEnd
    >
      <div class="stack">
        <strong>${person.name}</strong>
        ${roles} ${children}
      </div>
    <//>`}
  >
    <div class="row person-roles">
      ${you}<${RoleBadges} person=${person} brief />
    </div>
    <p class="small muted">${person.description || permissionsText(person)}</p>
  <//>`;
};
