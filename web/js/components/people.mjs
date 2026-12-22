import { useState } from 'preact/hooks';

import { api } from '../lib/api.mjs';
import { CHAT_KINDS, PERSON_ACTIONS, ROLE_ACTIONS } from '../lib/constants.mjs';
import { useResource } from '../lib/hooks.mjs';
import { html } from '../lib/html.mjs';
import { isAdmin } from '../lib/rights.mjs';
import { href, location, setQuery } from '../lib/router.mjs';
import { authState, refreshAuth } from '../lib/session.mjs';
import { toast } from '../lib/toast.mjs';
import { ActionButton } from './buttons.mjs';
import { confirmAction } from './dialog.mjs';
import { SearchField } from './fields.mjs';
import { Icon } from './icons.mjs';
import { ItemCard } from './item-card.mjs';
import { FilterBar } from './list-controls.mjs';
import { Notice } from './notice.mjs';
import { useRecords } from './pagination.mjs';
import { AccessDialogs, PeopleDialogs } from './people/dialogs.mjs';
import { ProfileIdentities } from './people/identities.mjs';
import { LookUpNamesButton, useNameLookup } from './people/names.mjs';
import { accessOf, PersonPasskeys, useAccess } from './people/passkeys.mjs';
import { SkeletonCard } from './skeleton.mjs';
import { Badge, Card, Empty, ErrorNotice, Loaded, PageHeader } from './ui.mjs';

/** @import { Markup } from '../types.d.ts' */
/** @import { AccessDialog, LinkCode } from './people/dialogs.mjs' */
/** @import { Access } from './people/passkeys.mjs' */

/**
 * @typedef {object} CardActions
 * @property {() => Promise<void>} reload - Reloads people, passkeys and invites
 * @property {(person: any) => void} onEdit - Opens the edit dialog
 * @property {(code: LinkCode) => void} onLinkCode - Shows a link code
 * @property {(person: any) => void} onInvite - Opens the invite dialog
 * @property {(passkey: any) => void} onEditPasskey - Opens a passkey's dialog
 */

/**
 * The platforms that have a chat channel, enabled or not.
 *
 * @param {{ channels: any[] } | undefined} body - GET /messaging/channels
 * @returns {string[] | null} Platform ids, each once, or null until the
 * channels load
 */
export const platformsOf = body =>
  body ? [...new Set(body.channels.map(channel => channel.platform))] : null;

/**
 * The platforms that have a chat channel, kept fresh as channels are added or
 * removed.
 *
 * @returns {string[] | null} Platform ids, or null while the channels load or
 * when they cannot be loaded
 */
export const useChatPlatforms = () => {
  const channels = useResource(
    signal => api.get('/messaging/channels', { signal }),
    [],
    { events: ['settings.changed'] }
  );

  return platformsOf(channels.data);
};

/**
 * What a person may do, in words, like the CLI's `may` column.
 *
 * @param {any} person - A person from GET /people
 * @returns {string} Such as "ask, request; projects web; groups only"
 */
const permissionsText = person => {
  const owner = person.roles.includes('owner');
  const own = owner ? null : person.permissions;

  if (!own) {
    const actions = PERSON_ACTIONS.filter((/** @type {string} */ action) =>
      person.roles.some((/** @type {string} */ role) =>
        ROLE_ACTIONS[role]?.includes(action)
      )
    );

    return `${actions.join(', ') || 'nothing'} (from roles)`;
  }

  const projects = own.projects
    ? `projects ${own.projects.join(', ') || 'none'}`
    : 'every project';
  const chats =
    own.chats.length === CHAT_KINDS.length
      ? 'DMs and groups'
      : `${own.chats[0] === 'dm' ? 'DMs' : 'groups'} only`;
  const channels = own.channels
    ? `; channels ${own.channels.join(', ') || 'none'}`
    : '';

  return `${own.actions.join(', ') || 'nothing'}; ${projects}; ${chats}${channels}`;
};

/**
 * What removing a person takes with them, for the confirmation.
 *
 * @param {number} passkeys - How many passkeys they have
 * @param {boolean} me - Whether it is the signed-in person
 * @returns {string} The confirmation's text
 */
