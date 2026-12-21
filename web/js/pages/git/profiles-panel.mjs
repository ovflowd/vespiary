import { useState } from 'preact/hooks';

import { ActionButton, CopyButton } from '../../components/buttons.mjs';
import { CliCommands } from '../../components/cli-commands.mjs';
import { confirmAction, Modal } from '../../components/dialog.mjs';
import { Icon } from '../../components/icons.mjs';
import { ActionsCell } from '../../components/row-actions.mjs';
import { Tooltip } from '../../components/tooltip.mjs';
import {
  ACTIONS_COLUMN,
  Badge,
  Card,
  DataTable,
  Empty,
  Loaded,
} from '../../components/ui.mjs';
import { UserLink } from '../../components/user-link.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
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
  none: 'unsigned',
  signer: 'signer socket',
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
      `${profile.name}: ${check.status}: ${check.detail}`,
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
 * Where a profile applies by default.
 *
 * @param {{ profile: any }} props - The profile
 * @returns {Markup} The badges
 */
const Defaults = ({ profile }) =>
  html`${profile.isDefault ? html`<${Badge} plain=${true}>default<//>` : null}
  ${profile.hosts.map((/** @type {string} */ host) => html` <${Badge} plain=${true}>${host}<//>`)}`;

/**
 * One profile row.
 *
 * @param {{ profile: any, edit: () => void, reload: () => Promise<void> }} props - Profile and actions
 * @returns {Markup} The row
 */
const ProfileRow = ({ profile, edit, reload }) =>
  html`<tr id=${`git-profiles-${profile.id}`} tabindex="-1">
    <th scope="row">${profile.name} <${Defaults} profile=${profile} /></th>
    <td>
      <${UserLink} name=${profile.userName} />
      <div class="muted small">${profile.userEmail}</div>
    </td>
    <td>
      ${SIGNING[profile.signing] ?? profile.signing}
      ${profile.githubUser ? html`<div class="muted small">GitHub user ${profile.githubUser}</div>` : null}
    </td>
    <td><${CheckBadge} check=${profile.lastCheck} /></td>
    <${ActionsCell}>
      ${profile.publicKey ? html`<${CopyButton} text=${profile.publicKey} label="Copy key" />` : null}
      <${Tooltip} content="Edit">
        <${ActionButton}
          class="small icon"
          label=${`Edit ${profile.name}`}
          onClick=${edit}
          ><${Icon} name="edit"
        /><//>
      <//>
      <${Tooltip} content="Check">
        <${ActionButton}
          class="small icon"
          label=${`Check ${profile.name}`}
          onClick=${async () => {
            await checkProfile(profile);
            await reload();
          }}
          ><${Icon} name="check"
        /><//>
      <//>
      <${ActionButton}
        class="small danger"
        onClick=${() => removeProfile(profile)}
        ><${Icon} name="trash" />Remove<//
      >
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
  /** Closes the dialog and reloads. */
  const close = () => {
    setEditing(null);
    void reload();
  };

  return html`<div class="stack">
    <div class="row end">
      <${CliCommands}
        commands=${["vespiary git profiles add bot --user-name 'Bot' --email bot@example.com --signing ssh --default"]}
      />
      <button type="button" class="primary" onClick=${() => setEditing({})}>
        <${Icon} name="plus" />Add profile
      </button>
    </div>
    <${Loaded}
      empty=${!loading && profiles.length === 0}
      fallback=${html`<${Card}><${Empty} title="No profiles yet">Without one, commits use each node’s executor.gitUser. A default profile applies on every node, satellites included.<//><//>`}
    >
      <${DataTable}
        busy=${loading}
        card=${true}
        caption="Git profiles"
        columns=${['Profile', 'Commits as', 'Signing', 'Last check', ACTIONS_COLUMN]}
      >
        ${profiles.map(profile => html`<${ProfileRow} key=${profile.id} profile=${profile} edit=${() => setEditing(profile)} reload=${reload} />`)}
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
