import { useState } from 'preact/hooks';

import { AccountChoice } from '../../components/account-status.mjs';
import { DraftStatus } from '../../components/draft-status.mjs';
import { Fieldset } from '../../components/fields/fieldset.mjs';
import { SelectField } from '../../components/fields/select-field.mjs';
import { TextField } from '../../components/fields/text-field.mjs';
import { ModelPicker } from '../../components/model-picker.mjs';
import { ProviderStatus } from '../../components/providers.mjs';
import { SkeletonCard } from '../../components/skeleton.mjs';
import { ErrorNotice } from '../../components/ui/error-notice.mjs';
import { FormError } from '../../components/ui/form-error.mjs';
import { api } from '../../lib/api.mjs';
import {
  orchestratorDefaults,
  swarmDefaults,
} from '../../lib/default-model.mjs';
import { numberInput } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { navigate } from '../../lib/router.mjs';
import { MODE_OPTIONS, settingName } from '../../lib/setting-names.mjs';
import { loadSection } from '../../lib/settings.mjs';
import { toast } from '../../lib/toast.mjs';
import { draftFields, useDraftForm } from '../../lib/use-draft-form.mjs';
import { useResource } from '../../lib/use-resource.mjs';
import { markSkipped, StepFooter } from './steps.mjs';

/** @import { Markup, Resource, SettingsEntry } from '../../types.d.ts' */

/**
 * @typedef {object} AgentsDraft
 * @property {string} orchestratorProvider - Provider of the orchestrator
 * @property {string} swarmAccount - Worker pin
 * @property {string} swarmFailover - Worker fallback
 * @property {string} orchestratorFailover - Orchestrator fallback
 * @property {string} orchestratorAccount - Pinned account or automatic
 * @property {string} orchestratorEffort - Reasoning level
 * @property {string} orchestratorModel - Its model, empty for the default
 * @property {string} mode - How the orchestrator runs
 * @property {string} swarmProvider - Provider of the workers
 * @property {string} swarmEffort - Reasoning level
 * @property {string} swarmModel - Their model, empty for the default
 * @property {string} maxConcurrentJobs - Jobs at once per node, as typed
 * @property {number} savedMaxConcurrentJobs - The stored value, used when the
 * typed one is invalid
 */

/** @typedef {(key: keyof AgentsDraft) => (value: string) => void} DraftSetter */

/**
 * The editable fields of the orchestrator and swarm sections.
 *
 * @param {SettingsEntry} orchestrator - The orchestrator section
 * @param {SettingsEntry} swarm - The swarm section
 * @returns {AgentsDraft} The form values
 */
const draftOf = (orchestrator, swarm) => ({
  orchestratorFailover: orchestrator.value.accountFailover ? 'yes' : '',
  swarmFailover: swarm.value.accountFailover ? 'yes' : '',
  swarmAccount: swarm.value.account ?? '',
  orchestratorProvider: orchestrator.value.provider,
  orchestratorAccount: orchestrator.value.account ?? '',
  orchestratorEffort: orchestrator.value.effort ?? '',
  orchestratorModel: orchestrator.value.model ?? '',
  mode: orchestrator.value.mode,
  swarmProvider: swarm.value.provider,
  swarmEffort: swarm.value.effort ?? '',
  swarmModel: swarm.value.model ?? '',
  maxConcurrentJobs: String(swarm.value.maxConcurrentJobs),
  savedMaxConcurrentJobs: swarm.value.maxConcurrentJobs,
});

/** @param {Record<string, any>} patch - Changed inputs
 * @param {number} capacity - Current capacity
 * @returns {Record<string, Record<string, unknown>>} Changed agent and capacity
 * fields grouped by settings section
 */
const patchOf = (patch, capacity) => {
  const fields = {
    orchestrator: {
      orchestratorProvider: 'provider',
      orchestratorAccount: 'account',
      orchestratorFailover: 'accountFailover',
      orchestratorEffort: 'effort',
      orchestratorModel: 'model',
      mode: 'mode',
    },
    swarm: {
      swarmProvider: 'provider',
      swarmAccount: 'account',
      swarmFailover: 'accountFailover',
      swarmEffort: 'effort',
      swarmModel: 'model',
      maxConcurrentJobs: 'maxConcurrentJobs',
    },
  };
  return Object.fromEntries(
    Object.entries(fields).flatMap(([section, keys]) => {
      const entries = Object.entries(keys)
        .filter(([field]) => field in patch)
        .map(([field, key]) => [
          key,
          key === 'maxConcurrentJobs'
            ? numberInput(patch[field], capacity)
            : fieldValue(key, patch[field]),
        ]);
      return entries.length ? [[section, Object.fromEntries(entries)]] : [];
    })
  );
};

