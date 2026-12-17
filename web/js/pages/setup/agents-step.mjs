import { useEffect, useState } from 'preact/hooks';

import { SelectField, TextField } from '../../components/fields.mjs';
import { ProviderStatus } from '../../components/providers.mjs';
import { ErrorNotice, FormError, Loading } from '../../components/ui.mjs';
import { api } from '../../lib/api.mjs';
import { PROVIDERS } from '../../lib/constants.mjs';
import { numberInput } from '../../lib/format.mjs';
import { useResource } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { navigate } from '../../lib/router.mjs';
import { loadSection } from '../../lib/settings.mjs';
import { toast } from '../../lib/toast.mjs';

/** @import { Markup, SettingsEntry } from '../../types.d.ts' */

/**
 * @typedef {object} AgentsDraft
 * @property {string} orchestratorProvider - Provider of the orchestrator
 * @property {string} orchestratorModel - Its model, empty for the default
 * @property {string} mode - How the orchestrator runs
 * @property {string} swarmProvider - Provider of the workers
 * @property {string} swarmModel - Their model, empty for the default
 * @property {string} maxConcurrentJobs - Jobs at once per node, as typed
 * @property {number} savedMaxConcurrentJobs - The stored value, used when the
 * typed one is invalid
 */

/** @typedef {(key: keyof AgentsDraft) => (value: string) => void} DraftSetter */

const PROVIDER_OPTIONS = PROVIDERS.map(item => ({
  value: item.id,
  label: item.label,
}));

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
  orchestratorModel: orchestrator.value.model ?? '',
  mode: orchestrator.value.mode,
  swarmProvider: swarm.value.provider,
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
    model: draft.orchestratorModel.trim() || null,
    mode: draft.mode,
  },
  swarm: {
    provider: draft.swarmProvider,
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
 * @param {{ draft: AgentsDraft, set: DraftSetter }} props - The form values and
 * a setter factory
 * @returns {Markup} The fieldset
 */
const OrchestratorFields = ({ draft, set }) =>
  html`<fieldset>
    <legend>Orchestrator</legend>
    <div class="form-grid">
      <${SelectField}
        label="Provider"
        value=${draft.orchestratorProvider}
        onChange=${set('orchestratorProvider')}
        options=${PROVIDER_OPTIONS}
      />
      <${TextField}
        label="Model"
        value=${draft.orchestratorModel}
        onInput=${set('orchestratorModel')}
        placeholder="provider default"
      />
      <${SelectField}
        label="Runs as"
        value=${draft.mode}
        onChange=${set('mode')}
        options=${MODE_OPTIONS}
        hint="tmux (recommended) keeps one long-lived session you can attach to; headless runs one turn per event."
      />
    </div>
  </fieldset>`;

/**
 * The swarm's provider, model and concurrency.
 *
 * @param {{ draft: AgentsDraft, set: DraftSetter }} props - The form values and
 * a setter factory
 * @returns {Markup} The fieldset
 */
const SwarmFields = ({ draft, set }) =>
  html`<fieldset>
    <legend>Swarm</legend>
    <div class="form-grid">
      <${SelectField}
        label="Provider"
        value=${draft.swarmProvider}
        onChange=${set('swarmProvider')}
        options=${PROVIDER_OPTIONS}
      />
      <${TextField}
        label="Model"
        value=${draft.swarmModel}
        onInput=${set('swarmModel')}
        placeholder="provider default"
      />
      <${TextField}
        label="Jobs at once per node"
        type="number"
        min=${0}
        max=${256}
        required=${true}
        value=${draft.maxConcurrentJobs}
        onInput=${set('maxConcurrentJobs')}
        hint="Each job is a full agent: budget about 1 CPU core and 1–2 GiB of memory per job. 0 pauses the swarm."
      />
    </div>
  </fieldset>`;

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
    setDraft({ ...draft, [key]: value });
    setSaved(false);
  };
  /** @param {SubmitEvent} event - The form's submit */
  const save = async event => {
    event.preventDefault();
    setError(null);

    try {
      await api.patch('/settings', patchOf(draft));
      setSaved(true);
      toast('Agents saved.', 'ok');
      navigate('/setup/accounts');
    } catch (caught) {
      setError(/** @type {Error} */ (caught).message);
    }
  };

  return html`<form class="form" onSubmit=${save}>
    <p>
      Pick the agent that <strong>coordinates</strong> (talks to you, plans,
      reviews) and the agents that <strong>do the work</strong> in parallel.
      They can differ, e.g. Claude Code orchestrating a Codex swarm.
    </p>
    <${OrchestratorFields} draft=${draft} set=${set} />
    <${SwarmFields} draft=${draft} set=${set} />
    <${ProviderStatus} />
    <p class="muted small">
      A provider that is not logged in yet: add a CLI-login account on the next
      step and press Sign in. The node runs the provider's own login and shows
      you its link and code here, so the server needs no browser.
    </p>
    <${FormError} message=${error} />
    <div class="actions">
      <button type="submit" class="primary">
        ${saved ? 'Saved, continue' : 'Save and continue'}
      </button>
    </div>
  </form>`;
};
