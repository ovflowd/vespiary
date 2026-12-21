import { html } from '../lib/html.mjs';
import { CardActions } from './card-actions.mjs';
import { Icon } from './icons.mjs';
import { IntegrationIcon } from './integration-icon.mjs';
import { Badge, usePrefixedId } from './ui.mjs';

/** @import { Markup, Tone } from '../types.d.ts' */

/**
 * @typedef {object} IntegrationCardProps
 * @property {string} kind - The kind, for its icon
 * @property {string} [group] - Its group, for a kind the dashboard does not
 * know
 * @property {string} name - The heading, and the card's accessible name
 * @property {Markup} [description] - What it is, below the name
 * @property {string[]} [tags] - Its categories
 * @property {{ label: string, tone: Tone, icon?: string } | null} [status] -
 * Its status, the first tag, with an icon so it reads without its colour
 * @property {() => void} [onPick] - Makes the whole card pick it, as Add
 * integration's kinds do
 * @property {Markup} [children] - What follows the tags, such as details and
 * actions
 */

/**
 * The status and the categories: the status in its tone, the categories
 * outlined.
 *
 * @param
 * {{ id?: string, tags?: string[], status?: IntegrationCardProps['status'] }}
 * props - An id to describe a button with, the tags and the status
 * @returns {Markup} The tags, or nothing without any
 */
const Tags = ({ id, tags = [], status }) =>
  status || tags.length > 0
    ? html`<span class="integration-tags" id=${id}>
        ${status ? html`<${Badge} tone=${status.tone} icon=${status.icon}>${status.label}<//>` : null}
        ${tags.map(tag => html`<${Badge} plain=${true}>${tag}<//>`)}
      </span>`
    : null;

/**
 * A kind to pick: the name is a button whose click area covers the card, so
 * the whole box picks it, while the button's name stays the kind's name. Its
 * line, status and tags describe it.
 *
 * @param {IntegrationCardProps} props - The card
 * @returns {Markup} The card
 */
const PickCard = ({ kind, group, name, description, tags, status, onPick }) => {
  const id = usePrefixedId('integration');
  const described = [
    description && `${id}-description`,
    (status || tags?.length) && `${id}-tags`,
  ].filter(Boolean);

  return html`<div class="card integration-card pickable">
    <${IntegrationIcon} kind=${kind} group=${group} />
    <button
      type="button"
      class="integration-name integration-pick"
      aria-describedby=${described.join(' ') || undefined}
      onClick=${onPick}
    >
      ${name}
    </button>
    ${description ? html`<span class="integration-description" id=${`${id}-description`}>${description}</span>` : null}
    <${Tags} id=${`${id}-tags`} tags=${tags} status=${status} />
  </div>`;
};

/**
 * An integration: an article named by its heading, with its details and
 * actions below the tags. The description is never cut short, since a failing
 * integration's says why.
 *
 * @param {IntegrationCardProps} props - The card
 * @returns {Markup} The article
 */
const ArticleCard = ({
  kind,
  group,
  name,
  description,
  tags,
  status,
  children,
}) => {
  const headingId = usePrefixedId('integration');

  return html`<article
    class="card integration-card"
    aria-labelledby=${headingId}
  >
    <${IntegrationIcon} kind=${kind} group=${group} />
    <h3 class="integration-name" id=${headingId}>${name}</h3>
    ${description ? html`<p class="integration-description">${description}</p>` : null}
    <${Tags} tags=${tags} status=${status} />
    ${children}
  </article>`;
};

/**
 * One integration, or one kind of integration, as a box: its icon on top,
 * its name, a line on what it is, then its status and categories as tags.
 * The name is its accessible name and the icon is decorative. With `onPick`
 * the whole card picks it, for a picker.
 *
 * @param {IntegrationCardProps} props - The card
 * @returns {Markup} The card
 */
export const IntegrationCard = props =>
  props.onPick
    ? html`<${PickCard} ...${props} />`
    : html`<${ArticleCard} ...${props} />`;

/**
 * @typedef {object} EmptyCardProps
 * @property {string} group - The group, for its icon
 * @property {string} text - One line on what is missing
 * @property {string} label - The Connect button's accessible name, such as
 * `Connect a git host`
 * @property {() => void} onConnect - Opens what connects one
 */

/**
 * A group with nothing in it yet, as a box in the group's grid: its icon, one
 * line, and Connect.
 *
 * @param {EmptyCardProps} props - The group, its line and the Connect action
 * @returns {Markup} The card
 */
export const EmptyIntegrationCard = ({ group, text, label, onConnect }) =>
  html`<div class="card integration-card integration-empty">
    <${IntegrationIcon} kind="" group=${group} />
    <p class="integration-description">${text}</p>
    <${CardActions}
      leading=${html`<button
        type="button"
        class="small"
        aria-label=${label}
        onClick=${onConnect}
      >
        <${Icon} name="link" />Connect
      </button>`}
    />
  </div>`;
