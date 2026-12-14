import { useEffect, useRef, useState } from "preact/hooks";

import { actorLabel } from "../lib/format.js";
import { html } from "../lib/html.js";
import { connection } from "../lib/live.js";
import { href, location } from "../lib/router.js";
import { authState, signOut } from "../lib/session.js";
import { status } from "../lib/status.js";
import { cycleTheme, theme } from "../lib/theme.js";
import { toastError } from "../lib/toast.js";
import { Icon } from "./icons.js";

/**
 * @typedef {object} NavItem
 * @property {string} path
 * @property {string} label
 * @property {string} icon
 * @property {string} group
 * @property {(s: import('../lib/status.js').Status) => number} [count]
 */

/** @type {NavItem[]} */
export const NAV = [
  { path: "/", label: "Overview", icon: "overview", group: "Operate" },
  {
    path: "/queue",
    label: "Queue",
    icon: "queue",
    group: "Operate",
    count: (s) => (s.jobs.queued ?? 0) + (s.jobs.running ?? 0) + (s.jobs.leased ?? 0),
  },
  { path: "/orchestrator", label: "Orchestrator", icon: "orchestrator", group: "Operate" },
  { path: "/requests", label: "Requests", icon: "requests", group: "Operate", count: (s) => s.requests.open },
  { path: "/approvals", label: "Approvals", icon: "approvals", group: "Operate", count: (s) => s.approvals.pending },
  { path: "/usage", label: "Usage", icon: "usage", group: "Observe" },
  { path: "/nodes", label: "Nodes", icon: "nodes", group: "Observe" },
  { path: "/projects", label: "Projects", icon: "projects", group: "Configure" },
  { path: "/accounts", label: "Accounts", icon: "accounts", group: "Configure" },
  { path: "/messaging", label: "Messaging & people", icon: "messaging", group: "Configure" },
  { path: "/settings", label: "Settings", icon: "settings", group: "Configure" },
  { path: "/security", label: "Security", icon: "security", group: "Configure" },
  { path: "/setup", label: "Setup wizard", icon: "setup", group: "Configure" },
];

/** @param {string} path */
function isCurrent(path) {
  const current = location.value.path;
  if (path === "/") return current === "/";
  return current === path || current.startsWith(`${path}/`) || (path === "/queue" && current.startsWith("/jobs/"));
}

const CONNECTION_TEXT = { connecting: "Reconnecting…", open: "Live", offline: "Offline" };
const THEME_TEXT = { system: "Theme: system", light: "Theme: light", dark: "Theme: dark" };

/**
 * @param {{ children: any }} props
 */
export function Shell({ children }) {
  const [navOpen, setNavOpen] = useState(false);
  const first = useRef(true);
  const path = location.value.path;

  useEffect(() => {
    setNavOpen(false);
    if (first.current) {
      first.current = false;
      return;
    }
    requestAnimationFrame(() => document.getElementById("page-title")?.focus());
  }, [path]);

  useEffect(() => {
    if (!navOpen) return undefined;
    /** @param {KeyboardEvent} event */
    const onKey = (event) => {
      if (event.key === "Escape") setNavOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [navOpen]);

  const current = status.value;
  const instance = authState.value?.instance.name ?? "Vespiary";
  const groups = [...new Set(NAV.map((item) => item.group))];

  return html`<div class="shell" data-nav=${navOpen ? "open" : "closed"}>
    <a
      class="skip-link"
      href="#main"
      onClick=${(/** @type {Event} */ event) => {
        event.preventDefault();
        document.getElementById("main")?.focus();
      }}
      >Skip to content</a
    >
    <div class="topbar">
      <button
        type="button"
        class="ghost icon"
        aria-label="Open navigation"
        aria-expanded=${navOpen}
        aria-controls="sidebar"
        onClick=${() => setNavOpen(true)}
      >
        <${Icon} name="menu" />
      </button>
      <strong>${instance}</strong>
    </div>
    ${navOpen ? html`<button type="button" class="scrim" aria-label="Close navigation" onClick=${() => setNavOpen(false)}></button>` : null}
    <aside class="sidebar" id="sidebar">
      <a class="brand" href=${href("/")}>
        <img src="/ui/favicon.svg" alt="" />
        <span>Vespiary<small>${instance}</small></span>
      </a>
      <nav aria-label="Main">
        ${groups.map(
          (group) =>
            html`<div class="nav-group" id=${`nav-${group}`}>${group}</div>
              <ul class="nav" aria-labelledby=${`nav-${group}`}>
                ${NAV.filter((item) => item.group === group).map((item) => {
                  const count = current && item.count ? item.count(current) : 0;
                  return html`<li>
                    <a href=${href(item.path)} aria-current=${isCurrent(item.path) ? "page" : undefined}>
                      <${Icon} name=${item.icon} />
                      <span>${item.label}</span>
                      ${count > 0 ? html`<span class="count" aria-label=${`${count} active`}>${count}</span>` : null}
                    </a>
                  </li>`;
                })}
              </ul>`,
        )}
      </nav>
      <div class="sidebar-footer">
        <span role="status">
          <span
            class=${`badge ${connection.value === "open" ? "ok" : connection.value === "offline" ? "danger" : "warn"}`}
          >
            ${CONNECTION_TEXT[connection.value]}
          </span>
        </span>
        ${
          current
            ? html`<span>${current.node.name} · ${current.node.mode}${current.node.leader ? " · leader" : ""}</span>
                <span>v${current.node.version}</span>`
            : null
        }
        <span class="truncate" title=${authState.value?.user?.actor}>${actorLabel(authState.value?.user?.actor)}</span>
        <div class="row">
          <button
            type="button"
            class="small"
            onClick=${cycleTheme}
            aria-label=${`${THEME_TEXT[theme.value]}. Change theme`}
          >
            <${Icon} name=${theme.value === "dark" ? "moon" : "sun"} />${THEME_TEXT[theme.value]}
          </button>
          <button type="button" class="small" onClick=${() => signOut().catch(toastError)}>
            <${Icon} name="logout" />Sign out
          </button>
        </div>
      </div>
    </aside>
    <main class="main" id="main" tabindex="-1">${children}</main>
  </div>`;
}
