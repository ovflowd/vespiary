import { useState } from 'preact/hooks';

import { api } from '../lib/api.mjs';
import { sentenceCase } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import { permissionsText } from '../lib/people.mjs';
import { isAdmin } from '../lib/rights.mjs';
import { href, location, setQuery } from '../lib/router.mjs';
import { authState, refreshAuth } from '../lib/session.mjs';
import { toast } from '../lib/toast.mjs';
import { useRecords } from '../lib/use-pagination.mjs';
import { useResource } from '../lib/use-resource.mjs';
import { ActionButton } from './buttons/action-button.mjs';
import { confirmAction } from './dialog.mjs';
import { SearchField } from './fields/search-field.mjs';
import { FilteredEmpty } from './filtered-empty.mjs';
import { Icon } from './icons.mjs';
import { ItemCard } from './item-card.mjs';
import { FilterBar } from './list-controls.mjs';
import { Notice } from './notice.mjs';
import { AccessDialogs, PeopleDialogs } from './people/dialogs.mjs';
import { ProfileIdentities } from './people/identities.mjs';
import { useNameLookup } from './people/names.mjs';
import { accessOf, PersonPasskeys, useAccess } from './people/passkeys.mjs';
import { SkeletonCard } from './skeleton.mjs';
import { Badge } from './ui/badge.mjs';
import { Card } from './ui/card.mjs';
import { Empty } from './ui/empty.mjs';
import { ErrorNotice } from './ui/error-notice.mjs';
import { Loaded } from './ui/loaded.mjs';
import { PageHeader } from './ui/page-header.mjs';

/** @import { Dispatch, StateUpdater } from 'preact/hooks' */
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
 * What removing a person takes with them, for the confirmation.
 *
 * @param {number} passkeys - How many passkeys they have
 * @param {boolean} me - Whether it is the signed-in person
 * @returns {string} The confirmation's text
 */
