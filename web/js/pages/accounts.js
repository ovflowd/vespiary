import { useState } from "preact/hooks";

import { confirmAction, Modal } from "../components/dialog.js";
import { AccountForm } from "../components/forms.js";
import { Icon } from "../components/icons.js";
import { ProviderStatus } from "../components/providers.js";
import {
  ActionButton,
  Badge,
  Card,
  CopyButton,
  Empty,
  ErrorNotice,
  Loading,
  PageHeader,
  TextField,
  Time,
} from "../components/ui.js";
import { api } from "../lib/api.js";
import { AUTH_KIND_LABELS, PROVIDERS, providerLabel } from "../lib/constants.js";
import { useResource } from "../lib/hooks.js";
import { html } from "../lib/html.js";
import { toast } from "../lib/toast.js";

/**
 * @param {{ account: any, onDone: () => void, onCancel: () => void }} props
 */
function ReplaceSecret({ account, onDone, onCancel }) {
  const [secret, setSecret] = useState("");
  const [error, setError] = useState(/** @type {string | null} */ (null));
  /** @param {SubmitEvent} event */
  const submit = async (event) => {
    event.preventDefault();
    try {
      await api.patch(`/accounts/${encodeURIComponent(account.id)}`, { secret });
      toast("Credential replaced.", "ok");
      onDone();
    } catch (caught) {
      setError(/** @type {Error} */ (caught).message);
    }
  };
  return html`<form class="form" onSubmit=${submit}>
    <${TextField}
      label=${account.authKind === "oauth_token" ? "New OAuth token" : "New API key"}
      type="password"
      value=${secret}
      onInput=${setSecret}
      required=${true}
      autocomplete="new-password"
      mono=${true}
    />
    ${error ? html`<div class="notice danger" role="alert"><p>${error}</p></div>` : null}
    <div class="actions">
      <button type="button" onClick=${onCancel}>Cancel</button>
      <button type="submit" class="primary" disabled=${!secret}>Replace</button>
    </div>
  </form>`;
}

/**
 * How to sign a `cli_login` account in: its CLI keeps the login in a per-account home on each node.
 * @param {{ account: any, onClose: () => void }} props
 */
function LoginCommand({ account, onClose }) {
  const login = useResource(
    (signal) => api.get(`/accounts/${encodeURIComponent(account.id)}/login`, { signal }),
    [account.id],
  );
  const data = /** @type {any} */ (login.data);
  return html`<div class="stack">
    <${ErrorNotice} error=${login.error} retry=${login.reload} />
    ${
      data
        ? html`<p>Run this as the daemon's user on every node that should use ${account.label}:</p>
            <div class="secret-once"><code>${data.command}</code><${CopyButton} text=${data.command} /></div>
            ${data.note ? html`<p class="muted small">${data.note}</p>` : null}
            <p class="muted small">Then press Test to check the login.</p>`
        : login.loading
          ? html`<${Loading} />`
          : null
    }
    <div class="actions"><button type="button" class="primary" onClick=${onClose}>Done</button></div>
  </div>`;
}

