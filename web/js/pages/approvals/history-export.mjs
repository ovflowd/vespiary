import { useId, useLayoutEffect, useRef, useState } from 'preact/hooks';

import { Icon } from '../../components/icons.mjs';
import { actorOf, headline } from '../../lib/approvals.mjs';
import { collectRows } from '../../lib/bulk.mjs';
import { DECISION_KIND } from '../../lib/constants.mjs';
import { html } from '../../lib/html.mjs';
import { redactText } from '../../lib/redact.mjs';
import { toastError } from '../../lib/toast.mjs';

/** @import { Markup } from '../../types.d.ts' */

/** @type {ReadonlyMap<string, string>} */
const REVIEW_CHOICES = new Map([
  ['another', 'One more round'],
  ['three', 'Three more rounds'],
  ['sweep', 'Class sweep'],
  ['land', 'Accept findings and file follow-ups'],
  ['cancel', 'Cancel loop'],
]);

/** @param {any} approval - Decided approval
 * @returns {string|null} The recorded choice */
function choiceOf(approval) {
  const choice = approval.detail?.choice;
  if (typeof choice !== 'string') {
    return null;
  }
  if (approval.kind === 'approval') {
    return REVIEW_CHOICES.get(choice) ?? null;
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
          /** @param {any} option - Decision option */ option =>
            option?.action?.type === 'land'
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
    requester: redactText(actorOf(approval.requestedBy).name),
    decider: approval.decidedBy
      ? redactText(actorOf(approval.decidedBy).name)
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
  const url = URL.createObjectURL(
    new Blob([text], {
      type: format === 'csv' ? 'text/csv;charset=utf-8' : 'application/json',
    })
  );
  const link = document.createElement('a');
  link.href = url;
  link.download = `approvals.${format}`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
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
