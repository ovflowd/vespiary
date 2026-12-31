import { useRef, useState } from 'preact/hooks';

import { confirmAction } from '../../components/dialog.mjs';
import {
  ArgumentsField,
  EnvironmentField,
} from '../../components/launch-fields.mjs';
import { safeHref } from '../../components/markdown/urls.mjs';
import { Card } from '../../components/ui/card.mjs';
import { downloadBlob } from '../../lib/download.mjs';
import { html } from '../../lib/html.mjs';
import { useCatalogDraft } from './catalog-draft.mjs';
import { ChangedNotice, useReview } from './catalog-review.mjs';

/** @import { Markup } from '../../types.d.ts' */
/** @import { RefObject } from 'preact' */
/**
 * @param {{rows:any[]}} props - Verified chain
 * @returns {Markup} Installation records with expandable details
 */
export const History = ({ rows }) =>
  html`<${Card} title="Installation history">
    ${
      rows.length
        ? rows.toReversed().map(
            row =>
              html`<details>
                <summary>
                  ${new Date(row.at).toLocaleString()} · ${row.hub} ·
                  ${row.kind} ${row.name} ${row.version}
                </summary>
                <pre>${JSON.stringify(row, null, 2)}</pre>
              </details>`
          )
        : 'No installations recorded.'
    }
  <//>`;

/** @param {string} name - Hub
 * @param {string} bundle - Encoded tar */
export function download(name, bundle) {
  const blob = new Blob([Uint8Array.from(atob(bundle), c => c.charCodeAt(0))]);
  downloadBlob(blob, `${name}.tar`);
}

/** What removing an item deletes, by kind. */
const REMOVED = /** @type {Record<string, string>} */ ({
  servers:
    'Its project settings, tool policies and approval are deleted. To use it again, you must add and approve it again.',
  skills: 'Its project settings and approval are deleted.',
  hubs: 'Its address, key and trust setting are deleted. Installed servers and skills stay.',
});

/**
 * Runs owner actions, asking first before one that removes something.
 *
 * @template T
 * @param {(input: any) => Promise<T>} apply - Runs an action
 * @returns {(input: any) => Promise<T | false>} Runs it, or answers false when
 * the owner backs out
 */
export const confirmRemovals = apply => async input => {
  if (input.action === 'remove') {
    const ok = await confirmAction({
      title: `Remove ${input.name}?`,
      body: REMOVED[input.kind],
      confirmLabel: 'Remove',
      danger: true,
    });
    if (!ok) {
      return false;
    }
  }
  return apply(input);
};

/** @param {{initial:any,entityId?:string,locked?:boolean,apply:(input:any)=>void}} props - Owner action
 * @returns {Markup} The JSON editor with its conflict notice and apply control
 */
export const Editor = ({ initial, apply, entityId, locked }) => {
  const { text, action, editText, edit, conflict, buffers, pending } =
    useCatalogDraft(initial, entityId);
  const [error, fail] = useState('');
  /** Submit only valid JSON. */
  const submit = () => {
    if (action === undefined) {
      fail('Enter valid JSON');
      return;
    }
    fail('');
    apply(action);
  };
  const server = action?.server;
  const stdio = server?.transport === 'stdio';
  const busy = Object.values(buffers).some(Boolean);
  return html`${
      stdio &&
      Array.isArray(server.args) &&
      server.args.every(item => typeof item === 'string') &&
      html` <${ArgumentsField}
        label="Arguments"
        value=${server.args}
        pending=${pending('args')}
        onChange=${(/** @type {string[]} */ args) => edit({ ...action, server: { ...server, args } })}
      />`
    }
    ${
      stdio &&
      server.env &&
      typeof server.env === 'object' &&
      !Array.isArray(server.env) &&
      Object.values(server.env).every(item => typeof item === 'string') &&
      html` <${EnvironmentField}
        label="Environment variables"
        references
        value=${server.env}
        pending=${pending('env')}
        onChange=${(/** @type {Record<string,string>} */ env) => edit({ ...action, server: { ...server, env } })}
      />`
    }
    ${busy && html`<p class="hint">Finish or clear the pending entry before editing JSON or applying the action.</p>`}
    <label
      >Catalog action (JSON)<textarea
        rows="12"
        readonly=${busy}
        value=${text}
        onInput=${(/** @type {any} */ e) => editText(e.target.value)}
      ></textarea>
    </label>
    ${error}${conflict}<button
      disabled=${locked || !!conflict || busy}
      onClick=${submit}
    >
      Apply action
    </button>`;
};

export const unsignedWarning =
  'Skills are instructions agents will follow. No trusted publisher vouches for these instructions.';

