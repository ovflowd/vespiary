import { useState } from "preact/hooks";

import { Modal } from "../components/dialog.js";
import { Icon } from "../components/icons.js";
import {
  ActionButton,
  Badge,
  Card,
  CheckField,
  Empty,
  ErrorNotice,
  Loading,
  PageHeader,
  StateBadge,
  Tabs,
  TextField,
  Time,
} from "../components/ui.js";
import { api } from "../lib/api.js";
import { clip } from "../lib/format.js";
import { useResource } from "../lib/hooks.js";
import { html } from "../lib/html.js";
import { href, location, navigate, setQuery } from "../lib/router.js";
import { toast } from "../lib/toast.js";

/**
 * @param {{ id: string, onChanged: () => void }} props
 */
function RequestDetail({ id, onChanged }) {
  const request = useResource((signal) => api.get(`/requests/${encodeURIComponent(id)}`, { signal }), [id], {
    events: ["request.*"],
  });
  const [text, setText] = useState("");
  const [close, setClose] = useState(false);
  const [busy, setBusy] = useState(false);
  const data = /** @type {any} */ (request.data);

  /** @param {SubmitEvent} event */
  const reply = async (event) => {
    event.preventDefault();
    if (!text.trim()) return;
    setBusy(true);
    try {
      await api.post(`/requests/${encodeURIComponent(id)}/reply`, { text: text.trim(), close });
      toast(close ? "Replied and closed." : "Reply sent.", "ok");
      setText("");
      setClose(false);
      await request.reload();
      onChanged();
    } catch (error) {
      toast(/** @type {Error} */ (error).message, "danger");
    } finally {
      setBusy(false);
    }
  };

  if (request.loading) return html`<${Loading} />`;
  if (!data) return html`<${ErrorNotice} error=${request.error} retry=${request.reload} />`;
  return html`<${Card}
    title=${data.title}
    actions=${
      data.status === "open"
        ? html`<${ActionButton}
            class="small"
            onClick=${async () => {
              await api.post(`/requests/${encodeURIComponent(id)}/close`, {});
              toast("Request closed.", "ok");
              await request.reload();
              onChanged();
            }}
            >Close<//
          >`
        : html`<${StateBadge} state="closed" />`
    }
  >
    <p class="muted small">
      From ${data.fromLabel} via ${data.source}${data.chatKind ? ` (${data.chatKind})` : ""} ·
      <${Time} at=${data.createdAt} />
      ${data.priority > 0 ? html` · <${Badge} tone="warn" plain=${true}>priority ${data.priority}<//>` : null}
    </p>
    <pre class="prose">${data.text}</pre>
    <hr />
    <h3>Replies</h3>
    ${
      data.replies?.length
        ? html`<ol class="bar-list">
            ${data.replies.map(
              (/** @type {any} */ item) =>
                html`<li class="card">
                  <div class="muted small">
                    ${item.by} · <${Time} at=${item.at} />${item.deliveredAt ? " · delivered" : ""}
                  </div>
                  <pre class="prose">${item.text}</pre>
                </li>`,
            )}
          </ol>`
        : html`<p class="muted small">No replies yet.</p>`
    }
    <form class="form" onSubmit=${reply}>
      <${TextField}
        label="Reply"
        value=${text}
        onInput=${setText}
        multiline=${true}
        rows=${4}
        hint="Delivered to where the request came from (same chat, DM stays DM)."
      />
      <div class="row between">
        <${CheckField} label="Close the request" checked=${close} onChange=${setClose} />
        <button type="submit" class="primary" disabled=${busy || !text.trim()} aria-busy=${busy ? "true" : undefined}>
          Send reply
        </button>
      </div>
    </form>
  <//>`;
}

/** @param {{ id?: string }} props */
export function RequestsPage({ id }) {
  const status = location.value.query.get("status") === "closed" ? "closed" : "open";
  const [composeOpen, setComposeOpen] = useState(false);
  const [title, setTitle] = useState("");
  const [message, setMessage] = useState("");
  const list = useResource((signal) => api.get(`/requests?status=${status}&limit=200`, { signal }), [status], {
    events: ["request.*"],
  });
  const items = /** @type {any[]} */ (/** @type {any} */ (list.data)?.requests ?? []);

  return html`<${PageHeader}
      title="Requests"
      description="Messages for the orchestrator from people and agents, and the answers."
    >
      <button type="button" class="primary" onClick=${() => setComposeOpen(true)}>
        <${Icon} name="plus" />Message the orchestrator
      </button>
    <//>
    <${Tabs}
      label="Request status"
      value=${status}
      onChange=${(/** @type {string} */ next) => setQuery({ status: next === "open" ? null : next })}
      tabs=${[
        { id: "open", label: "Open" },
        { id: "closed", label: "Closed" },
      ]}
    />
    <div class="grid wide" role="tabpanel" id=${`panel-${status}`} aria-labelledby=${`tab-${status}`}>
      <div class="card flush">
        <${ErrorNotice} error=${list.error} retry=${list.reload} />
        ${
          list.loading
            ? html`<${Loading} />`
            : items.length === 0
              ? html`<${Empty} title=${status === "open" ? "Nothing waiting" : "No closed requests"} />`
              : html`<ul class="nav" aria-label=${`${status} requests`}>
                  ${items.map(
                    (item) =>
                      html`<li>
                        <a
                          href=${href(`/requests/${item.id}${status === "closed" ? "?status=closed" : ""}`)}
                          aria-current=${item.id === id ? "page" : undefined}
                        >
                          <span>
                            <strong>${item.title}</strong>
                            <span class="muted small"> · ${item.fromLabel} · <${Time} at=${item.updatedAt} /></span>
                            <div class="muted small">${clip(item.text, 100)}</div>
                          </span>
                        </a>
                      </li>`,
                  )}
                </ul>`
        }
      </div>
      <div>
        ${
          id
            ? html`<${RequestDetail} id=${id} onChanged=${list.reload} />`
            : html`<${Card}><${Empty} title="Pick a request">Its conversation and a reply box appear here.<//><//>`
        }
      </div>
    </div>
    <${Modal}
      open=${composeOpen}
      title="Message the orchestrator"
      onClose=${() => setComposeOpen(false)}
      onSubmit=${async () => {
        try {
          const created = /** @type {any} */ (
            await api.post("/requests", { text: message.trim(), ...(title.trim() ? { title: title.trim() } : {}) })
          );
          toast("Sent to the orchestrator.", "ok");
          setComposeOpen(false);
          setTitle("");
          setMessage("");
          navigate(`/requests/${created.id}`);
        } catch (error) {
          toast(/** @type {Error} */ (error).message, "danger");
        }
      }}
    >
      <${TextField} label="Title (optional)" value=${title} onInput=${setTitle} />
      <${TextField}
        label="Message"
        value=${message}
        onInput=${setMessage}
        multiline=${true}
        rows=${6}
        required=${true}
      />
      <div class="actions">
        <button type="button" onClick=${() => setComposeOpen(false)}>Cancel</button>
        <button type="submit" class="primary" disabled=${!message.trim()}>Send</button>
      </div>
    <//>`;
}