/**
 * @param {{draft:AgentsDraft,set:DraftSetter,role:'orchestrator'|'swarm'}} props - Agent defaults
 * @returns {Markup} Account and failover controls for the selected agent role
 */
function AgentAccount({ draft, set, role }) {
  const provider = draft[`${role}Provider`];
  const account = draft[`${role}Account`];
  const accountFailover = draft[`${role}Failover`] === 'yes';
  return html`<${AccountChoice}
    target=${{ provider, account, accountFailover }}
    onChange=${(/** @type {any} */ next) => {
      set(`${role}Account`)(next.account ?? '');
      set(`${role}Failover`)(next.accountFailover ? 'yes' : '');
    }}
  />`;
}

/**
 * The orchestrator's provider, model and mode.
 *
 * @param {{ draft: AgentsDraft, set: DraftSetter }}
 * props - The form values, a setter factory
 * @returns {Markup} The fieldset
 */
const OrchestratorFields = ({ draft, set }) =>
  html`<${Fieldset} legend="Orchestrator" grid=${true}>
    <${ModelPicker}
      summary
      role="orchestrator"
      defaults=${orchestratorDefaults}
      accountId=${draft.orchestratorAccount}
      provider=${draft.orchestratorProvider}
      onProvider=${(/** @type {string} */ id) => {
        set('orchestratorProvider')(id);
        set('orchestratorAccount')('');
        set('orchestratorFailover')('');
        set('orchestratorModel')('');
        set('orchestratorEffort')('');
      }}
      effort=${draft.orchestratorEffort}
      onEffort=${set('orchestratorEffort')}
      value=${draft.orchestratorModel}
      onInput=${set('orchestratorModel')}
      ><small>Applies to the main orchestrator.</small>
      <${AgentAccount} role="orchestrator" draft=${draft} set=${set} />
    <//>
    <${SelectField}
      label=${settingName('orchestrator.mode')}
      value=${draft.mode}
      onChange=${set('mode')}
      options=${MODE_OPTIONS}
      hint="A terminal (recommended) keeps one session that you can open and type into. In the background it runs one turn per event."
    />
  <//>`;

/**
 * The swarm's provider, model and concurrency.
 *
 * @param {{ draft: AgentsDraft, set: DraftSetter }}
 * props - The form values, a setter factory
 * @returns {Markup} The fieldset
 */
const SwarmFields = ({ draft, set }) =>
  html`<${Fieldset} legend="Swarm" grid=${true}>
    <${ModelPicker}
      summary
      role="swarm"
      defaults=${swarmDefaults}
      accountId=${draft.swarmAccount}
      provider=${draft.swarmProvider}
      onProvider=${(/** @type {string} */ id) => {
        set('swarmProvider')(id);
        set('swarmAccount')('');
        set('swarmFailover')('');
        set('swarmModel')('');
        set('swarmEffort')('');
      }}
      effort=${draft.swarmEffort}
      onEffort=${set('swarmEffort')}
      value=${draft.swarmModel}
      onInput=${set('swarmModel')}
      ><small>Default for swarm jobs.</small
      ><${AgentAccount} role="swarm" draft=${draft} set=${set}
    /><//>
    <${TextField}
      label="Jobs at once per node"
      type="number"
      min=${0}
      max=${256}
      required=${true}
      value=${draft.maxConcurrentJobs}
      onInput=${set('maxConcurrentJobs')}
      hint="Each job is a full agent, so budget about 1 CPU core and 1–2 GiB of memory per job. 0 pauses the swarm."
    />
  <//>`;

/**
 * What the orchestrator and the swarm are.
 *
 * @returns {Markup} The paragraph
 */