/** @param {{ account: any, reload: () => void, onReplace: (account: any) => void, onLogin: (account: any) => void }} props */
function AccountRow({ account, reload, onReplace, onLogin }) {
  const id = encodeURIComponent(account.id);
  const test = async () => {
    /** @type {any} */
    const result = await api.post(`/accounts/${id}/test`, {});
    toast(result.detail ?? (result.ok ? "The credential works." : "The test failed."), result.ok ? "ok" : "danger");
    reload();
  };
  const toggle = async () => {
    await api.patch(`/accounts/${id}`, { enabled: !account.enabled });
    reload();
  };
  const remove = async () => {
    const ok = await confirmAction({
      title: `Remove ${account.label}?`,
      body: "Its stored credential is deleted. Jobs already running keep their environment.",
      confirmLabel: "Remove account",
      danger: true,
    });
    if (!ok) return;
    await api.del(`/accounts/${id}`);
    toast("Account removed.", "ok");
    reload();
  };
  return html`<tr>
    <th scope="row">
      ${account.label}
      <div class="muted small">${account.id}</div>
    </th>
    <td>${providerLabel(account.provider)}</td>
    <td class="small">
      ${AUTH_KIND_LABELS[account.authKind] ?? account.authKind}
      ${account.secret?.set ? html`<div class="muted mono" title="SHA-256 prefix of the stored value">${account.secret.fingerprint}</div>` : null}
    </td>
    <td>${account.enabled ? html`<${Badge} tone="ok">enabled<//>` : html`<${Badge}>disabled<//>`}</td>
    <td class="num">${account.weight}</td>
    <td class="small">
      <${Time} at=${account.lastUsedAt} />
      ${account.lastError ? html`<div class="error" title=${account.lastError}>${account.lastError}</div>` : null}
    </td>
    <td class="actions-cell">
      <${ActionButton} class="small" onClick=${test} label=${`Test ${account.label}`}>Test<//>
      <${ActionButton} class="small" onClick=${toggle}>${account.enabled ? "Disable" : "Enable"}<//>
      ${
        account.authKind === "cli_login"
          ? html`<button type="button" class="small" onClick=${() => onLogin(account)}>Login command</button>`
          : html`<button type="button" class="small" onClick=${() => onReplace(account)}>Replace key</button>`
      }
      <${ActionButton} class="small danger" onClick=${remove} label=${`Remove ${account.label}`}
        ><${Icon} name="trash"
      /><//>
    </td>
  </tr>`;
}

export function AccountsPage() {
  const accounts = useResource((signal) => api.get("/accounts", { signal }), []);
  const [adding, setAdding] = useState(false);
  const [replacing, setReplacing] = useState(/** @type {any} */ (null));
  const [loggingIn, setLoggingIn] = useState(/** @type {any} */ (null));
  const list = /** @type {any[]} */ (/** @type {any} */ (accounts.data)?.accounts ?? []);
  const byProvider = PROVIDERS.map((provider) => ({
    provider,
    accounts: list.filter((account) => account.provider === provider.id),
  })).filter((group) => group.accounts.length > 0);

  return html`<${PageHeader}
      title="Accounts"
      description="Credentials the agents run with. Several per provider are rotated by weight and skipped while rate-limited."
    >
      <button type="button" class="primary" onClick=${() => setAdding(true)}><${Icon} name="plus" />Add account</button>
    <//>
    <div class="stack">
      <${ErrorNotice} error=${accounts.error} retry=${accounts.reload} />
      ${
        accounts.loading
          ? html`<${Loading} />`
          : byProvider.length === 0
            ? html`<${Card}
                ><${Empty} title="No accounts yet"
                  >Add an API key, an OAuth token, or use a CLI login on the nodes.<//
                ><//
              >`
            : html`<div class="card flush table-wrap">
                <table>
                  <caption class="sr-only">
                    Accounts
                  </caption>
                  <thead>
                    <tr>
                      <th scope="col">Account</th>
                      <th scope="col">Provider</th>
                      <th scope="col">Credential</th>
                      <th scope="col">State</th>
                      <th scope="col" class="num">Weight</th>
                      <th scope="col">Last used</th>
                      <th scope="col"><span class="sr-only">Actions</span></th>
                    </tr>
                  </thead>
                  <tbody>
                    ${byProvider.flatMap((group) =>
                      group.accounts.map(
                        (account) =>
                          html`<${AccountRow}
                            account=${account}
                            reload=${accounts.reload}
                            onReplace=${setReplacing}
                            onLogin=${setLoggingIn}
                          />`,
                      ),
                    )}
                  </tbody>
                </table>
              </div>`
      }
      <${ProviderStatus} />
    </div>
    <${Modal} open=${adding} title="Add an account" onClose=${() => setAdding(false)} wide=${true}>
      ${
        adding
          ? html`<${AccountForm}
              onDone=${(/** @type {any} */ account) => {
                setAdding(false);
                if (account?.authKind === "cli_login") setLoggingIn(account);
                void accounts.reload();
              }}
              onCancel=${() => setAdding(false)}
            />`
          : null
      }
    <//>
    <${Modal}
      open=${Boolean(replacing)}
      title=${`Replace the credential of ${replacing?.label ?? ""}`}
      onClose=${() => setReplacing(null)}
    >
      ${
        replacing
          ? html`<${ReplaceSecret}
              account=${replacing}
              onDone=${() => {
                setReplacing(null);
                void accounts.reload();
              }}
              onCancel=${() => setReplacing(null)}
            />`
          : null
      }
    <//>
    <${Modal}
      open=${Boolean(loggingIn)}
      title=${`Sign ${loggingIn?.label ?? ""} in`}
      onClose=${() => setLoggingIn(null)}
    >
      ${loggingIn ? html`<${LoginCommand} account=${loggingIn} onClose=${() => setLoggingIn(null)} />` : null}
    <//>`;
}
