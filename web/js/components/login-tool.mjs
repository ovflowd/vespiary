import { signal } from '@preact/signals';
import { useState } from 'preact/hooks';

import { api } from '../lib/api.mjs';
import { useResource } from '../lib/hooks.mjs';
import { html } from '../lib/html.mjs';
import { isAdmin } from '../lib/rights.mjs';
import { CopyCommand, CopyValue } from './buttons.mjs';
import { SkeletonText } from './skeleton.mjs';
import { Badge, ErrorNotice, Spinner } from './ui.mjs';

/** @import { Markup } from '../types.d.ts' */
/** @typedef {{id:string, installed:boolean, message:string, command:string|null, canInstall:boolean}} Tool */

export const installation = signal(0);
/** @type {Promise<{tools:Tool[]}> | undefined} */
let pending;

/**
 * Shares one request across cards mounted together, without caching a
 * previous visit's PATH when opening a sign-in.
 *
 * @returns {Promise<{tools:Tool[]}>} The CLIs on this node
 */
const inspect = async () => {
  pending ??= api.get('/login-tools');
  try {
    const result = await pending;
    return result;
  } finally {
    pending = undefined;
  }
};

/**
 * Shows an install command to everyone and lets owners run it here.
 *
 * @param {{tool:Tool, compact?:boolean, owner?:boolean}} props - Missing CLI and presentation
 * @returns {Markup} Badge or sign-in instructions
 */
export const MissingTool = ({ tool, compact, owner = isAdmin() }) => {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(/** @type {Error|null} */ (null));
  /** Rechecks open cards and sign-ins once the node confirms installation. */
  const install = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.post(`/login-tools/${encodeURIComponent(tool.id)}`);
      installation.value++;
    } catch (caught) {
      setError(/** @type {Error} */ (caught));
    } finally {
      setBusy(false);
    }
  };
  return html`<div class=${compact ? 'row' : 'stack'} aria-live="polite">
    ${
      tool.command && compact
        ? html`<${Badge} tone="warn" detail=${tool.message}>Not installed<//>
            <${CopyCommand}
              command=${tool.command}
              name=${`Copy install command for ${tool.id}`}
            />`
        : html`<p>${tool.message}</p>
            ${tool.command && html`<${CopyValue} value=${tool.command} />`}`
    }
    ${owner && tool.command && tool.canInstall ? html`<button aria-label=${`Install ${tool.id}`} class=${compact ? 'small' : 'primary'} type="button" disabled=${busy} aria-busy=${busy} onClick=${install}>${busy ? html`<${Spinner} />Installing…` : 'Install'}</button>` : null}
    ${!compact ? html`<button type="button" disabled=${busy} onClick=${() => installation.value++}>Check again</button>` : null}
    <${ErrorNotice} error=${error} />
  </div>`;
};

/**
 * Replaces the sign-in controls until their CLI is available. Without
 * children, shows only the missing badge on an account.
 *
 * @param {{id:string, children?:Markup}} props - CLI and sign-in controls
 * @returns {Markup} The applicable controls
 */
export const LoginTool = ({ id, children }) => {
  const check = useResource(inspect, [installation.value]);
  if (check.error) {
    return children
      ? html`<${ErrorNotice} error=${check.error} retry=${check.reload} />`
      : null;
  }
  if (!check.data) {
    return children
      ? html`<${SkeletonText} count=${1} label="Checking installation…" />`
      : null;
  }
  const tool = check.data.tools.find(entry => entry.id === id);
  return tool && !tool.installed
    ? html`<${MissingTool} key=${id} tool=${tool} compact=${!children} />`
    : (children ?? null);
};

/**
 * Only the host's own device flow needs a Git CLI.
 *
 * @param {{method:string,hostType:string,children?:Markup}} props - Account fields and controls
 * @returns {Markup} Git sign-in check
 */
export const GitLoginTool = ({ method, hostType, children }) =>
  method === 'cli'
    ? html`<${LoginTool} id=${hostType === 'github' ? 'gh' : 'glab'}
        >${children}<//
      >`
    : (children ?? null);
