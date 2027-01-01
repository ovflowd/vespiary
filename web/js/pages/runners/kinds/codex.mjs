import { SelectField } from '../../../components/fields/select-field.mjs';
import { html } from '../../../lib/html.mjs';
import { CodexInstances, CodexNote } from './codex-instances.mjs';
import { noCredential, noSecret } from './defaults.mjs';

/** @import { Markup } from '../../../types.d.ts' */
/** @import { KindFieldsProps, KindView, PoolDraft } from '../types.d.ts' */

/** How an instance's server runs, with what each choice means. */
const LAUNCHES = [
  {
    value: 'app-server',
    label:
      'app-server (pair devices from Vespiary, running turns finish when stopped)',
  },
  {
    value: 'foreground',
    label: 'foreground (the documented mode, no pairing from Vespiary)',
  },
];

/**
 * The Codex option: how each instance's server runs. Instances sign in to
 * ChatGPT one by one from their row, so there is no secret.
 *
 * @param {KindFieldsProps} props - The form and its setters
 * @returns {Markup} The field
 */
const CodexFields = ({ draft, setOption }) =>
  html`<${SelectField}
    label="Launch"
    value=${draft.options.launch ?? 'app-server'}
    onChange=${setOption('launch')}
    options=${LAUNCHES}
    hint="Each instance then signs in to its own ChatGPT account from its row."
  />`;

/**
 * What a Codex pool's card shows besides the node and desired state.
 *
 * @param {any} pool - The pool
 * @returns {[string, Markup][]} The facts
 */
const facts = pool => [
  ['Instances', `${pool.instances}, one ChatGPT login each`],
  ['Launch', pool.options?.launch ?? 'app-server'],
];

/**
 * The option values a form starts from: the pool's, else the default.
 *
 * @param {any} pool - The pool, or null for a new one
 * @returns {Record<string, any>} The options
 */
const options = pool => ({ launch: pool?.options?.launch ?? 'app-server' });

/**
 * The options to send.
 *
 * @param {PoolDraft} draft - The form
 * @returns {Record<string, unknown>} The options
 */
const toOptions = draft => ({ launch: draft.options.launch ?? 'app-server' });

/**
 * Codex remote control, experimental: each instance is one Codex server
 * signed in to one ChatGPT account and reachable from its paired devices.
 *
 * @type {KindView}
 */
export const codexView = {
  label: 'Codex',
  hint: 'Experimental. Each instance is one Codex server with its own ChatGPT login, reachable from the devices paired with it. Turn it on with runners.codex.enabled.',
  usesLabel: false,
  /**
   * Each instance has a log of its own.
   *
   * @param {any} pool - The pool
   * @returns {string} The first instance's log
   */
  logTarget: pool => `${pool.name}/1`,
  Note: CodexNote,
  facts,
  Units: CodexInstances,
  options,
  credential: noCredential,
  Fields: CodexFields,
  toOptions,
  // Each instance signs in to ChatGPT from its row.
  toSecret: noSecret,
};
