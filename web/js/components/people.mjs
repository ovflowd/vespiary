import { useState } from 'preact/hooks';

import { api } from '../lib/api.mjs';
import { CHAT_KINDS, PERSON_ACTIONS, ROLE_ACTIONS } from '../lib/constants.mjs';
import { useResource } from '../lib/hooks.mjs';
import { html } from '../lib/html.mjs';
import { identityName } from '../lib/identities.mjs';
import { authState, refreshAuth } from '../lib/session.mjs';
import { toast } from '../lib/toast.mjs';
import { ActionButton, SecretOnce } from './buttons.mjs';
import { confirmAction, Modal } from './dialog.mjs';
import { PersonForm } from './forms/person-form.mjs';
import { Icon } from './icons.mjs';
import { Identity } from './identity.mjs';
import { ItemCard } from './item-card.mjs';
import { Notice } from './notice.mjs';
import { AccessDialogs } from './people/dialogs.mjs';
import { LookUpNamesButton, useNameLookup } from './people/names.mjs';
import { accessOf, PersonPasskeys, useAccess } from './people/passkeys.mjs';
import { Badge, Card, Empty, ErrorNotice, Loaded, Time } from './ui.mjs';

/** @import { Markup } from '../types.d.ts' */
/** @import { AccessDialog } from './people/dialogs.mjs' */
/** @import { Access } from './people/passkeys.mjs' */

/** @typedef {{ person: any, code: string, expiresAt: number }} LinkCode */
/**
 * @typedef {object} CardActions
 * @property {() => Promise<void>} reload - Reloads people, passkeys and invites
 * @property {(person: any) => void} onEdit - Opens the edit dialog
 * @property {(code: LinkCode) => void} onLinkCode - Shows a link code
 * @property {(person: any) => void} onInvite - Opens the invite dialog
 * @property {(passkey: any) => void} onEditPasskey - Opens a passkey's dialog
 */

/**
 * Every chat identity of a person, as `[platform, id]` pairs.
 *
 * @param {any} person - A person from GET /people
 * @returns {[string, string][]} Platform and user id of each identity
 */
const identitiesOf = person =>
  Object.entries(
    /** @type {Record<string, string[]>} */ (person.identities)
  ).flatMap(([platform, ids]) =>
    ids.map(id => /** @type {[string, string]} */ ([platform, id]))
  );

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
 * The linked chat identities of a person, each with an unlink button.
 *
 * @param
 * {{ person: any, onUnlink: (platform: string, platformId: string) => Promise<void> }}
 * props - The person and the unlink action
 * @returns {Markup} The chips, or a note when none is linked
 */