const removalText = (passkeys, me) => {
  const whose = me ? 'your' : 'their';
  const chat = `Vespiary then ignores messages from ${whose} chat identities, and any API tokens ${me ? 'you' : 'they'} made stop working.`;

  if (passkeys === 0) {
    return chat;
  }

  const possessive = me ? 'Your' : 'Their';
  const which =
    passkeys === 1
      ? `${possessive} passkey is removed`
      : `${possessive} ${passkeys} passkeys are removed`;
  const after = me
    ? 'you’re signed out and can no longer sign in to the dashboard'
    : 'they can no longer sign in to the dashboard';

  return `${chat} ${which} too, so ${after}.`;
};

/**
 * A person's buttons: link code, edit and remove, named as the person's so
 * they can't be taken for their passkeys' buttons below.
 *
 * @param
 * {{ person: any, passkeys: number, me: boolean, actions: CardActions }}
 * props - The person, how many passkeys they have, whether it is the
 * signed-in person, and the card's actions
 * @returns {Markup} The button row
 */
const PersonActions = ({ person, passkeys, me, actions }) => {
  const id = encodeURIComponent(person.id);
  /** Creates a one-time link code for this person. */
  const createCode = async () => {
    const created = await api.post(`/people/${id}/link-code`, {});
    actions.onLinkCode({
      person,
      code: created.code,
      expiresAt: created.expiresAt,
    });
  };
  /** Removes the person after a confirmation. */
  const remove = async () => {
    const ok = await confirmAction({
      title: `Remove ${person.name}?`,
      body: removalText(passkeys, me),
      confirmLabel: 'Remove person',
      danger: true,
    });
    if (!ok) {
      return;
    }

    await api.del(`/people/${id}`);
    toast(`${person.name} removed.`, 'ok');

    if (me && passkeys > 0) {
      await refreshAuth();
    } else {
      await actions.reload();
    }
  };

  return html`<div class="row control-row end">
    <${LookUpNamesButton} person=${person} reload=${actions.reload} />
    <${ActionButton} class="small" onClick=${createCode}
      ><${Icon} name="link" />Link code<//
    >
    <button
      type="button"
      class="small"
      aria-label=${`Edit person ${person.name}`}
      onClick=${() => actions.onEdit(person)}
    >
      <${Icon} name="edit" />Edit person
    </button>
    <${ActionButton}
      class="small danger"
      onClick=${remove}
      label=${`Remove person ${person.name}`}
      ><${Icon} name="trash" />Remove person<//
    >
  </div>`;
};

/**
 * One person: roles, identities, dashboard passkeys and invites, and their
 * buttons.
 *
 * @param
 * {{ person: any, access: Access, me: boolean, actions?: CardActions, directory?:boolean, preferences?:Markup, platforms?: string[] | null }}
 * props - The person, their passkeys and invites, whether it is the signed-in
 * person, and the card's actions
 * @returns {Markup} The card
 */
export const PersonCard = ({
  person,
  access,
  me,
  actions,
  platforms,
  directory,
  preferences,
}) => {
  return html`<${ItemCard}
    title=${directory ? html`<a href=${href(`/people?person=${encodeURIComponent(person.id)}`)}>${person.name}</a>` : person.name}
    subtitle=${me ? 'You' : undefined}
    aside=${html`<div class="row">
      ${person.roles.map((/** @type {string} */ role) => html`<${Badge} tone=${role === 'owner' ? 'info' : 'neutral'} plain=${true}>${role}<//>`)}
    </div>`}
  >
    ${preferences}
    ${person.aliases?.length ? html`<p class="small muted">Also known as ${person.aliases.join(', ')}.</p>` : null}
    ${person.description ? html`<p class="small">${person.description}</p>` : null}
    <p class="small muted">May ${permissionsText(person)}.</p>
    <${ProfileIdentities}
      person=${person}
      platforms=${platforms}
      onEdit=${actions && (() => actions.onEdit(person))}
      reload=${actions?.reload}
    />
    ${person.preferDm ? html`<p class="small muted">Prefers direct messages.</p>` : null}
    ${
      actions &&
      html`<${PersonActions}
          person=${person}
          passkeys=${access.passkeys.length}
          me=${me}
          actions=${actions}
        />
        <${PersonPasskeys}
          person=${person}
          access=${access}
          me=${me}
          onEdit=${actions.onEditPasskey}
          onInvite=${actions.onInvite}
          reload=${actions.reload}
        />`
    }
  <//>`;
};

