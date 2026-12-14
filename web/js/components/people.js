import { useState } from "preact/hooks";

import { api } from "../lib/api.js";
import { platformLabel } from "../lib/constants.js";
import { useResource } from "../lib/hooks.js";
import { html } from "../lib/html.js";
import { toast } from "../lib/toast.js";
import { confirmAction, Modal } from "./dialog.js";
import { PersonForm } from "./forms.js";
import { Icon } from "./icons.js";
import { ActionButton, Badge, Card, Empty, ErrorNotice, Loading, SecretOnce, Time } from "./ui.js";

/**
 * People, their roles and chat identities, and link codes. Used by the Messaging page and the setup wizard.
 * @param {{ compact?: boolean }} props
 */
export function PeoplePanel({ compact }) {
  const people = useResource((signal) => api.get("/people", { signal }), []);
  const [editing, setEditing] = useState(/** @type {any} */ (null));
  const [adding, setAdding] = useState(false);
  const [linkCode, setLinkCode] = useState(
    /** @type {{ person: any, code: string, expiresAt: number } | null} */ (null),
  );
  const list = /** @type {any[]} */ (/** @type {any} */ (people.data)?.people ?? []);

  /** @param {any} person */
  const createCode = async (person) => {
    /** @type {any} */
    const created = await api.post(`/people/${encodeURIComponent(person.id)}/link-code`, {});
    setLinkCode({ person, code: created.code, expiresAt: created.expiresAt });
  };

  /** @param {any} person @param {string} platform @param {string} platformId */
  const unlink = async (person, platform, platformId) => {
    await api.del(
      `/people/${encodeURIComponent(person.id)}/identities/${encodeURIComponent(platform)}/${encodeURIComponent(platformId)}`,
    );
    toast(`Unlinked ${platformLabel(platform)} ${platformId}.`, "ok");
    await people.reload();
  };

  /** @param {any} person */
  const remove = async (person) => {
    const ok = await confirmAction({
      title: `Remove ${person.name}?`,
      body: "Messages from their chat identities are ignored afterwards.",
      confirmLabel: "Remove person",
      danger: true,
    });
    if (!ok) return;
    await api.del(`/people/${encodeURIComponent(person.id)}`);
    toast(`${person.name} removed.`, "ok");
    await people.reload();
  };

  return html`<div class="stack">
    <div class="row between">
      <p class="muted">
        Vespiary only listens to people listed here; unknown senders are ignored (except <code>/link</code>).
      </p>
      <button type="button" class="primary" onClick=${() => setAdding(true)}><${Icon} name="plus" />Add person</button>
    </div>
    <${ErrorNotice} error=${people.error} retry=${people.reload} />
    ${
      people.loading
        ? html`<${Loading} />`
        : list.length === 0
          ? html`<${Card}><${Empty} title="Nobody yet">Add yourself as owner first.<//><//>`
          : html`<div class=${compact ? "stack" : "grid wide"}>
              ${list.map(
                (person) =>
                  html`<article class="card stack" aria-labelledby=${`person-${person.id}`}>
                    <div class="row between">
                      <h3 id=${`person-${person.id}`}>${person.name}</h3>
                      <div class="row">
                        ${person.roles.map((/** @type {string} */ role) => html`<${Badge} tone=${role === "owner" ? "info" : "neutral"} plain=${true}>${role}<//>`)}
                      </div>
                    </div>
                    ${
                      Object.entries(person.identities).some(([, ids]) => /** @type {string[]} */ (ids).length > 0)
                        ? html`<ul class="chips" aria-label=${`Chat identities of ${person.name}`}>
                            ${Object.entries(person.identities).flatMap(([platform, ids]) =>
                              /** @type {string[]} */ (ids).map(
                                (platformId) =>
                                  html`<li class="chip">
                                    ${platformLabel(platform)}: ${platformId}
                                    <${ActionButton}
                                      label=${`Unlink ${platformLabel(platform)} ${platformId}`}
                                      onClick=${() => unlink(person, platform, platformId)}
                                      ><${Icon} name="close"
                                    /><//>
                                  </li>`,
                              ),
                            )}
                          </ul>`
                        : html`<p class="muted small">No chat identity linked yet.</p>`
                    }
                    ${person.preferDm ? html`<p class="small muted">Prefers direct messages.</p>` : null}
                    <div class="row end">
                      <${ActionButton} class="small" onClick=${() => createCode(person)}>Link code<//>
                      <button type="button" class="small" onClick=${() => setEditing(person)}>Edit</button>
                      <${ActionButton}
                        class="small danger"
                        onClick=${() => remove(person)}
                        label=${`Remove ${person.name}`}
                        ><${Icon} name="trash"
                      /><//>
                    </div>
                  </article>`,
              )}
            </div>`
    }
    <${Modal} open=${adding} title="Add a person" onClose=${() => setAdding(false)} wide=${true}>
      ${
        adding
          ? html`<${PersonForm}
              onDone=${() => {
                setAdding(false);
                void people.reload();
              }}
              onCancel=${() => setAdding(false)}
            />`
          : null
      }
    <//>
    <${Modal}
      open=${Boolean(editing)}
      title=${`Edit ${editing?.name ?? ""}`}
      onClose=${() => setEditing(null)}
      wide=${true}
    >
      ${
        editing
          ? html`<${PersonForm}
              person=${editing}
              onDone=${() => {
                setEditing(null);
                void people.reload();
              }}
              onCancel=${() => setEditing(null)}
            />`
          : null
      }
    <//>
    <${Modal}
      open=${Boolean(linkCode)}
      title=${`Link code for ${linkCode?.person.name ?? ""}`}
      onClose=${() => {
        setLinkCode(null);
        void people.reload();
      }}
    >
      ${
        linkCode
          ? html`<p>
                Ask ${linkCode.person.name} to send this message to the bot or the group, from the account to link:
              </p>
              <${SecretOnce} value=${`/link ${linkCode.code}`} note="" />
              <p class="muted small">Valid until <${Time} at=${linkCode.expiresAt} />, once.</p>`
          : null
      }
    <//>
  </div>`;
}
