import { ChipsField } from '../../../components/chips-field.mjs';
import { CheckField } from '../../../components/fields/check-field.mjs';
import { TextField } from '../../../components/fields/text-field.mjs';
import { FormError } from '../../../components/ui/form-error.mjs';
import { numberInput } from '../../../lib/format.mjs';
import { html } from '../../../lib/html.mjs';
import { optionsOf, otherOptionErrors } from './defaults.mjs';
import {
  accountOption,
  githubCredential,
  GithubCredentialFields,
  githubSecret,
} from './github-credential.mjs';
import { GithubJobs } from './github-history.mjs';
import { githubFacts, GithubRunnerTable } from './github-runners.mjs';

/** @import { Markup } from '../../../types.d.ts' */
/** @import { KindFieldsProps, KindView, PoolDraft } from '../types.d.ts' */

/** The options a form starts from for a new pool: the server's defaults. */
const DEFAULTS = {
  scope: '',
  group: 'Default',
  labels: [],
  workFolder: '_work',
  memory: '',
  cpu: '',
  diskFloorGb: 10,
  jobTimeoutMin: 360,
  persistent: false,
  allowPublic: false,
  allowInternal: false,
  allowClassicToken: false,
};

/** The options a field of the form shows the server's refusal of. */
const SHOWN = [
  'scope',
  'group',
  'workFolder',
  'memory',
  'cpu',
  'diskFloorGb',
  'jobTimeoutMin',
  'account',
];

/** The opt-ins that loosen what runs on the runners, with why they warn. */
const LOOSENERS = /** @type {const} */ ([
  [
    'allowPublic',
    'Serve public repositories',
    "Pull requests from forks run anyone's code on this node.",
  ],
  [
    'allowInternal',
    'Serve internal repositories',
    'Every member of the enterprise can push to them.',
  ],
  [
    'persistent',
    'Keep runners between jobs',
    'No cleanup between jobs. One job can leave something behind for the next, and jobs can read the registration token.',
  ],
  [
    'allowClassicToken',
    'Accept a classic token',
    'A classic token reaches every repository its user can. A GitHub App or fine-grained token reaches only what it was granted.',
  ],
]);

/**
 * Where the runners register and what they look like on GitHub.
 *
 * @param {KindFieldsProps} props - The form and its setters
 * @returns {Markup} The fields
 */
const PlacementFields = ({ draft, setOption, pool, errors }) =>
  html`<${TextField}
      label="Scope"
      value=${draft.options.scope}
      onInput=${setOption('scope')}
      placeholder="org:acme or repo:acme/api"
      required=${true}
      error=${errors['options.scope']}
      hint=${
        pool === null
          ? undefined
          : 'You can change it only while the pool is stopped and none of its runners are left on GitHub.'
      }
    />
    <div class="form-grid">
      <${TextField}
        label="Runner group"
        value=${draft.options.group}
        onInput=${setOption('group')}
        error=${errors['options.group']}
        hint="Organizations only. Repositories use the default group."
      />
      <${TextField}
        label="Work folder"
        value=${draft.options.workFolder}
        onInput=${setOption('workFolder')}
        error=${errors['options.workFolder']}
      />
    </div>
    <${ChipsField}
      label="Labels"
      values=${draft.options.labels}
      onChange=${setOption('labels')}
      placeholder="gpu"
      hint="GitHub adds self-hosted, the OS and the architecture on its own."
    />`;

/**
 * What each runner may use and when Vespiary stops it.
 *
 * @param {KindFieldsProps} props - The form and its setters
 * @returns {Markup} The fields
 */