/**
 * The setup wizard keeps both ways to add someone together.
 *
 * @param {{ onInvite: () => void, onAdd: () => void }} props - Dialog actions
 * @returns {Markup} The intro
 */
const PanelIntro = ({ onInvite, onAdd }) => {
  return html`<div class="row between">
      <p class="muted">
        Vespiary only listens to the people listed here. It ignores everyone
        else, except for <code>/link</code>.
      </p>
      <div class="row control-row">
        <button type="button" onClick=${onInvite}>
          <${Icon} name="key" />Invite a person
        </button>
        <button type="button" class="primary" onClick=${onAdd}>
          <${Icon} name="plus" />Add person
        </button>
      </div>
    </div>
    <${Notice} title="Roles set what each person can do">
      <p>
        Owners can do everything. Everyone else can read the dashboard and do
        only what their roles or permissions allow in chat, like steering the
        queue or deciding approvals. There is always at least one owner.
      </p>
    <//>`;
};

/**
 * The directory actions, profile back link or setup instructions.
 *
 * @param {{ compact?: boolean, selected?: string|null, admin: boolean, invite: () => void, add: () => void }} props - View and dialog actions
 * @returns {Markup} The panel heading
 */
const PeopleHeader = ({ compact, selected, admin, invite, add }) => {
  if (compact) {
    return admin && !selected
      ? html`<${PanelIntro} onInvite=${invite} onAdd=${add} />`
      : null;
  }

  const actions = selected
    ? html`<a href=${href('/people')}>All people</a>`
    : admin &&
      html`<button type="button" class="primary" onClick=${invite}>
          <${Icon} name="key" />Invite person
        </button>
        <button type="button" onClick=${add}>
          <${Icon} name="plus" />Add person
        </button>`;
  return html`
    <${PageHeader}
      title="People"
      description=${
        admin && !selected
          ? 'Invite someone with a sign-in link, or create their account directly without an invitation.'
          : 'People who use Vespiary, with their roles, chat identities, and dashboard access.'
      }
    >
      ${actions || null}
    <//>
    <h2 class="sr-only">${selected ? 'Person profile' : 'People directory'}</h2>
  `;
};

/**
 * @param {any[]} all - People in directory order
 * @param {string} term - Normalized search text
 * @param {string | null} [selected] - Person id for a profile
 */
export const filterPeople = (all, term, selected) =>
  selected
    ? all.filter(person => person.id === selected)
    : all.filter(person =>
        [person.name, ...(person.aliases ?? [])].some(name =>
          name.toLowerCase().includes(term)
        )
      );

/**
 * The people, each as a card, or a note when there is nobody.
 *
 * @param
 * {{ people: { data?: any, loading: boolean }, access: Access | null | undefined, actions: CardActions, platforms: string[] | null, selected?:string|null, compact?: boolean, preferences?:Markup }}
 * props - The people as loaded, everyone's passkeys and invites, the cards'
 * actions, and whether to stack the cards; the signed-in person's card says
 * so
 * @returns {Markup} The cards
 */
