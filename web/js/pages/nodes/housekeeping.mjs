import { useState } from 'preact/hooks';

import { ActionButton } from '../../components/buttons/action-button.mjs';
import { confirmAction } from '../../components/dialog.mjs';
import { CheckField } from '../../components/fields/check-field.mjs';
import { Icon } from '../../components/icons.mjs';
import { Entry, KeyValues } from '../../components/key-values.mjs';
import { Notice } from '../../components/notice.mjs';
import { RowCards } from '../../components/row-cards.mjs';
import { SkeletonRow } from '../../components/skeleton.mjs';
import { Badge } from '../../components/ui/badge.mjs';
import { ErrorNotice } from '../../components/ui/error-notice.mjs';
import { Time } from '../../components/ui/time.mjs';
import { api } from '../../lib/api.mjs';
import { bytes, pct } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { href } from '../../lib/router.mjs';
import { toast } from '../../lib/toast.mjs';
import { useResource } from '../../lib/use-resource.mjs';
import { unreachable } from './reach.mjs';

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
export const CleanupActions = ({ actions }) => {
  if (actions.length === 0) {
    return html`<p class="muted small">Nothing to clean.</p>`;
  }

  return html`<${RowCards}
    caption="Cleanup actions"
    columns=${['What', 'Path', 'Size', 'Note']}
  >
    ${actions.map(
      action =>
        html`<tr>
          <th scope="row">
            ${action.what}${action.done ? html` <${Badge} tone="ok">Done<//>` : null}
          </th>
          <td>
            ${
              action.what === 'memory'
                ? html`<a
                    href=${href(`/memory?${new URLSearchParams({ status: action.done ? 'archived' : 'active', id: action.path })}`)}
                    >${action.path}</a
                  >`
                : html`<code class="small">${action.path}</code>`
            }
          </td>
          <td class="nowrap" data-label="Size">${bytes(action.bytes)}</td>
          <td class="small" data-label="Note">${action.note}</td>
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
 * What a real run does, for the question before it.
 *
 * @param {boolean} waits - Whether the node's files wait for an answer about
 * its database
 * @returns {string} The text
 */
export const cleanUpText = waits =>
  `${waits ? 'This also keeps the current database, which does not know the old files on this node. Files from the dashboard chat that it does not know go after the chat’s retention time. ' : ''}Removes what a dry run lists: idle worktrees and scratch space, old logs, and events, samples and audit rows past their retention. Unused shared and project memories are archived, not deleted. Data, keys, job results and dirty worktrees are never touched.`;

/**
 * Runs the janitor on a node, asking first when it is a real run.
 *
 * @param {any} node - The node
 * @param {{ apply: boolean, full: boolean, waits: boolean }} options - Whether
 * to delete anything, whether to clean everything past its retention, and
 * whether the node's files wait for an answer
 * @returns {Promise<any>} The new report, or null when the user backed out
 */
const runJanitor = async (node, { apply, full, waits }) => {
  if (apply) {
    const ok = await confirmAction({
      title: `Clean up ${node.name} now?`,
      body: cleanUpText(waits),
      confirmLabel: 'Clean up',
      danger: true,
    });
    if (!ok) {
      return null;
    }
  }

  const result = await api.post('/janitor/run', { node: node.id, apply, full });
  toast(
    apply
      ? `Freed about ${bytes(result.report.reclaimableBytes)} on ${node.name}.`
      : `Dry run on ${node.name} finished.`,
    'ok'
  );

  return result.report;
};

/**
 * The Full pass option and the two runs, or why they cannot run from here.
 *
 * @param {{ node: any, blocked: string | null, waits: boolean, onReport: (report: any) => void }}
 * props - The node, why it cannot run from here, whether its files wait for an
 * answer, and what to do with a new report
 * @returns {Markup} The controls, or the reason
 */
const JanitorControls = ({ node, blocked, waits, onReport }) => {
  const [full, setFull] = useState(false);

  if (blocked) {
    return html`<${Notice} tone="info">${blocked}<//>`;
  }

  /** @param {boolean} apply - Whether to delete anything */
  const run = async apply => {
    const next = await runJanitor(node, { apply, full, waits });
    if (next) {
      onReport(next);
    }
  };

  return html`<div class="janitor-controls">
    <${CheckField}
      label="Full pass"
      checked=${full}
      onChange=${setFull}
      hint="Clean everything past its retention, even when the disk is not under pressure."
    />
    <div class="row control-row">
      <${ActionButton} class="small" onClick=${() => run(false)}>Dry run<//>
      <${ActionButton} class="small danger" onClick=${() => run(true)}
        ><${Icon} name="trash" />Clean up now<//
      >
    </div>
  </div>`;
};

/**
 * The last janitor pass on a node, read where the node keeps it (GET
 * /janitor/report), and the runs.
 *
 * @param {{ node: any, blocked: string | null }} props - The node, and why
 * a pass cannot run from here
 * @returns {Markup} The report and controls
 */
const ReportAndRuns = ({ node, blocked }) => {
  const stored = useResource(
    signal =>
      api.get(`/janitor/report?node=${encodeURIComponent(node.id)}`, {
        signal,
      }),
    [node.id]
  );
  const [fresh, setFresh] = useState(/** @type {any} */ (null));
  const report = fresh ?? stored.data?.report ?? null;
  /** @param {any} next - The report of a pass that just ran */
  const onReport = next => {
    setFresh(next);
    // A real pass may have answered what the files waited for.
    void stored.reload();
  };

  /** @type {Markup} */
  let body = html`<p class="muted small">
    No janitor pass has run on ${node.name} yet.
  </p>`;
  if (stored.loading) {
    body = html`<${SkeletonRow} />`;
  } else if (report) {
    body = html`<${JanitorReport} report=${report} />`;
  }

  return html`<div class="card-flow">
    <${ErrorNotice} error=${stored.error} retry=${stored.reload} />
    ${stored.error ? null : body}
    <${JanitorControls}
      node=${node}
      blocked=${blocked}
      waits=${Boolean(stored.data?.waits)}
      onReport=${onReport}
    />
  </div>`;
};

/**
 * Housekeeping on one node: its disk, its last janitor pass and what that
 * pass freed or could free, with a dry run and a real one. A satellite is
 * reached over its tunnel; a member's report is in the store they share, but
 * its passes run on it.
 *
 * @param {{ node: any, selfId: string | undefined }} props - The node, and
 * the node serving the dashboard
 * @returns {Markup} The dialog's content
 */
export const Housekeeping = ({ node, selfId }) => {
  const unread =
    node.role === 'satellite'
      ? unreachable(node, selfId, 'janitor.report', 'Housekeeping')
      : null;

  return html`<div class="card-flow">
    ${
      unread
        ? html`<${Notice} tone="info">${unread}<//>`
        : html`<${ReportAndRuns}
            node=${node}
            blocked=${unreachable(node, selfId, 'janitor.run', 'a pass')}
          />`
    }
  </div>`;
};
