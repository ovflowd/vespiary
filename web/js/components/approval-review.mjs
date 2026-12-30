import { useState } from 'preact/hooks';

import { isGateEdit, shownLineEndings } from '../lib/file-edits.mjs';
import { DASH, plural, reviewVerdictLabel } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import { isAdmin } from '../lib/rights.mjs';
import { href, jobPath } from '../lib/router.mjs';
import { visibleText } from '../lib/visible-text.mjs';
import { CopyButton } from './buttons/copy-button.mjs';
import { Modal } from './dialog.mjs';
import { LogBox } from './log-box.mjs';
import { Markdown } from './markdown.mjs';
import { Badge } from './ui/badge.mjs';
import { DataTable } from './ui/data-table.mjs';

/** @import { Markup } from '../types.d.ts' */
/** Keep the complete revision available without putting it in the layout.
 * @param {{head:string}} props - Commit hash
 * @returns {Markup} Markup for the copy button.
 */
export const CommitChip = ({ head }) =>
  html`<span class="approval-commit"
    ><code>${head.slice(0, 7)}</code
    ><${CopyButton}
      compact
      label=${`Copy ${head}`}
      text=${head}
      name="Copy full commit"
  /></span>`;

/** Older approvals stored only the review prompt's history lines.
 * @param {any} detail - Review evidence
 * @returns {{jobId:string,head:string,result:string,blockers:number,minors:number}[]} Rounds */
export function reviewRounds(detail) {
  if (Array.isArray(detail.rounds)) {
    return detail.rounds;
  }
  return String(detail.history ?? '')
    .split('\n')
    .flatMap(line => {
      const match =
        /^#\d+ (\S+) (\S+) (.+) \((\d+) blockers, (\d+) MINOR\)$/.exec(line);
      return match
        ? [
            {
              jobId: match[1],
              head: match[2],
              result: match[3],
              blockers: Number(match[4]),
              minors: Number(match[5]),
            },
          ]
        : [];
    });
}

/** @param {{result:string,blockers:number,minors:number}} round - Review attempt
 * @returns {string} e.g. `2 blockers, 3 minor`, or a dash without a verdict */
const findings = ({ result, blockers, minors }) =>
  [blockers && plural(blockers, 'blocker'), minors && `${minors} minor`]
    .filter(Boolean)
    .join(', ') || (/failed/i.test(result) ? DASH : 'None');

/**
 * @param {{detail:any}} props - Review evidence
 * @returns {Markup} Markup for the commit chip.
 */
function RoundTable({ detail }) {
  const rounds = reviewRounds(detail);
  const complete =
    Array.isArray(detail.rounds) ||
    rounds.length === String(detail.history ?? '').split('\n').length;
  return html`${
      detail.head &&
      html`<div class="approval-line">
        Commit <${CommitChip} head=${detail.head} />
      </div>`
    }<strong>Review rounds</strong> ${
      rounds.length > 0 && complete
        ? html`<${DataTable}
            class="table-wrap small"
            caption="Review rounds"
            columns=${['Round', 'Result', 'Findings']}
          >
            ${rounds.map(
              (r, i) =>
                html`<tr>
                  <th scope="row">
                    <a href=${href(jobPath(r.jobId))}>Round ${i + 1}</a>
                  </th>
                  <td><${Badge}>${reviewVerdictLabel(r.result)}<//></td>
                  <td>${findings(r)}</td>
                </tr>`
            )}
          <//>`
        : html`<pre>${detail.history}</pre>`
    }`;
}

/**
 * @param {{detail:any}} props - Review evidence
 * @returns {Markup} Markup for “Latest report”.
 */
export function ReviewDetails({ detail }) {
  return html`<${RoundTable} detail=${detail} /> ${
      detail.rootCauses?.length > 0 &&
      html`<strong>Consolidated root causes</strong>
        <pre>${detail.rootCauses.join('\n')}</pre>`
    }
    ${
      detail.report &&
      html`<strong>Latest report</strong>
        <div
          class="approval-scroll"
          role="region"
          tabindex="0"
          aria-label="Latest report"
        >
          <${Markdown} lazy openRouteLinksInNewTab source=${detail.report} />
        </div>`
    }
    ${
      detail.minors?.length > 0 &&
      html`<strong>Minor findings</strong>
        <pre>${detail.minors.join('\n\n')}</pre>`
    }`;
}

/**
 * @param {{approval:any}} props - Raw evidence
 * @returns {Markup} Markup for “Copy JSON”.
 */
const RawDetail = ({ approval }) => {
  const [open, setOpen] = useState(false);
  const text = open ? JSON.stringify(approval.detail, null, 2) : '';
  return html`<button
      type="button"
      class="small ghost"
      onClick=${() => setOpen(true)}
    >
      Raw details
    </button>
    ${open && html`<${Modal} open title=${`Raw details · ${approval.ref}`} onClose=${() => setOpen(false)} actions=${html`<${CopyButton} text=${text} label="Copy JSON" />`}><${LogBox} label="Approval JSON" text=${visibleText(text)} /><//>`}`;
};

/** The rows a box surely shows, and the characters a phone fits in a row. */
const BOX_ROWS = 25;
const ROW_CHARS = 30;

/** Characters twice as wide as others, such as Chinese or Korean ones. */
const WIDE =
  /[\u1100-\u115f\u2e80-\ud7ff\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60]/g;

/** Says how long a text is that may be longer than its box, which otherwise
 * looks complete at its edge. It counts for the narrowest screen, so that
 * nothing has to be measured.
 * @param {{text:string}} props - What the box holds
 * @returns {Markup|false} Markup for the length, if the text may not fit.
 */
const BoxLength = ({ text }) => {
  const lines = text.replace(/\n$/, '').split('\n');
  const rows = lines.reduce(
    (count, line) =>
      count +
      1 +
      Math.floor(
        line.replaceAll('\t', ' '.repeat(8)).replaceAll(WIDE, '  ').length /
          ROW_CHARS
      ),
    0
  );
  return (
    rows > BOX_ROWS &&
    html`<p class="muted small">
      ${plural(lines.length, 'line')}, ${plural(text.length, 'character')}. The
      box scrolls if not all of it fits.
    </p>`
  );
};

/** One text of a file edit, as plain text in a box of its own. An empty one is
 * said in words outside it, which no text of an agent can imitate.
 * @param {{label:string,text:string,empty:string}} props - Name, text and what to say without one
 * @returns {Markup} Markup for the text.
 */
const ChangedText = ({ label, text, empty }) =>
  text
    ? html`<strong>${label}</strong>
        <${BoxLength} text=${text} />
        <${LogBox} literal label=${label} text=${text} />`
    : html`<p><strong>${label}:</strong> ${empty}</p>`;

/** What an edit of one notebook cell does, by its mode. */
const CELL_EDITS = /** @type {Record<string, string>} */ ({
  replace: 'Replaces the source of the cell',
  insert: 'Adds a new cell after the cell',
  delete: 'Deletes the cell',
});

/** @param {{piece:{mode:string,cell?:string,type?:string,source?:string},number:string}} props - Edit of a notebook cell and its number
 * @returns {Markup} Markup for the cell.
 */
const CellChange = ({ piece, number }) => html`
  <p>
    ${
      piece.cell === undefined
        ? 'Adds a new cell at the start of the notebook'
        : html`${CELL_EDITS[piece.mode]} <code>${piece.cell}</code>`
    }${piece.type && `, as ${piece.type}`}.
  </p>
  ${
    piece.mode !== 'delete' &&
    html`<${ChangedText}
      label=${`New source${number}`}
      text=${piece.source}
      empty="none, the cell is empty."
    />`
  }
