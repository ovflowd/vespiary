import { useState } from 'preact/hooks';

import { ActionButton } from '../../components/buttons.mjs';
import { confirmAction } from '../../components/dialog.mjs';
import { CheckField } from '../../components/fields.mjs';
import { Entry, KeyValues } from '../../components/key-values.mjs';
import {
  Badge,
  Card,
  DataTable,
  ErrorNotice,
  Loading,
  Time,
} from '../../components/ui.mjs';
import { api } from '../../lib/api.mjs';
import { bytes, pct } from '../../lib/format.mjs';
import { useResource } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { toast } from '../../lib/toast.mjs';

/** @import { Markup, Tone } from '../../types.d.ts' */

/** @type {Record<string, Tone>} */
const LEVEL_TONES = {
  normal: 'ok',
  pressure: 'warn',
  critical: 'danger',
};

/**
 * The cleanup actions of a janitor pass.
 *
 * @param {{ actions: any[] }} props - The actions of the report
 * @returns {Markup} The table, or a note when there is nothing to clean
 */
const CleanupActions = ({ actions }) => {
  if (actions.length === 0) {
    return html`<p class="muted small">Nothing to clean.</p>`;
  }

  return html`<${DataTable}
    caption="Cleanup actions"
    columns=${['What', 'Path', 'Size', 'Note']}
  >
    ${actions.map(
      action =>
        html`<tr>
          <td>
            ${action.what}${action.done ? html` <${Badge} tone="ok">done<//>` : null}
          </td>
          <td>
            <code class="small">${action.path}</code>
          </td>
          <td class="nowrap">${bytes(action.bytes)}</td>
          <td class="small">${action.note}</td>
        </tr>`
    )}
  <//>`;
};

/**
 * The last janitor pass: when, disk level, what it freed or could free, and its
 * actions.
 *
 * @param {{ report: any }} props - The report
 * @returns {Markup} The summary and actions
 */
const JanitorReport = ({ report }) =>
  html`<div class="card-flow">
    <${KeyValues} small=${true}>
      <${Entry} term="Last pass">
        <${Time} at=${report.at} /> · ${report.apply ? 'applied' : 'dry run'}
      <//>
      <${Entry} term="Disk">
        <${Badge} tone=${LEVEL_TONES[report.level] ?? 'neutral'}
          >${report.level}<//
        >
        ${pct(report.disk.usedPct)} used, ${bytes(report.disk.freeBytes)} free
      <//>
      <${Entry} term=${report.apply ? 'Freed' : 'Reclaimable'}
        >${bytes(report.reclaimableBytes)}<//
      >
    <//>
    <${CleanupActions} actions=${report.actions} />
  </div>`;

/**
 * Runs the janitor, asking first when it is a real run.
 *
 * @param {{ apply: boolean, full: boolean }} options - Whether to delete
 * anything, and whether to clean everything past its retention
 * @returns {Promise<any>} The new report, or null when the user backed out
 */
const runJanitor = async ({ apply, full }) => {
  if (apply) {
    const ok = await confirmAction({
      title: 'Clean up now?',
      body: 'Runs what a dry run lists: idle worktrees and scratch space, old logs, and events, samples and audit rows past their retention. Data, keys, job results and dirty worktrees are never touched.',
      confirmLabel: 'Clean up',
      danger: true,
    });
    if (!ok) {
      return null;
    }
  }

  const result = await api.post('/janitor/run', { apply, full });
  toast(
    apply
      ? `Freed about ${bytes(result.report.reclaimableBytes)}.`
      : 'Dry run finished.',
    'ok'
  );

  return result.report;
};

/**
 * The janitor's last pass on the node serving the dashboard (GET
 * /janitor/report), with a dry run and a real run.
 *
 * @param {{ nodeName: string | undefined }} props - Name of the node serving
 * the dashboard
 * @returns {Markup} The card
 */
export const JanitorCard = ({ nodeName }) => {
  const stored = useResource(
    signal => api.get('/janitor/report', { signal }),
    []
  );
  const [fresh, setFresh] = useState(/** @type {any} */ (null));
  const [full, setFull] = useState(false);
  const report = fresh ?? stored.data?.report ?? null;

  /** @param {boolean} apply - Whether to delete anything */
  const run = async apply => {
    const next = await runJanitor({ apply, full });
    if (next) {
      setFresh(next);
    }
  };

  /** @type {Markup} */
  let body = html`<p class="muted small">
    No janitor pass has run on this node yet.
  </p>`;
  if (stored.loading) {
    body = html`<${Loading} />`;
  } else if (report) {
    body = html`<${JanitorReport} report=${report} />`;
  }

  return html`<${Card}
    title=${`Disk cleanup${nodeName ? ` on ${nodeName}` : ''}`}
  >
    <div class="card-flow">
      <${ErrorNotice} error=${stored.error} retry=${stored.reload} />
      ${body}
      <div class="janitor-controls">
        <${CheckField}
          label="Full pass"
          checked=${full}
          onChange=${setFull}
          hint="Clean everything past its retention, even when the disk is not under pressure."
        />
        <div class="row">
          <${ActionButton} class="small" onClick=${() => run(false)}>Dry run<//>
          <${ActionButton} class="small danger" onClick=${() => run(true)}
            >Clean up now<//
          >
        </div>
      </div>
      <p class="muted small">
        From the CLI: <code>vespiary janitor report</code> for the last pass,
        <code>vespiary janitor run --apply</code> to clean up.
      </p>
    </div>
  <//>`;
};
