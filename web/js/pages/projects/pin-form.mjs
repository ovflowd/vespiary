import { useState } from 'preact/hooks';

import { useDialogSubmit } from '../../components/dialog.mjs';
import { TextField } from '../../components/fields/text-field.mjs';
import { FormFooter } from '../../components/forms/form-footer.mjs';
import { SubmitForm } from '../../components/forms/submit-form.mjs';
import { SkeletonCard } from '../../components/skeleton.mjs';
import { ErrorNotice } from '../../components/ui/error-notice.mjs';
import { Loaded } from '../../components/ui/loaded.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { pickedKey, preferredKey } from '../../lib/project-sources.mjs';
import { toast } from '../../lib/toast.mjs';
import { useResource } from '../../lib/use-resource.mjs';

/** @import { Resource, Markup } from '../../types.d.ts' */
/**
 * @typedef {{type: string; fingerprint: string}} HostKey
 */
/** @typedef {{keys: HostKey[]; pinned?: HostKey}} HostKeyScan */

/**
 * The scanned keys as radio buttons.
 *
 * @param {{ host: string, keys: { type: string, fingerprint: string }[], selected: string, onChoose: (fingerprint: string) => void }}
 * props - The server, its keys, the chosen fingerprint and the change handler
 * @returns {Markup} The choices
 */
const KeyChoices = ({ host, keys, selected, onChoose }) =>
  html`<fieldset class="stack">
    <legend>Keys ${host} offers</legend>
    ${keys.map(
      key =>
        html`<label class="row">
          <input
            type="radio"
            name="host-key"
            value=${key.fingerprint}
            checked=${selected === key.fingerprint}
            onChange=${() => onChoose(key.fingerprint)}
          />
          <span>${key.type}</span>
          <code class="small">${key.fingerprint}</code>
        </label>`
    )}
  </fieldset>`;

/**
 * @param {string} id - Encoded remote ID
 * @returns {Resource<HostKeyScan> & {replace: (value: HostKeyScan) => void}}
 * The server's offered SSH host keys and the currently pinned key
 */
const useScan = id =>
  useResource(
    signal => api.post(`/sources/remotes/${id}/scan`, {}, { signal }),
    [id]
  );

/**
 * Pins one of the host keys a server offers: every scanned key is listed,
 * and an admin who has the server's fingerprint can paste it instead.
 * POST /sources/remotes/:id/scan, then /pin.
 *
 * @param {{ remote: any, onDone: () => void, onCancel: () => void }} props
 * - The remote, and what to do once pinned or cancelled
 * @returns {Markup} The form
 */
export const PinForm = ({ remote, onDone, onCancel }) => {
  const id = encodeURIComponent(remote.id);
  const scan = useScan(id);
  /** @type {{ type: string, fingerprint: string }[]} */
  const keys = scan.data?.keys ?? [];
  const [chosen, setChosen] = useState('');
  const [pasted, setPasted] = useState('');
  const selected = chosen || preferredKey(keys);
  const form = useDialogSubmit(
    async () => {
      const fingerprint = pickedKey(keys, { chosen: selected, pasted });

      if (!fingerprint) {
        throw new Error(
          `${remote.host} does not offer ${pasted.trim()}. Do not pin until you know why.`
        );
      }

      await api.post(`/sources/remotes/${id}/pin`, { fingerprint });
      return fingerprint;
    },
    fingerprint => {
      toast(`Pinned ${fingerprint}.`, 'ok');
      onDone();
    }
  );

  return html`<${SubmitForm} submission=${form}>
    <${ErrorNotice} error=${scan.error} retry=${scan.reload} />
    <${Loaded}
      loading=${scan.loading}
      skeleton=${html`<${SkeletonCard} shape="form" label="Reading host keys" />`}
      empty=${keys.length === 0}
      fallback=${html`<p class="muted">The server offered no host key.</p>`}
    >
      <p class="muted">
        Before pinning, compare the fingerprint with the server's own (run
        <code>ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub</code> on it).
        ${scan.data?.pinned ? ` The key pinned now is ${scan.data.pinned.fingerprint}.` : ''}
      </p>
      <${KeyChoices}
        host=${remote.host}
        keys=${keys}
        selected=${selected}
        onChoose=${setChosen}
      />
      <${TextField}
        label="Or paste the fingerprint you expect"
        value=${pasted}
        onInput=${setPasted}
        mono=${true}
        placeholder="SHA256:…"
        hint="It must be one the server offers now."
      />
    <//>
    <${FormFooter}
      ...${form}
      label=${scan.data?.pinned ? 'Re-pin' : 'Pin'}
      onCancel=${onCancel}
    />
  <//>`;
};