/**
 * Keep the current editor open while inspecting a source.
 * @param {string | undefined} url - Published source
 * @param {string} label - Link text
 * @returns {Markup} An HTTPS link to the source, or null
 */
export function sourceLink(url, label) {
  const href = url && safeHref(url);
  return href?.startsWith('https://')
    ? html`<a href=${href} target="_blank" rel="noopener noreferrer"
        >${label} ↗</a
      >`
    : null;
}

/**
 * Holds the owner to the source he sees while somebody else saves another one.
 *
 * @param {any} saved - The hub as saved now
 * @param {boolean} visible - Whether he can see it
 * @param {(input:any)=>Promise<boolean>|void} apply - Resolves to whether it worked
 * @returns {{ hub: any; changed: boolean; save: (input: any) => Promise<void>; settings: RefObject<HTMLDetailsElement | null>; show: () => void; }} The hub under review, with its save and show controls.
 */
function useSourceReview(saved, visible, apply) {
  const { source } = saved;
  const { shown, changed, accept, restart } = useReview(
    saved,
    JSON.stringify(source),
    visible
  );
  const [saving, setSaving] = useState(false);
  /** @param {any} input - What he saves himself needs no second review */
  const save = async input => {
    setSaving(true);
    const done = await apply(input);
    if (done) {
      restart();
    }
    setSaving(false);
  };
  const settings = useRef(/** @type {HTMLDetailsElement | null} */ (null));
  /** Goes on with the new source, which the settings show in full. */
  const show = () => {
    accept();
    settings.current?.setAttribute('open', '');
    settings.current?.querySelector('summary')?.focus();
  };
  return { hub: shown, changed: changed && !saving, save, settings, show };
}

/**
 * @param {{source:any,locked:boolean,save:(input:any)=>void}} props - Hub without a key, and whether another one is saved than he sees
 * @returns {any} Markup for the warning and its button.
 */
const UnsignedTrust = ({ source, locked, save }) =>
  html`<strong>${unsignedWarning}</strong>
    <button
      disabled=${locked}
      onClick=${() => save({ action: 'hub', hub: { ...source, trustUnsigned: !source.trustUnsigned } })}
    >
      ${source.trustUnsigned ? 'Stop trusting unsigned content' : 'Trust unsigned content'}
      for ${source.name}
    </button>`;

/** @param {{hub:any,visible?:boolean,apply:(input:any)=>Promise<boolean>|void}} props - Owner-selected source, and whether its dialog is open
 * @returns {Markup} Mirror details and management controls
 */
export const Mirror = ({ hub: saved, visible = true, apply }) => {
  const { hub, changed, save, settings, show } = useSourceReview(
    saved,
    visible,
    apply
  );
  const { name, url } = hub.source;
  const [error, set] = useState('');
  /** @param {Event} event - Local archive selection */
  const load = event => {
    const file = /** @type {HTMLInputElement} */ (event.target).files?.[0];
    if (!file) {
      return;
    }
    if (file.size > 526000) {
      set('Bundle too large');
      return;
    }
    set('');
    const reader = new FileReader();
    reader.addEventListener('load', () =>
      apply({
        action: 'import',
        name,
        bundle: String(reader.result).split(',')[1],
      })
    );
    reader.addEventListener('error', () => set('Cannot read bundle'));
    reader.readAsDataURL(file);
  };
  return html`<section class="stack hub-source">
    <h3>${name}</h3>
    ${changed ? html`<${ChangedNotice} what="source" onShow=${show} />` : null}
    ${sourceLink(url, `Open ${name} source`)}
    ${hub.signer && hub.signer !== 'unsigned' ? html`<pre>Verified ${hub.signer}</pre>` : html`<strong>${hub.source.keys || hub.source.key ? 'Awaiting signed index' : 'Unsigned hub — publisher identity is unverified.'}</strong>`}
    ${!hub.source.keys && !hub.source.key ? html`<${UnsignedTrust} source=${hub.source} locked=${changed} save=${save} />` : null}
    ${url !== 'offline' ? html`<button onClick=${() => apply({ action: 'refresh', name })}>Refresh and verify index</button>` : null}
    ${hub.index ? html`<button onClick=${() => apply({ action: 'export', name })}>Export bundle</button>` : null}
    <label
      >Import bundle for ${name}<input
        type="file"
        accept=".tar"
        onChange=${load} /></label
    >${error}
    <details ref=${settings}>
      <summary>Edit trust and source</summary>
      <${Editor}
        initial=${{ action: 'hub', hub: hub.source }}
        locked=${changed}
        apply=${save}
      />
    </details>
    <button onClick=${() => apply({ action: 'remove', kind: 'hubs', name })}>
      Remove hub
    </button>
  </section>`;
};