const removalText = (passkeys, me) => {
  const whose = me ? 'your' : 'their';
  const chat = `Vespiary then ignores messages from ${whose} chat accounts, and any API tokens ${me ? 'you' : 'they'} made stop working.`;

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
 * {{ person: any, passkeys: number, me: boolean, kept?: boolean, actions: CardActions }}
 * props - The person, how many passkeys they have, whether it is the
 * signed-in person, whether they are the only owner and so must stay, and the
 * card's actions
 * @returns {Markup} The button row
 */
const PersonActions = ({ person, passkeys, me, kept, actions }) => {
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
    <${ActionButton} class="small" onClick=${createCode}
      ><${Icon} name="link" />Link code<//
    >
    <button
      type="button"
      class="small"
      aria-label=${`Edit person ${person.name}`}
      onClick=${() => actions.onEdit(person)}
    >
      <${Icon} name="edit" />Edit
    </button>
    ${
      !kept &&
      html`<${ActionButton}
        class="small danger"
        onClick=${remove}
        label=${`Remove person ${person.name}`}
        ><${Icon} name="trash" />Remove<//
      >`
    }
  </div>`;
};

/**
 * One person: roles, identities, dashboard passkeys and invites, and their
 * buttons.
 *
 * @param
 * {{ person: any, access: Access, me: boolean, kept?: boolean, actions?: CardActions, directory?:boolean, preferences?:Markup, platforms?: string[] | null }}
 * props - The person, their passkeys and invites, whether it is the signed-in
 * person or the only owner, and the card's actions
 * @returns {Markup} The card
 */
export const PersonCard = ({
  person,
  access,
  me,
  kept,
  actions,
  platforms,
  directory,
  preferences,
}) =>
  html`<${ItemCard}
    class="person-card"
    title=${directory ? html`<a href=${href(`/people?person=${encodeURIComponent(person.id)}`)}>${person.name}</a>` : person.name}
    aside=${html`<div class="row">
      ${me && html`<span class="muted small">You</span>`}
      ${person.roles.map((/** @type {string} */ role) => html`<${Badge} tone=${role === 'owner' ? 'info' : 'neutral'} plain>${sentenceCase(role)}<//>`)}
    </div>`}
  >
    ${person.aliases?.length ? html`<p class="small muted">Also known as ${person.aliases.join(', ')}.</p>` : null}
    ${person.description ? html`<p class="small">${person.description}</p>` : null}
    <p class="small muted">${permissionsText(person)}</p>
    <${ProfileIdentities}
      person=${person}
      platforms=${platforms}
      editable=${!directory}
      onEdit=${actions && (() => actions.onEdit(person))}
      reload=${actions?.reload}
    />
    ${
      actions &&
      html`<${PersonActions}
          person=${person}
          passkeys=${access.passkeys.length}
          me=${me}
          kept=${kept}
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
    ${preferences}
  <//>`;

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
          <${Icon} name="key" />Invite person
        </button>
        <button type="button" onClick=${onAdd}>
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
          : 'People who use Vespiary, with their roles, chat accounts and dashboard access.'
      }
    >
      ${actions || null}
    <//>
    <h2 class="sr-only">${selected ? 'Person profile' : 'People directory'}</h2>
  `;
};

/**
 * @template {{id: string, name: string, aliases?: string[]}} T
 * @param {T[]} all - People in directory order
 * @param {string} term - Normalized search text
 * @param {string | null} [selected] - Person id for a profile
 * @returns {T[]} The selected person or entries whose name or aliases match the search.
 */
export const filterPeople = (all, term, selected) =>
  selected
    ? all.filter(person => person.id === selected)
    : all.filter(person =>
        [person.name, ...(person.aliases ?? [])].some(name =>
          name.toLowerCase().includes(term)
        )
      );

/** @param {any[]} all - Everybody
 * @param {any} person - One of them
 * @returns {boolean} Whether nobody else could manage Vespiary */
const onlyOwner = (all, person) =>
  person.roles.includes('owner') &&
  !all.some(other => other !== person && other.roles.includes('owner'));

/**
 * @param {string} term - Applied search
 * @returns {Markup} Markup for “No matching people”, or no content when hidden.
 */
const emptyPeople = term =>
  term
    ? html`<${Card}
        ><${FilteredEmpty}
          title="No matching people"
          onReset=${() => setQuery({ q: null, page: null })}
      /><//>`
    : html`<${Card}
        ><${Empty} title="Nobody yet"
          >Invite someone, or add yourself as owner.<//
        ><//
      >`;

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
      fallback=${selected ? html`<${Empty} title="Person unavailable">This person is no longer listed.<//>` : emptyPeople(term)}
    >
      ${!selected && anchor}
      <div class=${compact ? 'stack' : 'grid wide'}>
        ${(selected ? list : items).map(
          person =>
            html`<${PersonCard}
              person=${person}
              directory=${!compact && !selected}
              platforms=${platforms}
              kept=${onlyOwner(all, person)}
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

/**
 * @param {() => Promise<void>} reload - Refresh people and access after edits
 * @returns {{ actions: CardActions; invite: () => void; add: () => void; forms: { adding: boolean; editing: any; linkCode: LinkCode | null; close: () => void; saved: () => void }; dialogs: { dialog: { kind: "invite"; person?: any } | { kind: "link"; invite: any } | { kind: "passkey"; passkey: any } | null; show: Dispatch<StateUpdater<{ kind: "invite"; person?: any } | { kind: "link"; invite: any } | { kind: "passkey"; passkey: any } | null>>; close: () => void; saved: () => void } }} The actions, invite, add and adding.
 */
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
    /**
     * @param {any} person - The person to invite
     * @returns {void} No return value.
     */
    onInvite: person => setDialog({ kind: 'invite', person }),
    /**
     * @param {any} passkey - The passkey to edit
     * @returns {void} No return value.
     */
    onEditPasskey: passkey => setDialog({ kind: 'passkey', passkey }),
  };

  /**
   * Opens a dashboard invitation for a new or existing person.
   * @returns {void} No return value.
   */
  const invite = () => setDialog({ kind: 'invite' });

  /**
   * Opens the new person form.
   * @returns {void} No return value.
   */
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
