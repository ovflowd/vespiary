import { useState } from 'preact/hooks';

import { SubmitButton } from '../../components/buttons/submit-button.mjs';
import { CliCommands } from '../../components/cli-commands.mjs';
import { Modal } from '../../components/dialog.mjs';
import { CheckField } from '../../components/fields/check-field.mjs';
import { Fieldset } from '../../components/fields/fieldset.mjs';
import { FormActions } from '../../components/fields/form-actions.mjs';
import { SelectField } from '../../components/fields/select-field.mjs';
import { TextField } from '../../components/fields/text-field.mjs';
import { Notice } from '../../components/notice.mjs';
import { Snippet } from '../../components/snippet.mjs';
import { FormError } from '../../components/ui/form-error.mjs';
import { api } from '../../lib/api.mjs';
import { DOCS_URL } from '../../lib/constants.mjs';
import { html } from '../../lib/html.mjs';
import { toast } from '../../lib/toast.mjs';

/** @import { Markup } from '../../types.d.ts' */

const DAY_SEC = 86_400;

/** How long a new node works, from its join. */
const EXPIRIES = [
  { value: '', label: 'Never' },
  { value: String(DAY_SEC), label: '1 day' },
  { value: String(7 * DAY_SEC), label: '7 days' },
  { value: String(30 * DAY_SEC), label: '30 days' },
  { value: String(90 * DAY_SEC), label: '90 days' },
];

/** What a new node may do, with where each runs. */
const CAPABILITIES = /** @type {const} */ ([
  [
    'agents',
    'Agents',
    'Runs agent jobs on Linux. On a Mac, local models only.',
  ],
  ['runners', 'Runners', 'Hosts runner pools. Linux only.'],
  [
    'files',
    'Files',
    'Shares the folders named in its own config. Any platform.',
  ],
]);

/**
 * The capability checkboxes of a new node.
 *
 * @param {{ value: string[], onChange: (value: string[]) => void }} props
 * - The capabilities picked and the change handler
 * @returns {Markup} The fieldset
 */
const CapabilityChoice = ({ value, onChange }) =>
  html`<${Fieldset} legend="What it does">
    ${CAPABILITIES.map(
      ([capability, label, hint]) =>
        html`<${CheckField}
          label=${label}
          hint=${hint}
          checked=${value.includes(capability)}
          onChange=${(/** @type {boolean} */ on) =>
            onChange(
              on
                ? [...value, capability]
                : value.filter(item => item !== capability)
            )}
        />`
    )}
  <//>`;

/**
 * The quicker way for a machine the person can open over SSH.
 *
 * @returns {Markup} The command, which runs in their terminal only
 */
const OverSsh = () =>
  html`<p class="muted small">
    If you can open a Linux machine with <code>ssh</code>, run
    <code>vespiary nodes add ${'<name>'} --ssh ${'<host>'}</code> in your
    terminal instead. It installs Vespiary there and joins the machine, also
    when the machine cannot open this primary.
  </p>`;

/**
 * The form that names the new node and creates its join code.
 *
 * @param {{ onCreated: (created: any) => void, onCancel: () => void }} props
 * - What to do with the new token and command, and how to back out
 * @returns {Markup} The form's fields and buttons
 */
const AddNodeForm = ({ onCreated, onCancel }) => {
  const [name, setName] = useState('');
  const [ttl, setTtl] = useState('');
  const [capabilities, setCapabilities] = useState(['agents']);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(/** @type {string | null} */ (null));

  /** Creates the token and hands it over, once. */
  const submit = async () => {
    setBusy(true);
    setError(null);

    try {
      const created = await api.post('/nodes/join-tokens', {
        name: name.trim() || undefined,
        ttlSec: ttl ? Number(ttl) : null,
        capabilities,
      });

      toast(`Token ${created.token.label} created.`, 'ok');
      onCreated({ ...created, name: name.trim() });
    } catch (caught) {
      setError(/** @type {Error} */ (caught).message);
    } finally {
      setBusy(false);
    }
  };

  return html`<form
    class="stack"
    onSubmit=${(/** @type {SubmitEvent} */ event) => {
      event.preventDefault();
      void submit();
    }}
  >
    <p class="muted small">
      The new machine joins with a <code>node</code> token over HTTPS. By
      default, satellites connect over an outbound tunnel and need no open port.
      Each satellite’s card on the Nodes page shows its tunnel status.
    </p>
    <${OverSsh} />
    <${TextField}
      label="Name"
      value=${name}
      onInput=${setName}
      placeholder="gpu-box"
      hint="Leave blank to use the new machine’s short hostname. A name you enter also labels the token."
    />
    <${CapabilityChoice} value=${capabilities} onChange=${setCapabilities} />
    <${SelectField}
      label="Token expires"
      value=${ttl}
      onChange=${setTtl}
      options=${EXPIRIES}
      hint="The node stops working when its token expires. The time counts from when the machine joins."
    />
    <${FormError} message=${error} />
    <${FormActions}>
      <button type="button" onClick=${onCancel}>Cancel</button>
      <${SubmitButton} busy=${busy}>Create token<//>
    <//>
  </form>`;
};