const PeopleList = ({
  people,
  access,
  actions,
  compact,
  selected,
  platforms,
  preferences,
}) => {
  /** @type {any[]} */
  const all = people.data?.people ?? [];
  const search = (!compact && !selected && location.value.query.get('q')) || '';
  const term = search.trim().toLowerCase();
  const list = filterPeople(all, term, selected);
  const { items, anchor, footer } = useRecords(
    list,
    '',
    people.loading || Boolean(selected)
  );

  const empty = term
    ? html`<${Empty} title="No matching people" />`
    : html`<${Card}
        ><${Empty} title="Nobody yet"
          >Invite someone, or add yourself as owner.<//
        ><//
      >`;
  return html`${
      !compact && !selected
        ? html`<${FilterBar}
            ><${SearchField}
              label="Search people"
              value=${search}
              onChange=${(/** @type {string} */ next) => setQuery({ q: next, page: null })}
          /><//>`
        : null
    }
    <${Loaded}
      loading=${people.loading}
      skeleton=${html`<${SkeletonCard} grid=${compact ? 'stack' : 'grid wide'} label="Loading people" />`}
      empty=${list.length === 0}
      fallback=${selected ? html`<${Empty} title="Person unavailable">This person is no longer listed.<//>` : empty}
    >
      ${!selected && anchor}
      <div class=${compact ? 'stack' : 'grid wide'}>
        ${(selected ? list : items).map(
          person =>
            html`<${PersonCard}
              person=${person}
              directory=${!compact && !selected}
              platforms=${selected ? platforms : undefined}
              access=${accessOf(access, person)}
              me=${person.id === authState.value?.user?.person?.id}
              actions=${actions}
              preferences=${preferences}
            />`
        )}
      </div>
      ${footer}
    <//>`;
};

/** @param {() => Promise<void>} reload - Refresh people and access after edits */
const usePeopleDialogs = reload => {
  const [editing, setEditing] = useState(/** @type {any} */ (null));
  const [adding, setAdding] = useState(false);
  const [linkCode, setLinkCode] = useState(/** @type {?LinkCode} */ (null));
  const [dialog, setDialog] = useState(/** @type {?AccessDialog} */ (null));
  /** Closes every dialog. */
  const close = () => {
    setAdding(false);
    setEditing(null);
    setLinkCode(null);
    setDialog(null);
  };
  /**
   * Closes the dialogs and reloads, and the session too: the signed-in
   * person's own roles may have changed what they may do.
   */
  const saved = () => {
    close();
    void reload();
    void refreshAuth();
  };
  /** @type {CardActions} */
  const actions = {
    reload,
    onEdit: setEditing,
    onLinkCode: setLinkCode,
    /** @param {any} person - The person to invite */
    onInvite: person => setDialog({ kind: 'invite', person }),
    /** @param {any} passkey - The passkey to edit */
    onEditPasskey: passkey => setDialog({ kind: 'passkey', passkey }),
  };

  /** Opens a dashboard invitation for a new or existing person. */
  const invite = () => setDialog({ kind: 'invite' });

  /** Opens the new person form. */
  const add = () => setAdding(true);
  return {
    actions,
    invite,
    add,
    forms: { adding, editing, linkCode, close, saved },
    dialogs: { dialog, show: setDialog, close, saved },
  };
};

/**
 * People, their roles, chat identities and dashboard passkeys, link codes and
 * invites. Used by the People page and the setup wizard, which read the chat
 * platforms with `useChatPlatforms` and pass them in.
 *
 * @param
 * {{ compact?: boolean, platforms: string[] | null, chatSetup?: string, selected?:string|null, preferences?:Markup }}
 * props - `compact` stacks the cards instead of a grid; the platforms with a
 * chat channel (null when unknown) and where to set one up
 * (Integrations → Chat by default), and an optional person id
 * @returns {Markup} The panel
 */
export const PeoplePanel = ({
  compact,
  platforms,
  chatSetup,
  selected,
  preferences,
}) => {
  const admin = isAdmin();
  const people = useResource(signal => api.get('/people', { signal }), []);
  const { access, reload } = useAccess(people);
  useNameLookup(reload);
  const { forms, dialogs, actions, invite, add } = usePeopleDialogs(reload);

  return html`<div class="stack">
    ${
      !(compact && selected) &&
      html`<${PeopleHeader}
        ...${{ compact, selected, admin, invite }}
        add=${add}
      />`
    }
    <${ErrorNotice} error=${people.error ?? access.error} retry=${reload} />
    <${PeopleList}
      ...${{ platforms, selected, people, preferences }}
      access=${access.data}
      actions=${admin ? actions : undefined}
      compact=${compact}
    />
    <${PeopleDialogs} ...${{ ...forms, platforms, chatSetup }} />
    <${AccessDialogs} ...${dialogs} people=${people.data?.people ?? []} />
  </div>`;
};
