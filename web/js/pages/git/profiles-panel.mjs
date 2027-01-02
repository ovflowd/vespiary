import { useState } from 'preact/hooks';

import { ActionMenu } from '../../components/action-menu.mjs';
import { ActionButton } from '../../components/buttons/action-button.mjs';
import { CopyButton } from '../../components/buttons/copy-button.mjs';
import { confirmAction, Modal } from '../../components/dialog.mjs';
import { Icon } from '../../components/icons.mjs';
import { ActionsCell } from '../../components/row-actions.mjs';
import { RowCards } from '../../components/row-cards.mjs';
import { Card } from '../../components/ui/card.mjs';
import {
  ACTIONS_COLUMN,
  SELECT_COLUMN,
} from '../../components/ui/data-table.mjs';
import { Empty } from '../../components/ui/empty.mjs';
import { Loaded } from '../../components/ui/loaded.mjs';
import { SectionHeader } from '../../components/ui/section-header.mjs';
import { UserLink } from '../../components/user-link.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { useListActions, testCommand } from '../../lib/list-actions.mjs';
import { toast, toastError } from '../../lib/toast.mjs';
import { ProfileForm } from './profile-form.mjs';
import { CheckBadge, runProfileCheck } from './shared.mjs';

/** @import { Markup } from '../../types.d.ts' */

/** The toast tone of a check status. */
const TOAST_TONES = /** @type {Record<string, 'ok' | 'info' | 'danger'>} */ ({
  ok: 'ok',
  warn: 'info',
  fail: 'danger',
});

const SIGNING = /** @type {Record<string, string>} */ ({
  none: 'Unsigned',
  signer: 'Commit signer',
  ssh: 'SSH key',
  gpg: 'GPG key',
});

/**
 * Checks a profile's key is registered on its host.
 *
 * @param {any} profile - The profile
 * @returns {Promise<void>}
 */
const checkProfile = async profile => {
  try {
    const check = await runProfileCheck(profile.id);
    toast(
      `${profile.name}: ${check.detail}`,
      TOAST_TONES[check.status] ?? 'info'
    );
  } catch (error) {
    toastError(error);
  }
};

/**
 * Removes a profile after a confirmation.
 *
 * @param {any} profile - The profile
 * @returns {Promise<void>}
 */
const removeProfile = async profile => {
  const ok = await confirmAction({
    title: `Remove the git profile “${profile.name}”?`,
    body: 'This deletes its signing key. Move any projects that use it to another profile first.',
    confirmLabel: 'Remove',
    danger: true,
  });
  if (ok) {
    await api.del(`/git/profiles/${encodeURIComponent(profile.id)}`);
    toast('Profile removed.', 'ok');
  }
};

/**
 * One profile row.
 *
 * @param {{ profile: any, active:boolean,check:Markup,edit: () => void, reload: () => Promise<void> }} props - Profile and actions
 * @returns {Markup} The row
 */
const ProfileRow = ({ profile, active, check, edit, reload }) =>
  html`<tr id=${`git-profiles-${profile.id}`} tabindex="-1">
    ${active && html`<td class="select-cell">${check}</td>`}
    <th scope="row">
      ${profile.name}
      <div class="muted small">
        ${[profile.isDefault && 'Default', ...profile.hosts].filter(Boolean).join(' · ')}
      </div>
    </th>
    <td data-label="Commits as">
      <${UserLink} name=${profile.userName} />
      <div class="muted small">${profile.userEmail}</div>
    </td>
    <td data-label="Signing">
      ${SIGNING[profile.signing] ?? profile.signing}
      ${profile.githubUser ? html`<div class="muted small nowrap">GitHub user ${profile.githubUser}</div>` : null}
    </td>
    <td class="row-state"><${CheckBadge} check=${profile.lastCheck} /></td>
    <${ActionsCell}>
      ${profile.publicKey ? html`<${CopyButton} compact text=${profile.publicKey} label="Copy key" name=${`Copy the key of ${profile.name}`} />` : null}
      <${ActionButton}
        class="small icon ghost"
        label=${`Test ${profile.name}`}
        onClick=${async () => {
          await checkProfile(profile);
          await reload();
        }}
        ><${Icon} name="check"
      /><//>
      <${ActionMenu} label=${`More actions for ${profile.name}`}>
        <button type="button" class="small ghost" onClick=${edit}>
          <${Icon} name="edit" />Edit
        </button>
        <${ActionButton}
          class="small ghost danger"
          onClick=${() => removeProfile(profile)}
          ><${Icon} name="trash" />Remove<//
        >
      <//>
    <//>
  </tr>`;

/**
 * Commit profiles: who commits, and how commits are signed.
 *
 * @param {{ data: any, loading: boolean, reload: () => Promise<void> }} props
 * - GET /git, whether it loads, and a reload
 * @returns {Markup} The panel
 */
export const ProfilesPanel = ({ data, loading, reload }) => {
  const [editing, setEditing] = useState(/** @type {any} */ (null));
  /** @type {any[]} */
  const profiles = data?.profiles ?? [];
  const bulk = useListActions(profiles, [testCommand(runProfileCheck)], reload);
  /** Closes the dialog and reloads. */
  const close = () => {
    setEditing(null);
    void reload();
  };

  return html`<div class="stack">
    <${SectionHeader}
      description="Who the commits of jobs are from, and how they are signed."
    >
      <button
        type="button"
        class="small primary"
        onClick=${() => setEditing({})}
      >
        <${Icon} name="plus" />Add profile
      </button>
    <//>
    <${Loaded}
      empty=${!loading && profiles.length === 0}
      fallback=${html`<${Card}><${Empty} title="No profiles yet">Without one, commits use each node’s executor.gitUser. A default profile applies on every node, satellites included.<//><//>`}
    >
      ${bulk.bar}<${RowCards}
        busy=${loading}
        card=${true}
        caption="Git profiles"
        columns=${[bulk.active ? SELECT_COLUMN : null, 'Profile', 'Commits as', 'Signing', 'Last test', ACTIONS_COLUMN]}
      >
        ${profiles.map(profile => html`<${ProfileRow} active=${bulk.active} check=${bulk.check(profile)} key=${profile.id} profile=${profile} edit=${() => setEditing(profile)} reload=${reload} />`)}
      <//>
    <//>
    <${Modal}
      open=${Boolean(editing)}
      title=${editing?.id ? 'Edit a git profile' : 'Add a git profile'}
      onClose=${close}
      wide=${true}
    >
      ${editing ? html`<${ProfileForm} profile=${editing} accounts=${data?.accounts ?? []} onDone=${close} />` : null}
    <//>
  </div>`;
};
