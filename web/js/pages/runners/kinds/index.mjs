import { TextField } from '../../../components/fields/text-field.mjs';
import { html } from '../../../lib/html.mjs';
import { SlotTable } from '../slots.mjs';
import { claudeView } from './claude.mjs';
import { codexView } from './codex.mjs';
import { noCredential, noSecret, otherOptionErrors } from './defaults.mjs';
import { githubView } from './github.mjs';

/** @import { Markup } from '../../../types.d.ts' */
/**
 * @import {
 *   KindFieldsProps,
 *   KindView,
 *   PoolDraft,
 *   RunnerKind,
 * } from '../types.d.ts'
 */

/**
 * The options of a kind without a view, as JSON: what the CLI's
 * `--option key=value` sets.
 *
 * @param {KindFieldsProps} props - The form and its setters
 * @returns {Markup} The field
 */
const JsonOptions = ({ draft, setOption, errors }) =>
  html`<${TextField}
    label="Options (JSON)"
    multiline=${true}
    mono=${true}
    rows=${4}
    value=${draft.options.json ?? '{}'}
    onInput=${setOption('json')}
    error=${otherOptionErrors(errors)}
  />`;

/**
 * Nothing about the pool beyond what every pool shows.
 *
 * @returns {[string, Markup][]} No facts
 */
const noFacts = () => [];

/**
 * A pool's options as editable JSON.
 *
 * @param {any} pool - The pool, or null for a new one
 * @returns {Record<string, any>} The form's options
 */
const jsonOptions = pool => ({
  json: JSON.stringify(pool?.options ?? {}, null, 2),
});

/**
 * The options from the JSON field; text that is not an object is sent as
 * is, so the server says what is wrong with it.
 *
 * @param {PoolDraft} draft - The form
 * @returns {Record<string, unknown>} The options
 */
const parsedOptions = draft => {
  try {
    return JSON.parse(draft.options.json ?? '{}');
  } catch {
    return { json: draft.options.json };
  }
};

/**
 * What the dashboard shows for a kind it has no view for: its slots, and
 * its options as JSON. The API describes how its pools behave, so actions
 * and confirmations still say the right thing.
 *
 * @type {KindView}
 */
const genericView = {
  label: '',
  hint: '',
  usesLabel: false,
  facts: noFacts,
  Units: SlotTable,
  options: jsonOptions,
  credential: noCredential,
  Fields: JsonOptions,
  toOptions: parsedOptions,
  // Kinds without a view of their own take their secret from the CLI.
  toSecret: noSecret,
};

/** The views by kind id. */
const VIEWS = new Map([
  ['claude', claudeView],
  ['codex', codexView],
  ['github', githubView],
]);

/**
 * The view of a kind: its own, or the generic one named after it.
 *
 * @param {string} id - The kind id
 * @returns {KindView} The view
 */
export const kindView = id =>
  VIEWS.get(id) ?? { ...genericView, label: id, hint: `Runner kind ${id}.` };

/**
 * A kind the API does not list, for a pool that still has it (added by a
 * newer member of the cluster, or left by a downgrade). The API refuses
 * every action on it but removal once stopped, so its card offers only
 * that (`unknown`) and nothing counts as live work to confirm.
 *
 * @param {string} id - The kind id
 * @returns {RunnerKind} The kind
 */
export const unknownKind = id => ({
  id,
  title: id,
  experimental: false,
  shape: 'orchestrated',
  enabled: false,
  minVersion: '',
  mcp: false,
  unit: 'slot',
  work: 'session',
  liveStates: [],
  endingActions: [],
  restartLabel: 'Restart',
  restartForOptions: false,
  ending: '',
  secret: null,
  removal: `This revokes its MCP tokens. This node doesn’t know the kind ${id}, so it can’t tell what else removing the pool does.`,
  shrinkResets: null,
  unknown: true,
});
