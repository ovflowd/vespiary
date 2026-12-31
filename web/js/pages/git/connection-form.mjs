import { useState } from 'preact/hooks';

import { SubmitButton } from '../../components/buttons/submit-button.mjs';
import { CheckField } from '../../components/fields/check-field.mjs';
import { FormActions } from '../../components/fields/form-actions.mjs';
import { SelectField } from '../../components/fields/select-field.mjs';
import { TextField } from '../../components/fields/text-field.mjs';
import {
  GROUPS,
  GitPermissionPicker,
  permissionPreset,
} from '../../components/git-permission-picker.mjs';
import { FormError } from '../../components/ui/form-error.mjs';
import { api } from '../../lib/api.mjs';
import { unionSelection } from '../../lib/git-selection.mjs';
import { html } from '../../lib/html.mjs';
import { useDraft } from '../../lib/use-draft.mjs';
import { useSubmit } from '../../lib/use-submit.mjs';
import { DeviceProgress } from './device-sign-in.mjs';

/** @import { Markup } from '../../types.d.ts' */
/** @import { Selection } from '../../components/git-permission-picker.mjs' */

const HOSTS = /** @type {Record<string,string>} */ ({
  github: 'https://github.com',
  gitlab: 'https://gitlab.com',
  gitea: 'https://gitea.com',
});

const METHODS = /** @type {Record<string,{value:string,label:string}[]>} */ ({
  github: [
    { value: 'fine-grained', label: 'Fine-grained personal access token' },
    { value: 'classic', label: 'Classic personal access token' },
    { value: 'device', label: 'OAuth device sign-in' },
    { value: 'app', label: 'GitHub App' },
  ],
  gitlab: [
    { value: 'pat', label: 'Personal access token' },
    { value: 'device', label: 'OAuth device sign-in' },
  ],
  gitea: [
    { value: 'pat', label: 'Personal access token' },
    { value: 'oauth', label: 'OAuth app (browser authorization)' },
  ],
});

/**
 * @typedef {{
 * kind:string,baseUrl:string,auth:string,selected:Selection,label:string,
 * clientId:string,appId:string,secret:string,isDefault:boolean,confirmWrites:boolean
 * }} Draft
 * @typedef {(key:keyof Draft)=>(value:any)=>void} SetDraft
 */

/**
 * Submit one phase of the managed connection form.
 * @param {Draft} draft - Current selection
 * @param {any} account - Stored account for re-authorization
 * @returns {Promise<any>} Device session, or null when done
 */
const connect = async (draft, account) => {
  const {
    kind,
    baseUrl,
    auth,
    selected,
    label,
    clientId,
    appId,
    isDefault,
    secret,
  } = draft;
  const permissions = { baseUrl, auth, selection: selected };
  const host = new URL(baseUrl).host;
  if (auth === 'device') {
    const started = await api.post('/git/device', {
      host,
      hostType: kind,
      label,
      clientId,
      isDefault,
      permissions,
      accountId: account?.id,
    });
    return started;
  }
  if (auth === 'oauth') {
    const started = await api.post('/git/hosts/oauth', {
      baseUrl,
      label,
      clientId,
      isDefault,
      accountId: account?.id,
      selection: selected,
    });
    window.location.assign(started.url);
    return null;
  }
  if (account) {
    await api.patch(
      `/git/accounts/${encodeURIComponent(account.id)}/permissions`,
      { selection: selected, token: secret, confirmWrites: draft.confirmWrites }
    );
  } else {
    await api.post('/git/accounts', {
      host,
      hostType: kind,
      label,
      method: auth === 'app' ? 'github-app' : 'token',
      appId: appId || undefined,
      secret,
      isDefault,
      permissions,
    });
  }
  return null;
};

/**
 * Check the selected server before asking for a credential.
 * @param {{draft:Draft,set:SetDraft,server:any,onReport:(value:any)=>void}} props - Installation editor
 * @returns {Markup} Host and discovery fields
 */
