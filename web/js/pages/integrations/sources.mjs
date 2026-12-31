import { useState } from 'preact/hooks';

import { Modal } from '../../components/dialog.mjs';
import { SelectField } from '../../components/fields/select-field.mjs';
import { SectionHeader } from '../../components/ui/section-header.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { confirmRemovals, Mirror, download, sourceLink } from './hubs.mjs';

/** @import { Markup } from '../../types.d.ts' */

const defaults = [
  ['ollama', 'Models · Ollama Library', 'https://ollama.com/library'],
  [
    'vespiary',
    'Skills · Vespiary signed collection',
    'https://github.com/ovflowd/vespiary',
  ],
  [
    'registry',
    'MCP servers · Official MCP Registry',
    'https://registry.modelcontextprotocol.io/',
  ],
];

/**
 * @param {{apply:(input:any)=>void}} props - Owner action
 * @returns {Markup} The form for adding a catalog hub
 */
const HubForm = ({ apply }) => {
  const [kind, select] = useState('mixed');
  /** @param {Event} event - New source */
  const save = event => {
    event.preventDefault();
    const fields = new FormData(
      /** @type {HTMLFormElement} */ (event.currentTarget)
    );
    const key = String(fields.get('key')).trim();
    apply({
      action: 'hub',
      hub: {
        name: fields.get('name'),
        url: fields.get('url'),
        kind,
        ...(key ? { key } : {}),
      },
    });
  };
  return html`<form class="stack" onSubmit=${save}>
    <label
      >Name<input name="name" required pattern="[a-z][a-z0-9\\-]{0,62}"
    /></label>
    <label
      >URL<input
        name="url"
        required
        placeholder="HTTPS index, absolute directory or offline"
    /></label>
    <${SelectField}
      label="Kind"
      value=${kind}
      onChange=${select}
      options=${[
        { value: 'mixed', label: 'Skills and MCP servers' },
        { value: 'skills', label: 'Skills' },
        { value: 'servers', label: 'MCP servers' },
      ]}
    />
    <label
      >Ed25519 public key (PEM)<textarea rows="4" name="key"></textarea>
    </label>
    <p>
      Without a key, publisher identity is unverified. Unsigned skills require
      separate trust and approval.
    </p>
    <button class="primary">Add hub</button>
  </form>`;
};

/**
 * @param {{set:(open:string)=>void}} props - Opens one of the two dialogs
 * @returns {any} Markup for the hub buttons.
 */
const HubActions = ({ set }) =>
  html`<${SectionHeader}
    description="Tools, skills and models to connect or install."
  >
    <button onClick=${() => set('manage')}>Manage hubs</button>
    <button onClick=${() => set('add')}>Add hub</button>
  <//>`;

/**
 * @param {{data:any,reload:()=>Promise<void>,visible?:boolean}} props - Catalog and refresh
 * @returns {Markup} Source management controls and the selected source content
 */
export const Sources = ({ data, reload, visible = true }) => {
  const [open, set] = useState('');
  const [message, report] = useState('');
  const [added, setAdded] = useState(0);
  /** Clear feedback when returning to the sources list. */
  const close = () => {
    set('');
    report('');
  };
  /** @param {any} input - Hub control
   * @param {boolean} [adding] - Submit a new hub
   * @returns {Promise<boolean>} Whether the change was saved.
   */
  const apply = async (input, adding) => {
    try {
      if (adding && Object.hasOwn(data.hubs ?? {}, input.hub.name)) {
        throw new Error('Hub name already in use');
      }
      const result = await api.post('/mcp-servers', input);
      if (adding) {
        setAdded(count => count + 1);
      }
      if (result.bundle) {
        download(input.name, result.bundle);
      }
      await reload();
      set('manage');
      report('Catalog updated');
      return true;
    } catch (error) {
      report(String(error));
      return false;
    }
  };
  return html` ${visible ? html`<${HubActions} set=${set} />` : null}
    <${Modal}
      open=${visible && open === 'add'}
      title="Add hub"
      onClose=${close}
      keepMounted
    >
      <div role="status">${message}</div>
      <${HubForm}
        key=${added}
        apply=${(/** @type {any} */ input) => apply(input, true)}
      />
    <//>
    <${Modal}
      open=${visible && open === 'manage'}
      title="Manage hubs"
      onClose=${close}
      focusClose
      keepMounted
    >
      <div role="status">${message}</div>
      <${HubSettings} ...${{ data, apply, visible: open === 'manage' }} />
    <//>`;
};

/** @param {{data:any,visible:boolean,apply:(input:any)=>Promise<boolean>}} props - Configured hubs, whether they are on screen, and controls
 * @returns {Markup} Default hub settings and mirror controls
 */
const HubSettings = ({ data, visible, apply }) =>
  html`<div class="stack">
    <h3>Default hubs</h3>
    ${defaults.map(([name, label, url]) => {
      const enabled = data.sources?.[name] !== false;
      return html`<div class="row control-row between">
        ${sourceLink(url, label)}
        <button
          onClick=${() => apply({ action: 'source', name, enabled: !enabled })}
        >
          ${enabled ? 'Disable' : 'Enable'} ${name}
        </button>
        ${name === 'registry' && enabled ? html`<button onClick=${() => apply({ action: 'sync', name })}>Refresh MCP Registry</button>` : null}
      </div>`;
    })}
    <p>
      Ollama uses the bundled model list and node API. Refresh the registry to
      load its latest directory page. Review licenses before installation.
    </p>
    ${Object.values(data.hubs ?? {}).map(hub => html`<${Mirror} key=${hub.source.name} hub=${hub} visible=${visible} apply=${confirmRemovals(apply)} />`)}
  </div>`;