const Identities = ({ person, onUnlink }) => {
  const identities = identitiesOf(person);
  if (identities.length === 0) {
    return html`<p class="muted small">No chat identity linked yet.</p>`;
  }

  return html`<ul
    class="chips"
    aria-label=${`Chat identities of ${person.name}`}
  >
    ${identities.map(
      ([platform, platformId]) =>
        html`<li class="chip">
          <${Identity}
            platform=${platform}
            id=${platformId}
            names=${person.identityNames?.[`${platform}:${platformId}`]}
          />
          <${ActionButton}
            label=${`Unlink ${identityName(platform, platformId)}`}
            onClick=${() => onUnlink(platform, platformId)}
            ><${Icon} name="close"
          /><//>
        </li>`
    )}
  </ul>`;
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
  const chat = `Vespiary then ignores messages from ${whose} chat identities.`;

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

  return html`<div class="row end">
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
 * {{ person: any, access: Access, me: boolean, actions: CardActions }}
 * props - The person, their passkeys and invites, whether it is the signed-in
 * person, and the card's actions
 * @returns {Markup} The card
 */
const PersonCard = ({ person, access, me, actions }) => {
  /**
   * Removes one chat identity.
   *
   * @param {string} platform - Platform id
   * @param {string} platformId - User id on that platform
   * @returns {Promise<void>}
   */
  const unlink = async (platform, platformId) => {
    await api.del(
      `/people/${encodeURIComponent(person.id)}/identities/${encodeURIComponent(platform)}/${encodeURIComponent(platformId)}`
    );
    toast(`Unlinked ${identityName(platform, platformId)}.`, 'ok');
    await actions.reload();
  };

  return html`<${ItemCard}
    title=${person.name}
    subtitle=${me ? 'You' : undefined}
    aside=${html`<div class="row">
      ${person.roles.map((/** @type {string} */ role) => html`<${Badge} tone=${role === 'owner' ? 'info' : 'neutral'} plain=${true}>${role}<//>`)}
    </div>`}
  >
    ${person.aliases?.length ? html`<p class="small muted">Also known as ${person.aliases.join(', ')}.</p>` : null}
    ${person.description ? html`<p class="small">${person.description}</p>` : null}
    <p class="small muted">May ${permissionsText(person)}.</p>
    <${Identities} person=${person} onUnlink=${unlink} />
    ${person.preferDm ? html`<p class="small muted">Prefers direct messages.</p>` : null}
    <${PersonActions}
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
    />
  <//>`;
};

/**
 * The message a person sends to link their chat account.
 *
 * @param {{ linkCode: LinkCode | null }} props - The created link code
 * @returns {Markup} The instructions, or nothing
 */
const LinkCodeBody = ({ linkCode }) => {
  if (!linkCode) {
    return null;
  }

  return html`<p>
      Ask ${linkCode.person.name} to send this message to the bot or the group
      from the chat account to link:
    </p>
    <${SecretOnce} value=${`/link ${linkCode.code}`} note="" />
    <p class="muted small">
      Works once, until <${Time} at=${linkCode.expiresAt} />.
    </p>`;
};

/**
 * The add, edit and link-code dialogs of the people panel.
 *
 * @param
 * {{ adding: boolean, editing: any, linkCode: LinkCode | null, platforms: string[] | null, chatSetup?: string, close: () => void, saved: () => void }}
 * props - Which dialog is open and with what, the platforms with a chat
 * channel (null when unknown), where to set one up, a close handler, and what
 * to do after a save
 * @returns {Markup} The dialogs
 */
export const PeopleDialogs = ({
  adding,
  editing,
  linkCode,
  platforms,
  chatSetup,
  close,
  saved,
}) =>
  html`<${Modal}
      open=${adding}
      title="Add a person"
      onClose=${close}
      wide=${true}
    >
      <${PersonForm}
        platforms=${platforms}
        chatSetup=${chatSetup}
        onDone=${saved}
        onCancel=${close}
      />
    <//>
    <${Modal}
      open=${Boolean(editing)}
      title=${`Edit ${editing?.name ?? ''}`}
      onClose=${close}
      wide=${true}
    >
      <${PersonForm}
        person=${editing}
        platforms=${platforms}
        chatSetup=${chatSetup}
        onDone=${saved}
        onCancel=${close}
      />
    <//>
    <${Modal}
      open=${Boolean(linkCode)}
      title=${`Link code for ${linkCode?.person.name ?? ''}`}
      onClose=${saved}
    >
      <${LinkCodeBody} linkCode=${linkCode} />
    <//>`;

/**
 * The actions every card gets, opening the panel's dialogs.
 *
 * @param
 * {{ reload: () => Promise<void>, onEdit: (person: any) => void, onLinkCode: (code: LinkCode) => void, show: (dialog: AccessDialog) => void }}
 * opener - The reload, the person dialogs' openers and the access dialogs'
 * @returns {CardActions} The actions
 */
const cardActions = ({ reload, onEdit, onLinkCode, show }) => ({
  reload,
  onEdit,
  onLinkCode,
  /** @param {any} person - The person to invite */
  onInvite: person => show({ kind: 'invite', person }),
  /** @param {any} passkey - The passkey to edit */
  onEditPasskey: passkey => show({ kind: 'passkey', passkey }),
});

/**
 * What the people panel says first, its invite and add buttons, and what
 * roles let a passkey do.
 *
 * @param {{ onInvite: () => void, onAdd: () => void }} props - Opens the
 * invite dialog, and the add dialog
 * @returns {Markup} The intro
 */
const PanelIntro = ({ onInvite, onAdd }) =>
  html`<div class="row between">
      <p class="muted">
        Vespiary only listens to the people listed here. It ignores everyone
        else, except for <code>/link</code>.
      </p>
      <div class="row">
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

/**
 * The people, each as a card, or a note when there is nobody.
 *
 * @param
 * {{ people: { data?: any, loading: boolean }, access: Access | null | undefined, actions: CardActions, compact?: boolean }}
 * props - The people as loaded, everyone's passkeys and invites, the cards'
 * actions, and whether to stack the cards; the signed-in person's card says
 * so
 * @returns {Markup} The cards
 */
const PeopleList = ({ people, access, actions, compact }) => {
  /** @type {any[]} */
  const list = people.data?.people ?? [];
  const me = authState.value?.user?.person?.id;

  return html`<${Loaded}
    loading=${people.loading}
    empty=${list.length === 0}
    fallback=${html`<${Card}><${Empty} title="Nobody yet">Invite someone, or add yourself as owner.<//><//>`}
  >
    <div class=${compact ? 'stack' : 'grid wide'}>
      ${list.map(
        person =>
          html`<${PersonCard}
            person=${person}
            access=${accessOf(access, person)}
            me=${person.id === me}
            actions=${actions}
          />`
      )}
    </div>
  <//>`;
};

/**
 * People, their roles, chat identities and dashboard passkeys, link codes and
 * invites. Used by the People page and the setup wizard, which read the chat
 * platforms with `useChatPlatforms` and pass them in.
 *
 * @param
 * {{ compact?: boolean, platforms: string[] | null, chatSetup?: string }}
 * props - `compact` stacks the cards instead of a grid; the platforms with a
 * chat channel (null when unknown) and where to set one up
 * (Integrations → Chat by default)
 * @returns {Markup} The panel
 */
export const PeoplePanel = ({ compact, platforms, chatSetup }) => {
  const people = useResource(signal => api.get('/people', { signal }), []);
  const { access, reload } = useAccess(people);
  useNameLookup(reload);
  const [editing, setEditing] = useState(/** @type {any} */ (null));
  const [adding, setAdding] = useState(false);
  const [linkCode, setLinkCode] = useState(
    /** @type {LinkCode | null} */ (null)
  );
  const [dialog, setDialog] = useState(
    /** @type {AccessDialog | null} */ (null)
  );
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
  const actions = cardActions({
    reload,
    onEdit: setEditing,
    onLinkCode: setLinkCode,
    show: setDialog,
  });

  return html`<div class="stack">
    <${PanelIntro}
      onInvite=${() => setDialog({ kind: 'invite' })}
      onAdd=${() => setAdding(true)}
    />
    <${ErrorNotice} error=${people.error ?? access.error} retry=${reload} />
    <${PeopleList}
      people=${people}
      access=${access.data}
      actions=${actions}
      compact=${compact}
    />
    <${PeopleDialogs}
      adding=${adding}
      editing=${editing}
      linkCode=${linkCode}
      platforms=${platforms}
      chatSetup=${chatSetup}
      close=${close}
      saved=${saved}
    />
    <${AccessDialogs}
      dialog=${dialog}
      people=${people.data?.people ?? []}
      show=${setDialog}
      close=${close}
      saved=${saved}
    />
  </div>`;
};