const HostSetup = ({ draft, set, server, onReport }) => {
  const { kind, baseUrl, label } = draft;
  const inspect = useSubmit(async () => {
    const report = await api.post('/git/hosts/discover', { kind, baseUrl });
    onReport({ ...report, checkedUrl: baseUrl, checkedKind: kind });
  });
  return html`
    <${TextField}
      label="Label"
      value=${label}
      onInput=${set('label')}
      required=${true}
    />
    <${SelectField}
      label="Kind"
      value=${kind}
      options=${Object.keys(HOSTS)}
      onChange=${(/** @type {string} */ next) => {
        if (next !== 'github' && draft.selected.ci === 'write') {
          set('selected')({ ...draft.selected, ci: 'read' });
        }
        set('kind')(next);
        set('baseUrl')(HOSTS[next]);
        set('auth')(METHODS[next]?.[0]?.value);
        onReport(null);
      }}
    />
    <${TextField}
      label="Base URL"
      type="url"
      required=${true}
      value=${baseUrl}
      onInput=${(/** @type {string} */ value) => {
        set('baseUrl')(value);
        onReport(null);
      }}
    />
    <div class="row">
      <button
        type="button"
        disabled=${inspect.busy || !baseUrl}
        onClick=${inspect.onSubmit}
      >
        Check server
      </button>
    </div>
    <${FormError} message=${inspect.error} />
    ${server ? html`<p role="status">API ${server.reachable ? 'reachable' : 'unreachable'} · TLS ${server.tls} · Version ${server.version ?? 'unavailable'}</p>` : null}
  `;
};

/**
 * Collect credentials for the selected sign-in method.
 * @param {{draft:Draft,set:SetDraft,replacement:boolean}} props - Sign-in fields
 * @returns {Markup} Input controls
 */
const CredentialInput = ({ draft, set, replacement }) => {
  if (['device', 'oauth'].includes(draft.auth)) {
    return html`<${TextField}
      label="OAuth app client ID"
      required=${true}
      value=${draft.clientId}
      onInput=${set('clientId')}
    />`;
  }
  if (draft.auth === 'app') {
    return html`
      <${TextField}
        label="GitHub App ID"
        required=${true}
        disabled=${replacement}
        value=${draft.appId}
        onInput=${set('appId')}
      />
      <${TextField}
        label="GitHub App private key (PEM)"
        required=${true}
        multiline=${true}
        value=${draft.secret}
        onInput=${set('secret')}
      />
    `;
  }
  return html`<${TextField}
    label=${replacement ? 'Replacement token' : 'Personal access token'}
    required=${true}
    type="password"
    value=${draft.secret}
    onInput=${set('secret')}
    hint="Stored encrypted after verification."
  />`;
};

/**
 * Show the host's scope plan and collect a credential.
 * @param {{draft:Draft,set:SetDraft,plan:any,replacement:boolean}} props - Reviewed plan
 * @returns {Markup} Credential fields
 */
const SignInFields = ({ draft, set, plan, replacement }) => html`
  <p>
    Required permissions <code>${plan.permissions.join(', ') || 'None'}</code>
  </p>
  ${plan.patUrl ? html`<a href=${plan.patUrl} target="_blank" rel="noopener noreferrer">Open token settings</a>` : null}
  ${replacement && draft.auth === 'fine-grained' && Object.values(draft.selected).includes('write') ? html`<${CheckField} label="I confirmed the selected write permissions on GitHub. Vespiary can only verify read access." checked=${draft.confirmWrites} onChange=${set('confirmWrites')} />` : null}
  <${CredentialInput} draft=${draft} set=${set} replacement=${replacement} />
`;

/**
 * Render access controls supported by the selected host.
 * @param {{draft:Draft,set:SetDraft,plan:any,replacement:boolean,server:any}} props - Host permissions
 * @returns {Markup} Permission picker
 */
const AccessFields = ({ draft, set, plan, replacement, server }) => {
  const methods = METHODS[draft.kind].filter(
    method => !server || server.auth.includes(method.value)
  );
  const unsupported = GROUPS.filter(
    ([id]) => server && !server.capabilities.includes(id)
  ).map(([id]) => id);
  if (['fine-grained', 'app'].includes(draft.auth)) {
    unsupported.push('packages');
  }
  return html`
    <${SelectField}
      label="Sign-in method"
      value=${draft.auth}
      options=${methods}
      onChange=${set('auth')}
    />
    ${replacement ? html`<p>Renewal keeps existing and requested permissions. You can add more below.</p>` : null}
    <${GitPermissionPicker}
      value=${draft.selected}
      github=${draft.kind === 'github'}
      unavailable=${unsupported}
      onChange=${set('selected')}
    />
    ${plan ? html`<${SignInFields} draft=${draft} set=${set} plan=${plan} replacement=${replacement} />` : null}
    ${replacement ? null : html`<${CheckField} label="Default account for this host" checked=${draft.isDefault} onChange=${set('isDefault')} />`}
  `;
};

