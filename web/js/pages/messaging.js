import { useState } from "preact/hooks";

import { ChannelCard, ChannelForm } from "../components/channels.js";
import { Modal } from "../components/dialog.js";
import { Icon } from "../components/icons.js";
import { PeoplePanel } from "../components/people.js";
import { Card, Empty, ErrorNotice, Loading, PageHeader, TabPanel, Tabs } from "../components/ui.js";
import { api } from "../lib/api.js";
import { useResource } from "../lib/hooks.js";
import { html } from "../lib/html.js";
import { href, location, setQuery } from "../lib/router.js";

function ChannelsPanel() {
  const messaging = useResource((signal) => api.get("/messaging/channels", { signal }), [], {
    events: ["messaging.status", "settings.changed"],
  });
  const [adding, setAdding] = useState(false);
  const channels = /** @type {any[]} */ (/** @type {any} */ (messaging.data)?.channels ?? []);
  const ids = channels.map((channel) => channel.id);

  return html`<div class="stack">
    <div class="row between">
      <p class="muted">
        WhatsApp, Telegram, Discord and Slack. Chat-wide options (progress level, approvals, attachments, voice notes)
        are under <a href=${href("/settings/messaging")}>Settings → messaging</a>.
      </p>
      <button type="button" class="primary" onClick=${() => setAdding(true)}><${Icon} name="plus" />Add channel</button>
    </div>
    <${ErrorNotice} error=${messaging.error} retry=${messaging.reload} />
    ${
      messaging.loading
        ? html`<${Loading} />`
        : channels.length === 0
          ? html`<${Card}><${Empty} title="No channels yet">Add one to reach Vespiary from your phone.<//><//>`
          : html`<div class="grid wide">
              ${channels.map((channel) => html`<${ChannelCard} channel=${channel} allIds=${ids} onChanged=${messaging.reload} />`)}
            </div>`
    }
    <${Modal} open=${adding} title="Add a channel" onClose=${() => setAdding(false)} wide=${true}>
      ${
        adding
          ? html`<${ChannelForm}
              existingIds=${ids}
              onDone=${() => {
                setAdding(false);
                void messaging.reload();
              }}
              onCancel=${() => setAdding(false)}
            />`
          : null
      }
    <//>
  </div>`;
}

export function MessagingPage() {
  const tab = location.value.query.get("tab") === "people" ? "people" : "channels";
  return html`<${PageHeader} title="Messaging & people" description="Chat channels and the humans Vespiary talks to." />
    <${Tabs}
      label="Messaging"
      value=${tab}
      onChange=${(/** @type {string} */ next) => setQuery({ tab: next === "channels" ? null : next })}
      tabs=${[
        { id: "channels", label: "Channels" },
        { id: "people", label: "People & identities" },
      ]}
    />
    <${TabPanel} id=${tab}>${tab === "people" ? html`<${PeoplePanel} />` : html`<${ChannelsPanel} />`}<//>`;
}
