import { useEffect, useState } from 'preact/hooks';

import { Fieldset, SelectField, TextField } from '../../components/fields.mjs';
import { ModelPicker } from '../../components/model-picker.mjs';
import { ProviderStatus } from '../../components/providers.mjs';
import { ErrorNotice, FormError, Loading } from '../../components/ui.mjs';
import { api } from '../../lib/api.mjs';
import { numberInput } from '../../lib/format.mjs';
import { useResource } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { providerOptions, useNodes } from '../../lib/provider-hosts.mjs';
import { navigate } from '../../lib/router.mjs';
import { loadSection } from '../../lib/settings.mjs';
import { toast } from '../../lib/toast.mjs';
import { markSkipped, StepFooter } from './steps.mjs';

/** @import { Markup, SettingsEntry } from '../../types.d.ts' */

/**
 * @typedef {object} AgentsDraft
 * @property {string} orchestratorProvider - Provider of the orchestrator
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

const MODE_OPTIONS = [
  { value: 'tmux', label: 'tmux session' },
  { value: 'headless', label: 'Headless' },
];

/**
 * The editable fields of the orchestrator and swarm sections.
 *
 * @param {SettingsEntry} orchestrator - The orchestrator section
 * @param {SettingsEntry} swarm - The swarm section
 * @returns {AgentsDraft} The form values
 */
const draftOf = (orchestrator, swarm) => ({
  orchestratorProvider: orchestrator.value.provider,
  orchestratorEffort: orchestrator.value.effort ?? '',
  orchestratorModel: orchestrator.value.model ?? '',
  mode: orchestrator.value.mode,
  swarmProvider: swarm.value.provider,
  swarmEffort: swarm.value.effort ?? '',
  swarmModel: swarm.value.model ?? '',
  maxConcurrentJobs: String(swarm.value.maxConcurrentJobs),
  savedMaxConcurrentJobs: swarm.value.maxConcurrentJobs,
});

/**
 * The PATCH /settings body of the form.
 *
 * @param {AgentsDraft} draft - The form values
 * @returns {Record<string, unknown>} The orchestrator and swarm patches
 */
const patchOf = draft => ({
  orchestrator: {
    provider: draft.orchestratorProvider,
    effort: draft.orchestratorEffort || null,
    model: draft.orchestratorModel.trim() || null,
    mode: draft.mode,
  },
  swarm: {
    provider: draft.swarmProvider,
    effort: draft.swarmEffort || null,
    model: draft.swarmModel.trim() || null,
    maxConcurrentJobs: numberInput(
      draft.maxConcurrentJobs,
      draft.savedMaxConcurrentJobs
    ),
  },
});

/**
 * The orchestrator's provider, model and mode.
 *
 * @param {{ draft: AgentsDraft, set: DraftSetter, nodes: any[] | null }}
 * props - The form values, a setter factory and the cluster's nodes
 * @returns {Markup} The fieldset
 */
const OrchestratorFields = ({ draft, set, nodes }) =>
  html`<${Fieldset} legend="Orchestrator" grid=${true}>
    <${SelectField}
      label="Provider"
      value=${draft.orchestratorProvider}
      onChange=${(/** @type {string} */ id) => {
        set('orchestratorProvider')(id);
        set('orchestratorModel')('');
        set('orchestratorEffort')('');
      }}
      options=${providerOptions(nodes, draft.orchestratorProvider)}
    />
    <${ModelPicker}
      key=${draft.orchestratorProvider}
      provider=${draft.orchestratorProvider}
      effort=${draft.orchestratorEffort}
      onEffort=${set('orchestratorEffort')}
      value=${draft.orchestratorModel}
      onInput=${(/** @type {string} */ model, /** @type {string} */ effort) => {
        set('orchestratorModel')(model);
        set('orchestratorEffort')(effort);
      }}
    />
    <${SelectField}
      label="Runs as"
      value=${draft.mode}
      onChange=${set('mode')}
      options=${MODE_OPTIONS}
      hint="tmux (recommended) keeps one long-lived session you can attach to. Headless runs one turn per event."
    />
  <//>`;

/**
 * The swarm's provider, model and concurrency.
 *
 * @param {{ draft: AgentsDraft, set: DraftSetter, nodes: any[] | null }}
 * props - The form values, a setter factory and the cluster's nodes
 * @returns {Markup} The fieldset
 */
const SwarmFields = ({ draft, set, nodes }) =>
  html`<${Fieldset} legend="Swarm" grid=${true}>
    <${SelectField}
      label="Provider"
      value=${draft.swarmProvider}
      onChange=${(/** @type {string} */ id) => {
        set('swarmProvider')(id);
        set('swarmModel')('');
        set('swarmEffort')('');
      }}
      options=${providerOptions(nodes, draft.swarmProvider)}
    />
    <${ModelPicker}
      key=${draft.swarmProvider}
      provider=${draft.swarmProvider}
      effort=${draft.swarmEffort}
      onEffort=${set('swarmEffort')}
      value=${draft.swarmModel}
      onInput=${(/** @type {string} */ model, /** @type {string} */ effort) => {
        set('swarmModel')(model);
        set('swarmEffort')(effort);
      }}
    />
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

/**
 * Picks the orchestrator's and the swarm's provider and model.
 *
 * @returns {Markup} The form
 */
export const AgentsStep = () => {
  const orchestrator = useResource(() => loadSection('orchestrator'), []);
  const swarm = useResource(() => loadSection('swarm'), []);
  const [draft, setDraft] = useState(/** @type {AgentsDraft | null} */ (null));
  const [error, setError] = useState(/** @type {string | null} */ (null));
  const [saved, setSaved] = useState(false);
  const nodes = useNodes();
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (orchestrator.data && swarm.data && !draft) {
      setDraft(draftOf(orchestrator.data, swarm.data));
    }
  }, [orchestrator.data, swarm.data]);

  if (!draft) {
    const failed = orchestrator.error ?? swarm.error;

    return html`<${ErrorNotice}
        error=${failed}
      />${failed ? null : html`<${Loading} />`}`;
  }

  /** @type {DraftSetter} */
  const set = key => value => {
    setDraft(current => ({ ...(current ?? draft), [key]: value }));
    setSaved(false);
  };
  /** @param {SubmitEvent} event - The form's submit */
  const save = async event => {
    event.preventDefault();
    setError(null);
    setBusy(true);

    try {
      await api.patch('/settings', patchOf(draft));
      setSaved(true);
      markSkipped('providers', false);
      toast('Agents saved.', 'ok');
      navigate('/setup/accounts');
    } catch (caught) {
      setError(/** @type {Error} */ (caught).message);
    } finally {
      setBusy(false);
    }
  };

  return html`<form class="form" onSubmit=${save}>
    <${AgentsIntro} />
    <${OrchestratorFields} draft=${draft} set=${set} nodes=${nodes} />
    <${SwarmFields} draft=${draft} set=${set} nodes=${nodes} />
    <${ProviderStatus} />
    <${SignInNote} />
    <${FormError} message=${error} />
    <${StepFooter}
      step="providers"
      submit=${true}
      busy=${busy}
      skippable=${true}
      nextLabel=${saved ? 'Saved, continue' : 'Save and continue'}
    />
  </form>`;
};