/**
 * Start with outstanding requests selected when editing a connection.
 * @param {any} saved - Stored connection
 * @returns {Selection} Initial capability selection
 */
const initialSelection = saved =>
  saved ? unionSelection(saved.selection, saved.needs) : permissionPreset(true);

/**
 * Initialize a new connection or reuse its existing scope selection.
 * @param {string} hostType - Host initially selected
 * @param {any} account - Editing target
 * @returns {Draft} Initial values
 */
const initialDraft = (hostType, account) => {
  const saved = account?.connection;
  const { label = '', clientId = '', appId = '' } = account ?? {};
  const kind = account?.hostType ?? hostType;
  const values = METHODS[kind] ?? METHODS.github;
  return {
    kind,
    baseUrl: saved?.baseUrl ?? HOSTS[kind],
    auth: saved ? saved.auth : values[0].value,
    selected: initialSelection(saved),
    label,
    clientId: clientId ?? '',
    appId: appId ?? '',
    isDefault: true,
    secret: '',
    confirmWrites: false,
  };
};

/**
 * Label the phase that submits the form.
 * @param {any} plan - Permission summary
 * @param {string} auth - Sign-in method
 * @param {boolean} replacement - Existing account
 * @returns {string} Submit label
 */
const submitLabel = (plan, auth, replacement) => {
  if (!plan) {
    return 'Review permissions';
  }
  if (auth === 'device') {
    return 'Get a code';
  }
  if (auth === 'oauth') {
    return 'Authorize in browser';
  }
  return replacement ? 'Verify and replace' : 'Connect';
};

/**
 * Discovery only confirms the exact installation that was checked.
 * @param {any} server - Discovery response
 * @param {Draft} draft - Current endpoint fields
 * @returns {boolean} Whether the server was verified
 */
const matchesServer = (server, draft) =>
  Boolean(
    server?.reachable &&
    server.checkedUrl === draft.baseUrl &&
    server.checkedKind === draft.kind
  );

/**
 * Add or re-authorize a git host connection.
 * @param {{hostType?:string,account?:any,onDone:()=>void,onCancel?:()=>void,onAdvanced?:()=>void}} props - Connection and actions
 * @returns {Markup} Git host setup
 */
export const ConnectionForm = ({
  hostType = 'github',
  account,
  onDone,
  onCancel = onDone,
  onAdvanced,
}) => {
  const [input, set] = useDraft(initialDraft(hostType, account));
  const draft = account?.connection
    ? {
        ...input,
        selected: unionSelection(
          input.selected,
          initialSelection(account.connection)
        ),
      }
    : input;
  const [server, setServer] = useState(/** @type {any} */ (null));
  const [prepared, setPrepared] = useState(/** @type {any} */ (null));
  const [session, setSession] = useState(/** @type {any} */ (null));
  const verified = Boolean(account || matchesServer(server, draft));
  const editing = Boolean(account);
  const permissions = {
    kind: draft.kind,
    baseUrl: draft.baseUrl,
    auth: draft.auth,
    selection: draft.selected,
  };
  const key = JSON.stringify(permissions);
  const plan = prepared?.key === key ? prepared.value : null;
  const submit = useSubmit(async () => {
    if (!plan) {
      const value = await api.post('/git/hosts/permissions', permissions);
      setPrepared({ key, value });
      return;
    }
    const started = await connect(draft, account);
    if (started) {
      setSession(started);
    } else {
      onDone();
    }
  });
  if (session) {
    return html`<${DeviceProgress} ...${{ session, setSession, onDone }} />`;
  }
  return html`<form class="stack" onSubmit=${submit.onSubmit}>
    ${account ? null : html`<${HostSetup} draft=${draft} set=${set} server=${server} onReport=${setServer} />`}
    ${verified ? html`<${AccessFields} draft=${draft} set=${set} plan=${plan} replacement=${editing} server=${server} />` : null}
    <${FormError} message=${submit.error} />
    <${FormActions}>
      ${onAdvanced ? html`<button type="button" onClick=${onAdvanced}>Other sign-in methods</button>` : null}
      <button type="button" onClick=${onCancel}>Cancel</button>
      <${SubmitButton} disabled=${!verified} busy=${submit.busy}
        >${submitLabel(plan, draft.auth, editing)}<//
      >
    <//>
  </form>`;
};
