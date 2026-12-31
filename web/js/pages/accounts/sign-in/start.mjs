import { useState } from 'preact/hooks';

import { Disclosure } from '../../../components/disclosure.mjs';
import { FormActions } from '../../../components/fields/form-actions.mjs';
import { SelectField } from '../../../components/fields/select-field.mjs';
import { Icon } from '../../../components/icons.mjs';
import { html } from '../../../lib/html.mjs';

/** @import { Markup } from '../../../types.d.ts' */

/**
 * @param {{ flows?: { method: string, command?: string }[], command?: string } | undefined} info - Login instructions for the account
 * @param {string} method - Selected sign-in method
 * @returns {string | undefined} The matching command or the provider default
 */
export const loginCommand = (info, method) =>
  info?.flows?.find(flow => flow.method === method)?.command ?? info?.command;

/**
 * The provider's alternative to guided sign-in.
 *
 * @param {{ command: string }} props - The login command
 * @returns {Markup} The disclosure
 */
export const ManualCommand = ({ command }) =>
  html`<${Disclosure}
    icon="terminal"
    label="Run the login command by hand instead"
    command=${command}
  />`;

/**
 * The method picker and the start button, with the hand-run command as a
 * fallback on this node: it names the account's folder here.
 *
 * @param
 * {{ info: any, node?: { name: string }, onStart: (method: string) => void, busy: boolean }}
 * props - GET /accounts/:id/login, the other node it signs in on, the start
 * handler and whether it runs
 * @returns {Markup} The form
 */
export const StartForm = ({ info, node, onStart, busy }) => {
  /** @type {any[]} */
  const flows = info.flows ?? [];
  const [method, setMethod] = useState(flows[0]?.method ?? '');
  const options = flows.map(flow => ({
    value: flow.method,
    label: flow.label,
  }));

  return html`<div class="stack">
    ${
      flows.length > 1
        ? html`<${SelectField}
            label="How to sign in"
            value=${method}
            onChange=${setMethod}
            options=${options}
          />`
        : null
    }
    ${
      flows.length === 0
        ? html`<p>
            ${info.unguided ?? 'This provider has no guided sign-in.'}
          </p>`
        : html`<p>
            ${node?.name ?? 'The node'} runs the provider's sign-in and gives
            you a link to open on any device.
            ${node ? `The login stays on ${node.name}.` : 'Nothing opens on the server.'}
          </p>`
    }
    ${node ? null : html`<${ManualCommand} command=${loginCommand(info, method)} />`}
    ${
      flows.length > 0
        ? html`<${FormActions}>
            <button
              type="button"
              class="primary"
              disabled=${busy}
              onClick=${() => onStart(method)}
            >
              <${Icon} name="login" />Start sign-in
            </button>
          <//>`
        : null
    }
  </div>`;
};