const AgentsIntro = () =>
  html`<p>
    Pick the agent that <strong>coordinates</strong> (talks to you, plans and
    reviews) and the agents that <strong>do the work</strong> in parallel. They
    can use different providers, like Claude Code orchestrating a Codex swarm.
  </p>`;

/**
 * How a provider that is not signed in yet gets signed in.
 *
 * @returns {Markup} The note
 */
const SignInNote = () =>
  html`<p class="muted small">
    If a provider is not logged in yet, add a CLI-login account in the next step
    and press Sign in. The node runs the provider's login and shows its link and
    code here, so the server needs no browser.
  </p>`;

/** @param {ReturnType<typeof useDraftForm>} edits - Wizard draft
 * @param {{orchestrator:Resource<SettingsEntry>,swarm:Resource<SettingsEntry>,setError:(text:string)=>void}} options - Resources and error display
 * @returns {(event: SubmitEvent) => Promise<void>} A submit handler that saves
 * the agent choices and reports errors
 */
function saveAgents(edits, { orchestrator, swarm, setError }) {
  /** @param {SubmitEvent} event - Saves the two sections in one request */
  return async event => {
    event.preventDefault();
    setError('');
    try {
      const saved = await edits.save(
        async ({ patch, values, revision }) => {
          const body = patchOf(patch, values.savedMaxConcurrentJobs);
          if (!Object.keys(body).length) {
            return;
          }
          const [o, s] = String(revision).split(':');
          const tags = Object.keys(body).map(
            key => `"${key}:${key === 'swarm' ? s : o}"`
          );
          const result = await api.patch('/settings', body, {
            headers: { 'if-match': tags.join(', ') },
          });
          const nextOrchestrator =
            result.sections.orchestrator ?? orchestrator.data;
          const nextSwarm = result.sections.swarm ?? swarm.data;
          return {
            value: draftOf(nextOrchestrator, nextSwarm),
            revision: `${nextOrchestrator.version}:${nextSwarm.version}`,
          };
        },
        { unchanged: true, reloadConflict: true }
      );
      if (saved && !edits.isDirty()) {
        markSkipped('providers', false);
        toast('Agents saved.', 'ok');
        navigate('/setup/accounts');
      }
    } catch (caught) {
      setError(/** @type {Error} */ (caught).message);
      await Promise.all([orchestrator.reload(), swarm.reload()]);
    }
  };
}

/**
 * Picks the orchestrator's and the swarm's provider and model.
 *
 * @returns {Markup} The form
 */
export const AgentsStep = () => {
  const orchestrator = useResource(() => loadSection('orchestrator'), [], {
    events: ['settings.changed'],
  });
  const swarm = useResource(() => loadSection('swarm'), [], {
    events: ['settings.changed'],
  });
  const initial =
    orchestrator.data && swarm.data
      ? draftOf(orchestrator.data, swarm.data)
      : null;
  const edits = useDraftForm({
    key: 'setup-agents',
    serverValue: initial ?? {},
    fields: draftFields(initial ?? {}),
    revision: `${orchestrator.data?.version}:${swarm.data?.version}`,
  });
  const [error, setError] = useState('');

  if (!initial) {
    const failed = orchestrator.error ?? swarm.error;
    return html`<${ErrorNotice}
        error=${failed}
      />${failed ? null : html`<${SkeletonCard} shape="form" />`}`;
  }
  const draft = /** @type {AgentsDraft} */ (edits.values);

  const save = saveAgents(edits, { orchestrator, swarm, setError });

  return html`<form class="form" onSubmit=${save}>
    <${AgentsIntro} />
    <${OrchestratorFields} draft=${draft} set=${edits.set} />
    <${SwarmFields} draft=${draft} set=${edits.set} />
    <${ProviderStatus} />
    <${SignInNote} />
    <${DraftStatus} form=${edits} />
    <${FormError} message=${error} />
    <${StepFooter}
      step="providers"
      submit=${true}
      busy=${edits.busy}
      skippable=${true}
      nextLabel="Save and continue"
    />
  </form>`;
};

/** @param {string} key - Setting
 * @param {string} value - Draft value
 * @returns {string | boolean | null} A normalized failover flag or trimmed
 * field value, with blanks as null
 */
function fieldValue(key, value) {
  return key === 'accountFailover' ? value === 'yes' : value.trim() || null;
}
