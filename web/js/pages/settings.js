import { useEffect, useState } from "preact/hooks";

import { confirmAction } from "../components/dialog.js";
import { humanize, MANAGED_ELSEWHERE, SchemaForm } from "../components/schema-form.js";
import { Card, Empty, ErrorNotice, Loading, PageHeader, Time } from "../components/ui.js";
import { api, ApiError } from "../lib/api.js";
import { useResource } from "../lib/hooks.js";
import { html } from "../lib/html.js";
import { href } from "../lib/router.js";
import { loadSection, patchSection } from "../lib/settings.js";
import { toast } from "../lib/toast.js";

const DESCRIPTIONS = /** @type {Record<string, string>} */ ({
  instance: "Name, public address and time zone.",
  orchestrator: "Which agent coordinates, how it runs, and when it is nudged or restarted.",
  swarm: "Worker agents: provider, concurrency, retries and review.",
  providers: "Per-CLI command, extra arguments and environment.",
  messaging: "Chat-wide behaviour: progress, approvals, attachments, voice notes, rate limits.",
  dashboard: "Passkey relying party, allowed origins and session length.",
  executor: "How jobs are launched and how their commits are authored.",
  security: "The command gate for agents.",
  janitor: "Cleanup of worktrees, logs, events and samples.",
});

/** Sections whose reset would also wipe things configured elsewhere. */
const NO_RESET = new Set(["messaging"]);

/**
 * @param {{ section: string, schema: any }} props
 */
function SectionEditor({ section, schema }) {
  const entry = useResource(() => loadSection(section), [section], { events: ["settings.changed"] });
  const [draft, setDraft] = useState(/** @type {any} */ (null));
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(/** @type {string | null} */ (null));

  useEffect(() => {
    if (entry.data && !dirty) setDraft(structuredClone(entry.data.value));
  }, [entry.data]);

  if (entry.loading || !draft) {
    return html`<${ErrorNotice}
        error=${entry.error}
        retry=${entry.reload}
      />${entry.error ? null : html`<${Loading} />`}`;
  }

  /** @param {SubmitEvent} event */
  const save = async (event) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const patch = Object.fromEntries(
        Object.entries(draft).filter(([key]) => !MANAGED_ELSEWHERE[`${section}.${key}`]),
      );
      await patchSection(section, patch, entry.data?.version);
      setDirty(false);
      toast(`${humanize(section)} settings saved.`, "ok");
      await entry.reload();
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 409) {
        setError(
          "Someone changed these settings meanwhile. Reload to see their version, then apply your change again.",
        );
      } else if (caught instanceof ApiError && Array.isArray(caught.details)) {
        setError(
          `${caught.message}: ${caught.details
            .map((/** @type {any} */ issue) => `${[section, ...(issue.path ?? [])].join(".")}: ${issue.message}`)
            .join("; ")}`,
        );
      } else {
        setError(/** @type {Error} */ (caught).message);
      }
    } finally {
      setBusy(false);
    }
  };

  const reset = async () => {
    const ok = await confirmAction({
      title: `Reset ${humanize(section)} to defaults?`,
      body: "Every value in this section goes back to its default.",
      confirmLabel: "Reset",
      danger: true,
    });
    if (!ok) return;
    try {
      await api.put(`/settings/${encodeURIComponent(section)}`, {});
      setDirty(false);
      toast(`${humanize(section)} settings reset.`, "ok");
      await entry.reload();
    } catch (caught) {
      toast(/** @type {Error} */ (caught).message, "danger");
    }
  };

  const discard = () => {
    setDirty(false);
    setDraft(structuredClone(entry.data?.value));
    void entry.reload();
  };

  return html`<form class="form" onSubmit=${save}>
    <p class="muted small">
      Version
      ${entry.data?.version}${entry.data?.updatedBy ? html` · changed by ${entry.data.updatedBy} <${Time} at=${entry.data.updatedAt} />` : null}.
      From the CLI: <code>vespiary config get ${section}</code>,
      <code>vespiary config set ${section}.${"<key> <value>"}</code>.
    </p>
    <${SchemaForm}
      section=${section}
      schema=${schema}
      value=${draft}
      onChange=${(/** @type {any} */ next) => {
        setDraft(next);
        setDirty(true);
      }}
    />
    ${error ? html`<div class="notice danger" role="alert"><p>${error}</p></div>` : null}
    <div class="actions">
      ${NO_RESET.has(section) ? null : html`<button type="button" class="ghost" onClick=${reset}>Reset to defaults</button>`}
      <button type="button" onClick=${discard} disabled=${!dirty}>Discard changes</button>
      <button type="submit" class="primary" disabled=${busy || !dirty} aria-busy=${busy ? "true" : undefined}>
        Save ${humanize(section)}
      </button>
    </div>
  </form>`;
}

/** @param {{ section?: string }} props */
export function SettingsPage({ section }) {
  const schema = useResource((signal) => api.get("/settings/schema", { signal }), []);
  const sections = /** @type {Record<string, any>} */ (/** @type {any} */ (schema.data)?.sections ?? {});
  const names = Object.keys(sections);
  const current = section ?? names[0];
  const known = current !== undefined && Object.hasOwn(sections, current);

  return html`<${PageHeader}
      title="Settings"
      description="Every runtime setting, per section. Changes apply cluster-wide."
    />
    <${ErrorNotice} error=${schema.error} retry=${schema.reload} />
    ${
      !schema.data || !current
        ? schema.error
          ? null
          : html`<${Loading} />`
        : html`<div class="wizard">
            <nav aria-label="Settings sections">
              <ul class="nav">
                ${names.map(
                  (name) =>
                    html`<li>
                      <a href=${href(`/settings/${name}`)} aria-current=${name === current ? "page" : undefined}
                        >${humanize(name)}</a
                      >
                    </li>`,
                )}
              </ul>
            </nav>
            ${
              known
                ? html`<${Card} title=${humanize(current)}>
                    <p class="muted">${DESCRIPTIONS[current] ?? ""}</p>
                    <${SectionEditor} section=${current} schema=${sections[current]} />
                  <//>`
                : html`<${Card}>
                    <${Empty} title=${`There is no settings section named “${current}”`}>
                      <p>Pick one of the sections listed here.</p>
                    <//>
                  <//>`
            }
          </div>`
    }`;
}
