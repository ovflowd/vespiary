import { useState } from 'preact/hooks';

import { api } from '../lib/api.mjs';
import { CHAT_KINDS, PERSON_ACTIONS, ROLE_ACTIONS } from '../lib/constants.mjs';
import { platformLabel } from '../lib/format.mjs';
import { useResource } from '../lib/hooks.mjs';
import { html } from '../lib/html.mjs';
import { toast } from '../lib/toast.mjs';
import { ActionButton, SecretOnce } from './buttons.mjs';
import { confirmAction, Modal } from './dialog.mjs';
import { PersonForm } from './forms/person-form.mjs';
import { Icon } from './icons.mjs';
import { ItemCard } from './item-card.mjs';
import { Badge, Card, Empty, ErrorNotice, Loaded, Time } from './ui.mjs';

/** @import { Markup } from '../types.d.ts' */

/** @typedef {{ person: any, code: string, expiresAt: number }} LinkCode */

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
          ${platformLabel(platform)}: ${platformId}
          <${ActionButton}
            label=${`Unlink ${platformLabel(platform)} ${platformId}`}
            onClick=${() => onUnlink(platform, platformId)}
            ><${Icon} name="close"
          /><//>
        </li>`
    )}
  </ul>`;
};

/**
 * One person: roles, identities, and link code, edit and remove buttons.
 *
 * @param
 * {{ person: any, reload: () => Promise<void>, onEdit: (person: any) => void, onLinkCode: (code: LinkCode) => void }}
 * props - The person, a reload of the list, and openers of the edit and
 * link-code dialogs
 * @returns {Markup} The card
 */
const PersonCard = ({ person, reload, onEdit, onLinkCode }) => {
  const id = encodeURIComponent(person.id);
  /** Creates a one-time link code for this person. */
  const createCode = async () => {
    const created = await api.post(`/people/${id}/link-code`, {});
    onLinkCode({ person, code: created.code, expiresAt: created.expiresAt });
  };
  /**
   * Removes one chat identity.
   *
   * @param {string} platform - Platform id
   * @param {string} platformId - User id on that platform
   * @returns {Promise<void>}
   */
  const unlink = async (platform, platformId) => {
    await api.del(
      `/people/${id}/identities/${encodeURIComponent(platform)}/${encodeURIComponent(platformId)}`
    );
    toast(`Unlinked ${platformLabel(platform)} ${platformId}.`, 'ok');
    await reload();
  };
  /** Removes the person after a confirmation. */
  const remove = async () => {
    const ok = await confirmAction({
      title: `Remove ${person.name}?`,
      body: 'Messages from their chat identities are ignored afterwards.',
      confirmLabel: 'Remove person',
      danger: true,
    });
    if (!ok) {
      return;
    }

    await api.del(`/people/${id}`);
    toast(`${person.name} removed.`, 'ok');
    await reload();
  };

  return html`<${ItemCard}
    title=${person.name}
    aside=${html`<div class="row">
      ${person.roles.map((/** @type {string} */ role) => html`<${Badge} tone=${role === 'owner' ? 'info' : 'neutral'} plain=${true}>${role}<//>`)}
    </div>`}
  >
    ${person.aliases?.length ? html`<p class="small muted">Also known as ${person.aliases.join(', ')}.</p>` : null}
    ${person.description ? html`<p class="small">${person.description}</p>` : null}
    <p class="small muted">May ${permissionsText(person)}.</p>
    <${Identities} person=${person} onUnlink=${unlink} />
    ${person.preferDm ? html`<p class="small muted">Prefers direct messages.</p>` : null}
    <div class="row end">
      <${ActionButton} class="small" onClick=${createCode}>Link code<//>
      <button type="button" class="small" onClick=${() => onEdit(person)}>
        Edit
      </button>
      <${ActionButton}
        class="small danger"
        onClick=${remove}
        label=${`Remove ${person.name}`}
        ><${Icon} name="trash"
      /><//>
    </div>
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
      Ask ${linkCode.person.name} to send this message to the bot or the group,
      from the account to link:
    </p>
    <${SecretOnce} value=${`/link ${linkCode.code}`} note="" />
    <p class="muted small">
      Valid until <${Time} at=${linkCode.expiresAt} />, once.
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
 * People, their roles and chat identities, and link codes. Used by the
 * People page and the setup wizard, which read the chat platforms with
 * `useChatPlatforms` and pass them in.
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
  const [editing, setEditing] = useState(/** @type {any} */ (null));
  const [adding, setAdding] = useState(false);
  const [linkCode, setLinkCode] = useState(
    /** @type {LinkCode | null} */ (null)
  );
  /** @type {any[]} */
  const list = people.data?.people ?? [];
  /** Closes every dialog. */
  const close = () => {
    setAdding(false);
    setEditing(null);
    setLinkCode(null);
  };
  /** Closes the dialogs and reloads the people. */
  const saved = () => {
    close();
    void people.reload();
  };

  return html`<div class="stack">
    <div class="row between">
      <p class="muted">
        Vespiary only listens to people listed here; unknown senders are ignored
        (except <code>/link</code>).
      </p>
      <button type="button" class="primary" onClick=${() => setAdding(true)}>
        <${Icon} name="plus" />Add person
      </button>
    </div>
    <${ErrorNotice} error=${people.error} retry=${people.reload} />
    <${Loaded}
      loading=${people.loading}
      empty=${list.length === 0}
      fallback=${html`<${Card}><${Empty} title="Nobody yet">Add yourself as owner first.<//><//>`}
    >
      <div class=${compact ? 'stack' : 'grid wide'}>
        ${list.map(
          person =>
            html`<${PersonCard}
              person=${person}
              reload=${people.reload}
              onEdit=${setEditing}
              onLinkCode=${setLinkCode}
            />`
        )}
      </div>
    <//>
    <${PeopleDialogs}
      adding=${adding}
      editing=${editing}
      linkCode=${linkCode}
      platforms=${platforms}
      chatSetup=${chatSetup}
      close=${close}
      saved=${saved}
    />
  </div>`;
};
