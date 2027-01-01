import { useRef } from 'preact/hooks';

import { html } from '../lib/html.mjs';
import { Toggle } from './policy-fields.mjs';
import { SettingRow } from './settings-card.mjs';

/** @import { Markup } from '../types.d.ts' */
/** @typedef {Record<string,string>} Trailers */

const ASSISTED = /^assisted-by$/i;

/**
 * The `Assisted-by` line among the project's commit trailers, which the CLI and
 * API can set too. The other trailers stay as they are, and a line switched off
 * comes back as it was.
 *
 * @param {{trailers?:Trailers,onChange:(trailers:Trailers|undefined)=>void}} props - The project's trailers and what takes the changed ones
 * @returns {Markup} Markup for the commit message settings
 */
export const CommitMessages = ({ trailers = {}, onChange }) => {
  const label = 'Say which agent assisted';
  const entries = Object.entries(trailers);
  const others = entries.filter(([key]) => !ASSISTED.test(key));
  const own = entries.find(([key]) => ASSISTED.test(key));
  const removed = useRef(/** @type {[string,string]|undefined} */ (undefined));
  /** @param {boolean} on - Whether commits get the line */
  const change = on => {
    if (!on) {
      removed.current = own;
    }
    const line = removed.current ?? ['Assisted-by', '{agent}'];
    const next = Object.fromEntries(on ? [...others, line] : others);
    onChange(Object.keys(next).length ? next : undefined);
  };
  return html`<section
    class="settings-group"
    aria-label="Git policy · Commit messages"
  >
    <h4>Commit messages</h4>
    <${SettingRow}
      label=${label}
      line=${html`<div class="setting-line">
        <div class="settings-line"><strong>${label}</strong></div>
        <span class="setting-end"
          ><${Toggle} label=${label} checked=${Boolean(own)} onChange=${change}
        /></span>
      </div>`}
      help="Commits Vespiary writes get an Assisted-by line with the agent and model, in place of Co-Authored-By lines. A node on an older version takes no writing jobs of this project."
    >
      ${
        own &&
        own[1] !== '{agent}' &&
        html`<div class="small muted">
          This project writes <code>${`${own[0]}: ${own[1]}`}</code>
        </div>`
      }
    <//>
  </section>`;
};
