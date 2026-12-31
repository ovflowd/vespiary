import { useContext } from 'preact/hooks';

import { SubmitButton } from '../../components/buttons/submit-button.mjs';
import { confirmAction } from '../../components/dialog.mjs';
import { DraftStatus } from '../../components/draft-status.mjs';
import { FormLock } from '../../components/fields/form-lock.mjs';
import { SettingsAccess, swarmPatch } from '../../components/schema-form.mjs';
import { SkeletonCard } from '../../components/skeleton.mjs';
import { ErrorNotice } from '../../components/ui/error-notice.mjs';
import { FormError } from '../../components/ui/form-error.mjs';
import { Time } from '../../components/ui/time.mjs';
import { UserLink } from '../../components/user-link.mjs';
import { api, ApiError } from '../../lib/api.mjs';
import { plural } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { humanize } from '../../lib/settings-labels.mjs';
import {
  forgetModelDefaults,
  needsForce,
  patchSection,
} from '../../lib/settings.mjs';
import { toast } from '../../lib/toast.mjs';
import { useSubmit } from '../../lib/use-submit.mjs';
import { offerRestart } from '../orchestrator/switch-form.mjs';
import { draftValue, sectionPatch, useSectionDraft } from './section-draft.mjs';
import { SectionFields } from './section-tabs.mjs';

/** @import { Values } from '../../lib/draft-store.mjs' */

/** @import { useSectionTabs } from './section-tabs.mjs' */

export { useSectionTabs } from './section-tabs.mjs';

/** @import { Markup, Resource, SettingsEntry } from '../../types.d.ts' */
/** @import { SectionMatches } from '../../lib/settings-search.mjs' */

/** Sections whose reset would also wipe things configured elsewhere. */
const NO_RESET = new Set(['messaging']);

/**
 * What a reset leaves alone, because it is set outside the section's form.
 *
 * @type {Record<string, { keys: string[], text: string }>}
 */
const RESET_KEEPS = {
  orchestrator: { keys: ['instances'], text: 'the extra orchestrators' },
  swarm: {
    keys: ['nodeModels', 'memory', 'maxConcurrentJobs'],
    text: 'the capacity and the models set for single nodes',
  },
};

/**
 * What to tell the user when a write failed: a conflict, the invalid fields, or
 * the error itself.
 *
 * @param {unknown} caught - What the write threw
 * @param {string} section - The settings section
 * @param {string} onConflict - What to do when the section changed elsewhere
 * @returns {string} The error text
 */
const writeErrorText = (caught, section, onConflict) => {
  if (needsForce(caught)) {
    return /** @type {Error} */ (caught).message;
  }

  if (caught instanceof ApiError && caught.status === 409) {
    return `Settings changed elsewhere. ${onConflict}`;
  }

  if (caught instanceof ApiError && Array.isArray(caught.details)) {
    const issues = caught.details.map(
      issue => `${[section, ...(issue.path ?? [])].join('.')}: ${issue.message}`
    );

    return `${caught.message}: ${issues.join('; ')}`;
  }

  return /** @type {Error} */ (caught).message;
};

/**
 * Describes a failed save of a section.
 *
 * @param {string} section - The settings section
 * @returns {(caught: unknown) => string} Turns what the save threw into the
 * error text
 */
const errorDescriber = section => caught =>
  writeErrorText(caught, section, 'Review your edits and save again.');

/**
 * Resets a section to its defaults after a confirmation.
 *
 * @param {string} section - The settings section
 * @param {SettingsEntry} entry - Its stored value and version
 * @returns {Promise<boolean>} True once reset
 */
const resetSection = async (section, { value, version }) => {
  const kept = RESET_KEEPS[section];
  const ok = await confirmAction({
    title: `Reset ${humanize(section)} to defaults?`,
    body: `Every value in this section goes back to its default${kept ? `, except ${kept.text}` : ''}.`,
    confirmLabel: 'Reset',
    danger: true,
  });
  if (!ok) {
    return false;
  }

  try {
    await api.put(
      `/settings/${encodeURIComponent(section)}`,
      Object.fromEntries(kept?.keys.map(key => [key, value[key]]) ?? []),
      // An old page must not write back an old list of what it keeps.
      { headers: { 'if-match': `"${version}"` } }
    );
    forgetModelDefaults(section);
    toast(`${humanize(section)} settings reset.`, 'ok');

    return true;
  } catch (caught) {
    toast(
      writeErrorText(caught, section, 'Review them and reset again.'),
      'danger'
    );
    return false;
  }
};

/**
 * Saves a section's edits, asking first when the daemon says the change
 * ends live work, then saving it again confirmed.
 *
 * @param {string} section - The settings section
 * @param {Record<string, unknown>} patch - The edits
 * @param {number | undefined} version - Stored version
 * @returns {Promise<SettingsEntry>} Updated entry
 */
const saveSection = async (section, patch, version) => {
  try {
    const saved = await patchSection(section, patch, version);
    return saved;
  } catch (caught) {
    const current = /** @type {any} */ (caught).details?.current;
    if (current) {
      current.value = draftValue(section, current.value);
    }
    if (!needsForce(caught)) {
      throw caught;
    }

    const ok = await confirmAction({
      title: `Save ${humanize(section)}?`,
      body: `${/** @type {Error} */ (caught).message}.`,
      confirmLabel: 'Save anyway',
      danger: true,
    });

    if (!ok) {
      throw caught;
    }

    return patchSection(section, patch, version, { force: true });
  }
};

