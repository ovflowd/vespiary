import { useState } from "preact/hooks";

import { api, ApiError } from "../lib/api.js";
import { INSTALLABLE_AGENTS, providerLabel } from "../lib/constants.js";
import { useResource } from "../lib/hooks.js";
import { html } from "../lib/html.js";
import { Icon } from "./icons.js";
import { ActionButton, Badge, Card, ErrorNotice, Loading } from "./ui.js";

/**
 * Which agent CLIs are installed on this node and whether they are logged in (GET /providers).
 */
export function ProviderStatus() {
  const [refresh, setRefresh] = useState(0);
  const providers = useResource(
    (signal) => (refresh > 0 ? api.get("/providers?refresh=1", { signal }) : api.get("/providers", { signal })),
    [refresh],
  );
  const list = /** @type {any[]} */ (/** @type {any} */ (providers.data)?.providers ?? []);
  const unsupported = providers.error instanceof ApiError && providers.error.status === 404;
  const notInstalled = list
    .filter((provider) => !provider.detected?.installed && INSTALLABLE_AGENTS.includes(provider.id))
    .map((provider) => provider.id);

  return html`<${Card}
    title="Agent CLIs on this node"
    actions=${html`<${ActionButton} class="small" onClick=${() => setRefresh(refresh + 1)}><${Icon} name="refresh" />Check again<//>`}
  >
    ${
      unsupported
        ? html`<p class="muted small">This daemon does not report CLI detection.</p>`
        : html`<${ErrorNotice} error=${providers.error} retry=${providers.reload} />`
    }
    ${
      providers.loading
        ? html`<${Loading} label="Detecting installed CLIs…" />`
        : list.length > 0
          ? html`<div class="table-wrap">
                <table>
                  <caption class="sr-only">
                    Agent CLIs
                  </caption>
                  <thead>
                    <tr>
                      <th scope="col">Provider</th>
                      <th scope="col">Installed</th>
                      <th scope="col">Logged in</th>
                      <th scope="col">Can be</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${list.map((provider) => {
                      const detect = provider.detected ?? {};
                      const roles = [
                        !provider.roles?.orchestrator && provider.capabilities?.orchestrator && "orchestrator",
                        !provider.roles?.swarm && provider.capabilities?.swarm && "swarm worker",
                        !provider.roles?.research && "research",
                      ].filter(Boolean);
                      const problems = [provider.roles?.orchestrator, provider.roles?.swarm].filter(Boolean);
                      return html`<tr>
                        <th scope="row">${provider.label ?? providerLabel(provider.id)}</th>
                        <td>
                          ${
                            detect.installed
                              ? html`<${Badge} tone="ok">${detect.version ?? "yes"}<//>`
                              : html`<${Badge} tone="warn">not found<//>`
                          }
                          ${detect.detail ? html`<div class="muted small">${detect.detail}</div>` : null}
                        </td>
                        <td>
                          ${
                            detect.authenticated === true
                              ? html`<${Badge} tone="ok">yes<//>`
                              : detect.authenticated === false
                                ? html`<${Badge} tone="warn">no<//>`
                                : html`<span class="muted">unknown</span>`
                          }
                        </td>
                        <td class="small">
                          ${roles.join(", ") || "—"}
                          ${problems.length > 0 ? html`<div class="muted" title=${problems.join("\n")}>${problems[0]}</div>` : null}
                        </td>
                      </tr>`;
                    })}
                  </tbody>
                </table>
              </div>
              ${
                notInstalled.length > 0
                  ? html`<p class="muted small">
                      Install the missing CLIs on every node with
                      <code>vespiary install agents ${notInstalled.join(",")}</code>.
                    </p>`
                  : null
              }`
          : null
    }
  <//>`;
}
