import { signal } from '@preact/signals';
import { useState } from 'preact/hooks';

import { api } from '../lib/api.mjs';
import { providerLabel } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import { isAdmin } from '../lib/rights.mjs';
import { href } from '../lib/router.mjs';
import { useResource } from '../lib/use-resource.mjs';
import { CopyCommand } from './buttons/copy-command.mjs';
import { CopyValue } from './buttons/copy-value.mjs';
import { SkeletonText } from './skeleton.mjs';
import { Badge } from './ui/badge.mjs';
import { ErrorNotice } from './ui/error-notice.mjs';
import { Spinner } from './ui/spinner.mjs';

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
 * A program somebody set in the settings that this node does not have. There
 * is nothing to install, so it leads to the setting.
 *
 * @param {{id:string, compact?:boolean, owner:boolean}} props - Provider and presentation
 * @returns {Markup} What is wrong and where to change it
 */
const WrongProgram = ({ id, compact, owner }) => {
  const text = `The program set for ${providerLabel(id)} is not on this node.`;
  const link =
    owner &&
    html`<a class="setting-link" href=${href(`/settings/providers/${id}`)}
      >Change it in Settings</a
    >`;
  return compact
    ? html`<${Badge} tone="warn" detail=${text}>Program not found<//>${link}`
    : html`<p>${text}</p>
        ${link}`;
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
    ${!tool.command && html`<${WrongProgram} id=${tool.id} compact=${compact} owner=${owner} />`}
    ${
      tool.command &&
      (compact
        ? html`<${Badge} tone="warn" detail=${tool.message}>Not installed<//>
            <${CopyCommand}
              command=${tool.command}
              name=${`Copy install command for ${tool.id}`}
            />`
        : html`<p>${tool.message}</p>
            <${CopyValue} value=${tool.command} />`)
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