`;

/** One part of what a file edit changes.
 * @param {{piece:any,number:string}} props - The part, and which one it is when there are several
 * @returns {Markup} Markup for the part.
 */
const ChangePart = ({ piece, number }) => {
  if (piece.mode) {
    return html`<${CellChange} piece=${piece} number=${number} />`;
  }
  if (piece.content !== undefined) {
    return html`<${ChangedText}
      label="New content of the whole file"
      text=${piece.content}
      empty="none, the file is empty afterwards."
    />`;
  }
  return html`<${ChangedText}
      label=${`Old text${number}`}
      text=${piece.before}
      empty="none, the new text goes into a new or empty file."
    />
    <${ChangedText}
      label=${`New text${number}`}
      text=${piece.after}
      empty="none, the old text is removed."
    />
    ${piece.everywhere && html`<p>Changed everywhere the old text is in the file.</p>`}`;
};

/** The file an edit changes and what it changes there.
 * @param {{detail:any}} props - Request data
 * @returns {Markup} Markup for the edit.
 */
const FileEdit = ({ detail }) => {
  const { change, note } = shownLineEndings(detail.change);
  return html`
    <strong>File edit</strong>
    <${LogBox} literal label="File edit" text=${String(detail.command)} />
    ${note && html`<p>${note}</p>`}
    ${change.map(
      (piece, index) =>
        html`<${ChangePart}
          piece=${piece}
          number=${change.length > 1 ? ` ${index + 1} of ${change.length}` : ''}
        />`
    )}
  `;
};

/** One call of an MCP server's tool.
 * @param {{approval:any}} props - Request
 * @returns {Markup} Markup for the call.
 */
const ToolCall = ({ approval: a }) => html`
  ${
    a.detail.description !== a.summary &&
    html`<strong>Untrusted tool description</strong>
      <p>${visibleText(a.detail.description ?? '')}</p>`
  }
  <strong>Arguments</strong>
  <pre>${visibleText(JSON.stringify(a.detail.arguments, null, 2) ?? '')}</pre>
`;

/** What a yes allows, as far as the request carries it.
 * @param {{approval:any}} props - Request
 * @returns {Markup} Markup for the edit, call or command, or nothing.
 */
const Allowed = ({ approval: a }) => {
  // The server says so of an edit whose change it could not check.
  if (isGateEdit(a) && Array.isArray(a.detail.change) && !a.approveDenied) {
    return html`<${FileEdit} detail=${a.detail} />`;
  }
  if (a.kind === 'mcp-server' && a.detail?.tool) {
    return html`<${ToolCall} approval=${a} />`;
  }
  return (
    typeof a.detail?.command === 'string' &&
    html`<strong>Command</strong>
      <${LogBox} label="Command" text=${a.detail.command} />`
  );
};

/**
 * @param {{approval:any}} props - Command, file edit or tool inputs, and underlying request data
 * @returns {Markup} Markup for what a yes allows, or no content when hidden.
 */
export const Evidence = ({ approval: a }) => html`
  <${Allowed} approval=${a} />
  ${isAdmin() && a.detail && Object.keys(a.detail).length > 0 && html`<${RawDetail} approval=${a} />`}
`;
