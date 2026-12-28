import { useEffect, useRef, useState } from 'preact/hooks';

import { classes, html } from '../lib/html.mjs';
import { redactText } from '../lib/redact.mjs';
import { countWords } from './count-label.mjs';
import { Disclosure } from './disclosure.mjs';
import { Markdown } from './markdown.mjs';
import { diffStart, useHighlightedCode } from './markdown/code.mjs';
import { inlineReferences } from './reference-inline.mjs';
import { Snippet } from './snippet.mjs';
import { Badge } from './ui/badge.mjs';

/** @import { Ref } from 'preact' */
/** @import { Entry } from '../lib/transcript.mjs' */
/** @import { Markup } from '../types.d.ts' */

const PREVIEW = 4000;

const SETUP =
  /^(?:(?:export|cd)\s+[^;\n&|]+(?:;|&&|\n)|(?:env[ \t]+)?[A-Za-z_]\w*=(?:'[^']*'|"[^"]*"|[^\s'";&|]*)[ \t]+)/u;

/**
 * Skip simple shell setup only when a command follows it.
 * @param {string} text - Redacted script
 * @returns {string} Command after setup
 */
const withoutSetup = text => {
  let rest = text.trimStart();
  for (;;) {
    const match = SETUP.exec(rest);
    if (!match) {
      return rest || text.trimStart();
    }
    rest = rest.slice(match[0].length).trimStart();
  }
};

/**
 * Highlights a unified diff, also one that a warning comes before.
 * @param {{text:string,highlight:boolean}} props - Redacted terminal text
 * @returns {Markup} The same text
 */
const DiffText = ({ text, highlight }) => {
  const start = highlight ? diffStart(text) : -1;
  const diff = start < 0 ? '' : text.slice(start);
  const colored = useHighlightedCode(diff, diff && 'diff');
  return html`${diff ? text.slice(0, start) : text}${colored ?? diff}`;
};

/**
 * Measure wrapping too, since even a single path can fill the preview.
 * @param {{output:string,stderr?:string,highlight:boolean}} props - Redacted terminal text
 * @returns {Markup} Output with an optional expansion control
 */
const Output = ({ output, stderr = '', highlight }) => {
  const [all, setAll] = useState(false);
  const [clipped, setClipped] = useState(false);
  const ref = useRef(/** @type {HTMLPreElement|null} */ (null));
  useEffect(() => {
    const box = ref.current;
    if (!box || all) {
      return;
    }
    /**
     * Check whether the preview hides any wrapped lines.
     * @returns {void} No return value.
     */
    const measure = () => setClipped(box.scrollHeight > box.clientHeight);
    const observer = new ResizeObserver(measure);
    observer.observe(box);
    measure();
    return () => observer.disconnect();
  }, [all, output]);
  const more = clipped || output.length > PREVIEW;
  const text = all ? output : output.slice(0, PREVIEW);
  const error = stderr ? output.lastIndexOf(stderr) : -1;
  const stdout = error < 0 ? text : text.slice(0, error);
  const lines = more ? output.replace(/\n$/u, '').split('\n').length : 0;
  const errorContent =
    error >= 0 &&
    html`<span class="command-error"
        >${text.slice(error, error + stderr.length)}</span
      ><${DiffText}
        text=${text.slice(error + stderr.length)}
        highlight=${highlight}
      />`;
  return html`<div class="command-output">
    <pre ref=${ref} class=${classes(all && 'full', more && !all && 'faded')}>
<${DiffText} text=${stdout} highlight=${highlight} />${errorContent}</pre>
    ${
      more &&
      html`<button
        type="button"
        class="small ghost"
        aria-expanded=${all}
        onClick=${() => setAll(!all)}
      >
        ${all ? 'Show less' : `Show all (${lines} ${countWords(lines, 'line')})`}
      </button>`
    }
  </div>`;
};

/**
 * @param {{row:Entry}} props - Shell invocation and latest result
 * @returns {Markup} Expandable command
 */
const Command = ({ row }) => {
  const [expanded, setExpanded] = useState(false);
  const text = redactText(row.text);
  const command = withoutSetup(text);
  const success = row.status === 'exit 0' ? 'ok' : 'neutral';
  const tone = row.failed ? 'danger' : success;
  const label = html`<code>${command.split('\n', 1)[0]}</code>
    ${command !== text.trimStart() && html`<${Badge}>Env<//>`}
    <${Badge} tone=${tone}>${row.status}<//>
    ${row.duration !== undefined && html`<span class="muted small">${row.duration} ms</span>`}`;
  return html`<${Disclosure}
    class="command"
    label=${label}
    onToggle=${
      /**
       * Highlights the command while its details are visible.
       * @param {Event & {currentTarget: HTMLDetailsElement}} event - The disclosure
       * @returns {void}
       */
      event => {
        setExpanded(event.currentTarget.open);
      }
    }
  >
    <${Snippet}
      text=${text}
      compact
      label="Copy command"
      language=${expanded ? 'bash' : undefined}
    />
    ${row.output && html`<${Output} output=${row.output} stderr=${row.stderr} highlight=${expanded} />`}
  <//>`;
};

/**
 * @param {{row:Entry}} props - One transcript entry
 * @returns {Markup} A safe message or plain provider activity
 */
const Row = ({ row }) => {
  switch (row.kind) {
    case 'message':
      return html`<${Markdown}
        variant="compact"
        softBreaks
        source=${row.text}
      />`;
    case 'command':
      return html`<${Command} row=${row} />`;
    case 'reasoning':
      return html`<details class="muted small">
        <summary>Reasoning</summary>
        <div class="prose">${inlineReferences(row.text, true)}</div>
      </details>`;
    default:
      return html`<div class="prose small">
        ${inlineReferences(row.text, true)}
      </div>`;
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
