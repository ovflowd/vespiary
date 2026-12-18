import { useState } from 'preact/hooks';

import { html } from '../lib/html.mjs';
import { ActionButton } from './buttons.mjs';
import { LogBox } from './log-box.mjs';
import { Markdown } from './markdown.mjs';
import { Badge } from './ui.mjs';

/** @import { Ref } from 'preact' */
/** @import { Entry } from '../lib/transcript.mjs' */
/** @import { Markup } from '../types.d.ts' */

const PREVIEW = 4000;

/**
 * @param {{row:Entry}} props - Shell invocation and latest result
 * @returns {Markup} Expandable command
 */
const Command = ({ row }) => {
  const [all, setAll] = useState(false);
  const output = row.output ?? '';
  return html`<details>
    <summary>
      <code>${row.text}</code>
      <${Badge} tone=${row.failed ? 'danger' : 'neutral'}>${row.status}<//>
      ${row.duration !== undefined && html`<span class="muted small">${row.duration} ms</span>`}
    </summary>
    <${LogBox}
      label=${`Command output ${(row.key ?? 0) + 1} for ${row.text}`}
      text=${all ? output : output.slice(0, PREVIEW)}
    />
    ${!all && output.length > PREVIEW && html`<${ActionButton} onClick=${() => setAll(true)}>Show all<//>`}
  </details>`;
};

/**
 * @param {{row:Entry}} props - One transcript entry
 * @returns {Markup} A safe message or plain provider activity
 */
const Row = ({ row }) => {
  switch (row.kind) {
    case 'message':
      return html`<${Markdown} text=${row.text} />`;
    case 'command':
      return html`<${Command} row=${row} />`;
    case 'reasoning':
      return html`<details class="muted small">
        <summary>Reasoning</summary>
        <div class="prose">${row.text}</div>
      </details>`;
    default:
      return html`<div class="prose small">${row.text}</div>`;
  }
};

/**
 * @param {{rows:Entry[],header?:Markup,boxRef?:Ref<HTMLElement>}} props - Ordered agent activity
 * @returns {Markup} Scrollable transcript
 */
export const Transcript = ({ rows, header, boxRef }) =>
  html`<div
    ref=${boxRef}
    class="transcript"
    tabindex="0"
    role="region"
    aria-label="Agent output"
  >
    ${header} ${rows.map(row => html`<${Row} key=${row.key} row=${row} />`)}
  </div>`;