/**
 * Reset, discard and save buttons of a section. Only who may change all of it
 * resets it.
 *
 * @param
 * {{ section: string, dirty: boolean, busy: boolean, onReset: () => Promise<void>, onDiscard: () => void }}
 * props - The section, whether it has unsaved edits, whether it saves, and the
 * reset and discard actions
 * @returns {Markup} The action row
 */
const SectionActions = ({ section, dirty, busy, onReset, onDiscard }) => {
  const access = useContext(SettingsAccess);
  const resets = !NO_RESET.has(section) && (!access || access(section));

  return html`<div class="actions control-row">
    ${resets && html`<button type="button" class="ghost flush-start" onClick=${onReset}>Reset to defaults</button><span class="spacer"></span>`}
    <div class="row control-row">
      <button type="button" onClick=${onDiscard} disabled=${!dirty}>
        Discard
      </button>
      <${SubmitButton} busy=${busy} disabled=${!dirty}>Save<//>
    </div>
  </div>`;
};

/**
 * Counts notification channels in the draft, including the built-in chat
 * when no saved channel already has its id.
 *
 * @param {{channels: {id:string,enabled:boolean}[], web:{enabled:boolean}}} draft - Messaging settings
 * @returns {Markup} The count
 */
const notificationReach = ({ channels, web }) => {
  const builtIn =
    web.enabled && !channels.some(channel => channel.id === 'web');
  const count =
    channels.filter(channel => channel.enabled).length + Number(builtIn);
  return html`<p>
    Notifications reach
    ${plural(count, 'chat channel')}${builtIn ? ', including the dashboard chat' : ''}.
  </p>`;
};

/**
 * @param {any} previous - Stored section
 * @param {any} draft - Newly saved section
 */
const restartChanges = async (previous, draft) => {
  for (const target of [{ ...draft, id: 'main' }, ...draft.instances]) {
    const old =
      target.id === 'main'
        ? previous
        : previous.instances.find(
            (/** @type {any} */ row) => row.id === target.id
          );
    if (
      target.enabled &&
      ['provider', 'model', 'effort', 'mode'].some(
        key => target[key] !== old?.[key]
      )
    ) {
      await offerRestart(target.id);
    }
  }
};

/**
 * Edits one settings section with the form generated from its schema. A
 * section with several groups shows one tab per group and saves as a whole.
 *
 * @param
 * {{ section: string, tabs: ReturnType<typeof useSectionTabs>, matches?: SectionMatches, entry: Resource<SettingsEntry | undefined> }}
 * props - The section, its tab state and its search matches
 * @returns {Markup} The form
 */
export const SectionEditor = ({ section, tabs, matches, entry }) => {
  const schema = tabs.schema ?? tabs.target.schema;
  const draft = useSectionDraft(section, schema, entry);
  const form = useSubmit(
    async () => {
      const previous = draft.serverValue;
      let value;
      const saved = await draft.save(async ({ patch, revision }) => {
        const next = await saveSection(
          section,
          preparePatch(section, patch, previous, schema),
          Number(revision)
        );
        value = next.value;
        return { value: draftValue(section, value), revision: next.version };
      });
      if (saved) {
        toast(`${humanize(section)} settings saved.`, 'ok');
        await entry.reload();
        if (section === 'orchestrator') {
          await restartChanges(previous, value);
        }
      }
    },
    { describe: errorDescriber(section) }
  );

  if (entry.loading || !entry.data) {
    return html`<${ErrorNotice}
        error=${entry.error}
        retry=${entry.reload}
      />${entry.error ? null : html`<${SkeletonCard} shape="form" />`}`;
  }

  const stored = entry.data;
  /** Resets the section, then reloads it.
   * @returns {Promise<void>} A promise that settles after resetting and
   * refreshing the settings
   */
  const reset = () =>
    form.run(async () => {
      const done = await resetSection(section, stored);
      if (done) {
        draft.discard();
        await entry.reload();
      }
    });

  return html`<form class="form" onSubmit=${form.onSubmit}>
    <${FormLock} busy=${form.busy}>
      ${entry.data?.updatedBy ? html`<p class="muted small">Changed by <${UserLink} actor=${entry.data.updatedBy} />, <${Time} at=${entry.data.updatedAt} /></p>` : null}
      ${section === 'messaging' ? notificationReach(/** @type {any} */ (draft.values)) : null}
      ${section === 'orchestrator' ? html`<p class="muted">Each orchestrator’s model selection takes effect on restart.</p>` : null}
      <${SectionFields} ...${{ section, tabs, draft, matches }} />
      <${DraftStatus} form=${draft} />
      <${FormError} message=${form.error} />
      <${SectionActions}
        section=${section}
        dirty=${draft.dirty}
        busy=${form.busy}
        onReset=${reset}
        onDiscard=${draft.discard}
      />
    <//>
  </form>`;
};

/** @param {string} section - Edited section
 * @param {Record<string,any>} patch - Changes
 * @param {Record<string,any>} previous - Stored values
 * @param {any} schema - Settings schema
 * @returns {Values} The settings changes serialized for the update request
 */
function preparePatch(section, patch, previous, schema) {
  const changes = sectionPatch(patch, previous, schema);
  return section === 'swarm' && patch.fallbackRows
    ? swarmPatch({
        fallbacks: previous.fallbacks,
        fallbackEfforts: previous.fallbackEfforts,
        ...changes,
      })
    : changes;
}