const INSTALL =
  'https://raw.githubusercontent.com/ovflowd/vespiary/main/scripts';
/**
 * @param {string} value - Shell argument
 * @returns {string} A shell argument enclosed in escaped single quotes
 */
const shell = value => `'${value.replaceAll("'", "'\\''")}'`;
/**
 * @param {string} value - PowerShell argument
 * @returns {string} A PowerShell expression that decodes the original argument
 */
const ps = value =>
  `([uri]::UnescapeDataString('${encodeURIComponent(value).replaceAll("'", '%27')}'))`;

/**
 * The join command, shown once: the code in it is not stored anywhere it could
 * be read back.
 *
 * @param {{ created: any, onDone: () => void }} props - The answer of POST
 * /nodes/join-tokens, and how to close
 * @returns {Markup} The command and what to do with it
 */
export const JoinCommand = ({ created, onDone }) =>
  html`<div class="stack">
    <${Notice} tone="warn" title="Shown once">
      Copy the command now. It adds one machine and stops working after 24
      hours. If you lose it, revoke the token under Security and add the node
      again.
    <//>
    <p>Choose one command for ${created.name || 'the new machine'}.</p>
    <${Snippet}
      text=${created.command}
      label="Copy command"
      filename="Linux · installed CLI"
    />
    <p>These installers join with Files only. Use Node.js 24.12 or newer.</p>
    <${Snippet}
      filename="macOS · Terminal"
      label="Copy macOS installer"
      text=${`installer=$(mktemp) && curl -fsSL ${INSTALL}/install.sh -o "$installer" && VESPIARY_JOIN_CODE=${shell(created.token.token)} sh "$installer" --prefix "$HOME/.local" -- --non-interactive --join ${shell(created.url)} --code env:VESPIARY_JOIN_CODE${created.name ? ` --node-name ${shell(created.name)}` : ''} --capabilities files && "$HOME/.local/bin/vespiary" install service --launchd && rm "$installer"`}
    />
    <${Snippet}
      filename="Windows · PowerShell"
      label="Copy Windows installer"
      text=${`& ([scriptblock]::Create((Invoke-RestMethod '${INSTALL}/install.ps1'))) -Join ${ps(created.url)}${created.name ? ` -Name ${ps(created.name)}` : ''} -Code ${ps(created.token.token)}`}
    />
    <p class="muted small">
      Keep the command private until the machine has joined. After that it opens
      nothing, so it can stay in your shell’s history. Only a machine with
      Vespiary 0.3 or older keeps using what is in it: delete it from the
      history there.
    </p>
    ${created.warnings.map(
      (/** @type {string} */ warning) =>
        html`<${Notice} tone="warn">${warning}<//>`
    )}
    <p class="muted small">
      Once it joins, the node appears on this page. For orchestrator failover
      rather than more capacity, run members on a shared PostgreSQL instead (<a
        href=${`${DOCS_URL}/cluster.md#members`}
        target="_blank"
        rel="noopener noreferrer"
        >cluster docs</a
      >).
    </p>
    <${FormActions}>
      <button type="button" class="primary" onClick=${onDone}>Done</button>
    <//>
  </div>`;

/**
 * The steps of adding a node: the form, then the command. It holds the new
 * token, and the dialog renders it only while open, so closing the dialog in
 * any way (Done, Cancel, the close button, Escape) forgets the token.
 *
 * @param {{ onClose: () => void }} props - How to close the dialog
 * @returns {Markup} The form, or the command once the token exists
 */
export const AddNodeFlow = ({ onClose }) => {
  const [created, setCreated] = useState(/** @type {any} */ (null));

  return created
    ? html`<${JoinCommand} created=${created} onDone=${onClose} />`
    : html`<${AddNodeForm} onCreated=${setCreated} onCancel=${onClose} />`;
};

/**
 * Adds a node: names it, picks what it does, creates its token and shows the
 * one command that joins it, once. It keeps no state of its own: the token
 * lives in `AddNodeFlow`, which the modal drops when it closes.
 *
 * @param {{ open: boolean, onClose: () => void }} props - Whether the dialog
 * is open, and how to close it
 * @returns {Markup} The dialog
 */
export const AddNodeDialog = ({ open, onClose }) =>
  html`<${Modal}
    open=${open}
    title="Add node"
    onClose=${onClose}
    wide=${true}
    actions=${html`<${CliCommands}
      commands=${[
        'vespiary nodes add [name] --capabilities agents',
        'vespiary nodes add [name] --ssh <host>',
      ]}
    />`}
  >
    <${AddNodeFlow} onClose=${onClose} />
  <//>`;
