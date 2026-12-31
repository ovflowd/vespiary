import { CheckField } from '../../../components/fields/check-field.mjs';
import { SelectField } from '../../../components/fields/select-field.mjs';
import { TextField } from '../../../components/fields/text-field.mjs';
import { FormError } from '../../../components/ui/form-error.mjs';
import { numberInput } from '../../../lib/format.mjs';
import { html } from '../../../lib/html.mjs';
import { capitalized, SlotTable } from '../slots.mjs';
import { optionsOf, otherOptionErrors } from './defaults.mjs';

/** @import { Markup } from '../../../types.d.ts' */
/** @import { KindFieldsProps, KindView, PoolDraft } from '../types.d.ts' */

/** The options a form has, with the server's defaults. */
const DEFAULTS = {
  hookConcurrency: 4,
  hookTimeoutSec: 60,
  expectedSpawnSec: 120,
  minIdle: 0,
  logLevel: 'info',
  keepImages: false,
};

/** The numeric options and their labels. */
const NUMBERS = /** @type {const} */ ([
  ['hookConcurrency', 'Sessions starting at once'],
  ['hookTimeoutSec', 'Spawn hook timeout (seconds)'],
  ['expectedSpawnSec', 'Expected start time (seconds)'],
  ['minIdle', 'Slots kept idle and ready'],
]);

/**
 * The Claude options and the environment secret, and what the server
 * refused that no field shows. The secret is needed to add a pool; when
 * changing one, an empty field keeps the stored secret.
 *
 * @param {KindFieldsProps} props - The form and its setters
 * @returns {Markup} The fields
 */
const ClaudeFields = ({
  draft,
  setOption,
  setCredential,
  pool,
  kind,
  errors,
}) =>
  html`<${TextField}
      label=${capitalized(kind?.secret?.label ?? 'secret')}
      type="password"
      mono=${true}
      value=${draft.credential.secret ?? ''}
      onInput=${setCredential('secret')}
      required=${pool === null}
      error=${errors.secret}
      hint=${
        pool === null
          ? 'From the claude.ai environment settings. Stored encrypted and never shown again. Only the orchestrator gets it.'
          : 'Leave empty to keep the stored secret.'
      }
    />
    <div class="form-grid">
      ${NUMBERS.map(
        ([key, label]) =>
          html`<${TextField}
            label=${label}
            type="number"
            inputmode="numeric"
            value=${String(draft.options[key] ?? '')}
            onInput=${setOption(key)}
            error=${errors[`options.${key}`]}
          />`
      )}
    </div>
    <${SelectField}
      label="Log level"
      value=${draft.options.logLevel ?? 'info'}
      onChange=${setOption('logLevel')}
      options=${['info', 'debug']}
    />
    <${CheckField}
      label="Keep container images between sessions"
      hint="Faster starts, but images one session pulls are visible to the next."
      checked=${Boolean(draft.options.keepImages)}
      onChange=${setOption('keepImages')}
    />
    <${FormError}
      message=${otherOptionErrors(errors, { shown: NUMBERS.map(([key]) => key) })}
    />`;

/**
 * The options to send: numbers as typed, so the server reports a bad one.
 *
 * @param {PoolDraft} draft - The form
 * @returns {Record<string, unknown>} The options
 */
const toOptions = draft => ({
  ...Object.fromEntries(
    NUMBERS.map(([key]) => [
      key,
      numberInput(String(draft.options[key] ?? ''), DEFAULTS[key]),
    ])
  ),
  logLevel: draft.options.logLevel ?? 'info',
  keepImages: Boolean(draft.options.keepImages),
});

/**
 * What a Claude pool's card shows besides the node and desired state.
 *
 * @param {any} pool - The pool
 * @returns {[string, Markup][]} The facts
 */
const facts = pool => [
  ['Sessions', `${pool.status?.busy ?? 0} of ${pool.instances} slots`],
  ['Secret', pool.hasSecret ? `Set (version ${pool.secretVersion})` : 'None'],
];

/**
 * The option values a form starts from: the pool's, else the defaults.
 *
 * @param {any} pool - The pool, or null for a new one
 * @returns {Record<string, any>} The options
 */
const options = pool => optionsOf(pool, DEFAULTS);

/**
 * The secret to send: the typed environment secret, or none to keep it.
 *
 * @param {PoolDraft} draft - The form
 * @returns {string | undefined} The secret
 */
const toSecret = draft => draft.credential.secret?.trim() || undefined;

/**
 * The secret input a form starts with: empty, so a change keeps it.
 *
 * @returns {Record<string, string>} The inputs
 */
const credential = () => ({ secret: '' });

/**
 * Claude Code runners: claude.ai sessions on self-hosted slots, handed out
 * by the vendor orchestrator, which alone holds the environment secret.
 *
 * @type {KindView}
 */
export const claudeView = {
  label: 'Claude Code',
  hint: 'Runs claude.ai sessions for a self-hosted environment, each in its own slot and user. Needs the environment secret from claude.ai.',
  usesLabel: true,
  /**
   * @param {any} pool - The pool
   * @returns {string} Its orchestrator's log
   */
  logTarget: pool => pool.name,
  facts,
  Units: SlotTable,
  options,
  credential,
  Fields: ClaudeFields,
  toOptions,
  toSecret,
};
