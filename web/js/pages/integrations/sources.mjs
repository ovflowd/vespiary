import { useState } from 'preact/hooks';

import { Modal } from '../../components/dialog.mjs';
import { SelectField } from '../../components/fields.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { Mirror, download } from './hubs.mjs';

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

/** @param {{apply:(input:any)=>void}} props - Owner action */
export const HubForm = ({ apply }) => {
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

/** @param {{data:any,reload:()=>Promise<void>}} props - Catalog and refresh */
export const Sources = ({ data, reload }) => {
  const [open, set] = useState('');
  const [message, report] = useState('');
  /** @param {any} input - Hub control */
  const apply = async input => {
    try {
      if (open === 'add' && Object.hasOwn(data.hubs ?? {}, input.hub.name)) {
        throw new Error('Hub name already in use');
      }
      const result = await api.post('/mcp-servers', input);
      if (result.bundle) {
        download(input.name, result.bundle);
      }
      await reload();
      set('manage');
      report('Catalog updated');
    } catch (error) {
      report(String(error));
    }
  };
  return html`<div class="row">
    <${DefaultLinks} data=${data} />
    <button onClick=${() => set('manage')}>Manage hubs</button>
    <button onClick=${() => set('add')}>Add hub</button>
    <${Modal}
      open=${!!open}
      title=${open === 'add' ? 'Add hub' : 'Manage hubs'}
      onClose=${() => {
        set('');
        report('');
      }}
    >
      <div role="status">${message}</div>
      ${
        open === 'add'
          ? html`<${HubForm} apply=${apply} />`
          : html`<div class="stack">
              <h3>Default hubs</h3>
              ${defaults.map(([name, label, url]) => {
                const enabled = data.sources?.[name] !== false;
                return html`<div class="row between">
                  <a href=${url}>${label} ↗</a>
                  <button
                    onClick=${() => apply({ action: 'source', name, enabled: !enabled })}
                  >
                    ${enabled ? 'Disable' : 'Enable'} ${name}
                  </button>
                  ${name === 'registry' && enabled ? html`<button onClick=${() => apply({ action: 'sync', name })}>Refresh MCP Registry</button>` : null}
                </div>`;
              })}
              <p>
                Ollama uses the bundled model list and node API. Refresh the
                registry to load its latest directory page. Review licenses
                before installation.
              </p>
              ${Object.values(data.hubs ?? {}).map(hub => html`<${Mirror} hub=${hub} apply=${apply} />`)}
            </div>`
      }
    <//>
  </div>`;
};

/** @param {{data:any}} props - Enabled sources */
const DefaultLinks = ({ data }) => html`
  <strong>Hubs</strong>
  ${defaults.filter(([name]) => data.sources?.[name] !== false).map(([, label, url]) => html`<a class="small" href=${url}>${label} ↗</a>`)}
`;