const LimitFields = ({ draft, setOption, errors }) =>
  html`<div class="form-grid">
    <${TextField}
      label="Memory per runner"
      value=${draft.options.memory}
      onInput=${setOption('memory')}
      placeholder="the install's"
      error=${errors['options.memory']}
      hint="For example 8G. Leave empty to use the install's limit."
    />
    <${TextField}
      label="CPU per runner"
      value=${draft.options.cpu}
      onInput=${setOption('cpu')}
      placeholder="the install's"
      error=${errors['options.cpu']}
      hint="For example 400%. Leave empty to use the install's limit."
    />
    <${TextField}
      label="Free disk floor (GB)"
      type="number"
      inputmode="numeric"
      value=${String(draft.options.diskFloorGb)}
      onInput=${setOption('diskFloorGb')}
      error=${errors['options.diskFloorGb']}
    />
    <${TextField}
      label="Job timeout (minutes)"
      type="number"
      inputmode="numeric"
      value=${String(draft.options.jobTimeoutMin)}
      onInput=${setOption('jobTimeoutMin')}
      error=${errors['options.jobTimeoutMin']}
    />
  </div>`;

/**
 * How a refusal names an option no field shows: a label by its value, as
 * the chips that hold the labels show no error.
 *
 * @param {string[]} labels - The labels as typed
 * @returns {(path: string) => string} The namer
 */
const optionName = labels => path => {
  const [key, index] = path.split('.');

  return key === 'labels' && index !== undefined
    ? `Label ${JSON.stringify(labels[Number(index)] ?? '')}`
    : path;
};

/**
 * Every GitHub option of `vespiary runners add|set github`, what the server
 * refused that no field shows, and the credential.
 *
 * @param {KindFieldsProps} props - The form and its setters
 * @returns {Markup} The fields
 */
const GithubFields = props =>
  html`<${PlacementFields} ...${props} />
    <${LimitFields} ...${props} />
    ${LOOSENERS.map(
      ([key, label, hint]) =>
        html`<${CheckField}
          label=${label}
          hint=${hint}
          checked=${Boolean(props.draft.options[key])}
          onChange=${props.setOption(key)}
        />`
    )}
    <${FormError}
      message=${otherOptionErrors(props.errors, {
        shown: SHOWN,
        name: optionName(props.draft.options.labels ?? []),
      })}
    />
    <${GithubCredentialFields} ...${props} />`;

/**
 * The option values a form starts from: the pool's, else the defaults.
 *
 * @param {any} pool - The pool, or null for a new one
 * @returns {Record<string, any>} The options
 */
const options = pool => optionsOf(pool, DEFAULTS);

/**
 * The options to send: blank limits go as null, which puts them back to
 * the install's, numbers go as typed so the server reports a bad one, and
 * the credential sets the account.
 *
 * @param {PoolDraft} draft - The form
 * @returns {Record<string, unknown>} The options
 */
const toOptions = ({ options: given, ...draft }) => {
  const memory = String(given.memory ?? '').trim();
  const cpu = String(given.cpu ?? '').trim();

  return {
    scope: String(given.scope ?? '').trim(),
    group: String(given.group ?? '').trim() || DEFAULTS.group,
    labels: given.labels ?? [],
    workFolder: String(given.workFolder ?? '').trim() || DEFAULTS.workFolder,
    memory: memory || null,
    cpu: cpu || null,
    diskFloorGb: numberInput(String(given.diskFloorGb), DEFAULTS.diskFloorGb),
    jobTimeoutMin: numberInput(
      String(given.jobTimeoutMin),
      DEFAULTS.jobTimeoutMin
    ),
    persistent: Boolean(given.persistent),
    allowPublic: Boolean(given.allowPublic),
    allowInternal: Boolean(given.allowInternal),
    allowClassicToken: Boolean(given.allowClassicToken),
    ...accountOption({ ...draft, options: given }),
  };
};

/**
 * GitHub Actions runners: one workflow job per runner, registered just in
 * time by the daemon, cleaned by root after each job.
 *
 * @type {KindView}
 */
export const githubView = {
  label: 'GitHub Actions',
  hint: 'Experimental. Runs workflow jobs for an organization or repository, one job per runner. Each runner is its own user and is cleaned after every job.',
  usesLabel: false,
  // Vespiary's own error, from registering runners with GitHub.
  lastErrorTerm: 'Last error',
  facts: githubFacts,
  Units: GithubRunnerTable,
  History: GithubJobs,
  options,
  credential: githubCredential,
  Fields: GithubFields,
  toOptions,
  toSecret: githubSecret,
};
