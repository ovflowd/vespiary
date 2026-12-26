import { useId, useLayoutEffect, useRef, useState } from 'preact/hooks';

import { Icon } from '../../components/icons.mjs';
import { actorById } from '../../lib/actors.mjs';
import { headline, REVIEW_CHOICES } from '../../lib/approvals.mjs';
import { collectRows } from '../../lib/bulk.mjs';
import { DECISION_KIND } from '../../lib/constants.mjs';
import { downloadBlob } from '../../lib/download.mjs';
import { html } from '../../lib/html.mjs';
import { redactText } from '../../lib/redact.mjs';
import { toastError } from '../../lib/toast.mjs';

/** @import { Markup } from '../../types.d.ts' */

/** @param {any} approval - Decided approval
 * @returns {string|null} The recorded choice */
function choiceOf(approval) {
  const choice = approval.detail?.choice;
  if (typeof choice !== 'string') {
    return null;
  }
  if (approval.kind === 'approval') {
    return REVIEW_CHOICES.get(choice) ?? redactText(choice);
  }
  return approval.kind === DECISION_KIND ? redactText(choice) : null;
}

/** @param {any} approval - Decided approval
 * @returns {string} A short description of the outcome */
export function historySummary(approval) {
  return (
    choiceOf(approval) ??
    (approval.kind === 'approval'
      ? 'Review loop decision'
      : headline(approval.summary))
  );
}

/** @param {any} approval - Decided approval
 * @returns {string|null} The commit bound to its request */
function boundSha(approval) {
  const detail = approval.detail ?? {};
  const land =
    approval.kind === DECISION_KIND && Array.isArray(detail.options)
      ? detail.options.find(
          /**
           * @param {any} option - Decision option
           * @returns {boolean} Whether this option lands a change
           */
          option => option?.action?.type === 'land'
        )
      : null;
  const candidate = approval.kind === 'land' ? detail.candidate : null;
  const sha =
    land?.action.sha ?? candidate ?? detail.head ?? detail.sha ?? detail.commit;
  return typeof sha === 'string' &&
    /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/iu.test(sha)
    ? sha
    : null;
}

const FIELDS = [
  'decision',
  'approvalId',
  'ref',
  'kind',
  'request',
  'choice',
  'requester',
  'decider',
  'decidedAt',
  'sha',
];

/** An export has no lookup beside it, so a person or a job keeps its id.
 * @param {string} actor - Recorded actor
 * @returns {string} The recorded actor name, resolved when possible
 */
const recordedName = actor =>
  actor.startsWith('person:') ? actor : actorById(actor, id => id);

/** @param {any} approval - Decided approval
 * @returns {Record<string, string|null>} Allowlisted audit fields */
function auditRow(approval) {
  return {
    decision: approval.state,
    approvalId: approval.id,
    ref: approval.ref,
    kind: redactText(approval.kind),
    request: redactText(approval.summary),
    choice: choiceOf(approval),
    requester: redactText(recordedName(approval.requestedBy)),
    decider: approval.decidedBy
      ? redactText(recordedName(approval.decidedBy))
      : null,
    decidedAt:
      typeof approval.decidedAt === 'number'
        ? new Date(approval.decidedAt).toISOString()
        : null,
    sha: boundSha(approval),
  };
}

/** @param {string|null} value - Cell value
 * @returns {string} Quoted CSV cell with spreadsheet formulas neutralized */
function csvCell(value) {
  const text = value ?? '';
  const safe = /^(?:\s*[=+@-]|[\t\r\n])/u.test(text) ? `'${text}` : text;
  return `"${safe.replaceAll('"', '""')}"`;
}

/** @param {any[]} approvals - All matching decisions
 * @param {'csv'|'json'} format - Download format */
function download(approvals, format) {
  const rows = approvals.map(auditRow);
  const text =
    format === 'csv'
      ? [
          FIELDS.map(csvCell).join(','),
          ...rows.map(row =>
            FIELDS.map(field => csvCell(row[field] ?? null)).join(',')
          ),
        ].join('\r\n')
      : JSON.stringify(rows, null, 2);
  const type = format === 'csv' ? 'text/csv;charset=utf-8' : 'application/json';
  downloadBlob(new Blob([text], { type }), `approvals.${format}`);
}

/** @typedef {(before:string|null, signal:AbortSignal)=>Promise<{items:any[],next:string|null}>} ReadPage */

/** @param {{disabled:boolean, read:ReadPage}} props - Availability and filtered page reader
 * @returns {Markup} Export control for the current filters */
export function HistoryExport({ disabled, read }) {
  const id = useId();
  const panel = useRef(/** @type {HTMLDivElement|null} */ (null));
  const pending = useRef(/** @type {AbortController|null} */ (null));
  const [busy, setBusy] = useState(false);
  useLayoutEffect(() => () => pending.current?.abort(), []);

  /** @param {'csv'|'json'} format - Chosen download format */
  async function run(format) {
    panel.current?.hidePopover();
    if (pending.current) {
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    pending.current = controller;
    setBusy(true);
    try {
      const first = await read(null, signal);
      const rows = await collectRows(
        { ...first, key: id, read },
        row => row.id,
        signal
      );
      download(rows, format);
    } catch (error) {
      if (!signal.aborted) {
        toastError(error);
      }
    } finally {
      pending.current = null;
      if (!signal.aborted) {
        setBusy(false);
      }
    }
  }

  return html`<button
      type="button"
      disabled=${disabled}
      aria-disabled=${busy || undefined}
      popovertarget=${busy ? undefined : id}
    >
      <${Icon} name="download" />${busy ? 'Exporting…' : 'Export'}<${Icon}
        name="down"
      />
    </button>
    <div
      id=${id}
      ref=${panel}
      popover="auto"
      class="history-export"
      role="group"
      aria-label="Export format"
    >
      <button type="button" class="ghost" onClick=${() => run('csv')}>
        Export CSV
      </button>
      <button type="button" class="ghost" onClick=${() => run('json')}>
        Export JSON
      </button>
    </div>`;
}
