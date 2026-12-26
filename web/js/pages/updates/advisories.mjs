import { AdvisoryCheckFailed } from '../../components/advisories.mjs';
import { FilterChips } from '../../components/filter-chips.mjs';
import { Card } from '../../components/ui/card.mjs';
import { Empty } from '../../components/ui/empty.mjs';
import {
  advisoriesChecked,
  advisoriesOf,
  advisoryError,
  securityItems,
} from '../../lib/advisories.mjs';
import { DOCS_URL } from '../../lib/constants.mjs';
import { html } from '../../lib/html.mjs';
import { NodeUpdatesCard } from './node-updates.mjs';

/** @import { Markup } from '../../types.d.ts' */

/** Where the lookups, and the setting that turns them off, are explained. */
const ADVISORIES_DOCS = `${DOCS_URL}/updates.md#security-advisories`;

/**
 * The Updates page's filter: every update, or security advisories only.
 *
 * @param {{ nodes: any[], value: string, onChange: (value: string) => void }}
 * props - The rows of GET /updates, the filter applied and its handler
 * @returns {Markup} The chips
 */
export const SecurityFilter = ({ nodes, value, onChange }) => {
  const count = nodes
    .flatMap(securityItems)
    .reduce((sum, item) => sum + advisoriesOf(item).length, 0);

  return html`<${FilterChips}
    label="Show"
    value=${value}
    onChange=${onChange}
    chips=${[
      { value: 'all', label: 'All updates' },
      {
        value: 'security',
        label: 'Security only',
        detail: html`<span class="muted small">
          ${count} ${count === 1 ? 'advisory' : 'advisories'}</span
        >`,
      },
    ]}
  />`;
};

/**
 * The nodes that did not look their advisories up, named in one line.
 *
 * @param {{ nodes: any[] }} props - Those nodes
 * @returns {Markup} The line, or nothing
 */
const NotCheckedLine = ({ nodes }) =>
  nodes.length > 0
    ? html`<p class="muted small">
        Not checked on ${nodes.map(node => node.name).join(', ')}: the lookups
        are off there, the node runs an older Vespiary, or it has not reported
        yet (<a
          href=${ADVISORIES_DOCS}
          target="_blank"
          rel="noopener noreferrer"
          >security advisories</a
        >).
      </p>`
    : null;

/**
 * The nodes whose lookup failed, one line each.
 *
 * @param {{ nodes: any[] }} props - Those nodes
 * @returns {Markup} The lines
 */
const FailedLines = ({ nodes }) =>
  html`${nodes.map(
    node =>
      html`<${AdvisoryCheckFailed}
        key=${node.id}
        name=${node.name}
        error=${advisoryError(node)}
      />`
  )}`;

/**
 * The nodes with security advisories, each with only those components,
 * then the nodes whose lookup failed and those that did not look up. With
 * no advisory known, says whether that means none affects them or nothing
 * was checked.
 *
 * @param {{ nodes: any[], reload: () => Promise<void> }} props - The rows of
 * GET /updates, and a reload
 * @returns {Markup} The cards
 */
export const SecurityView = ({ nodes, reload }) => {
  const affected = nodes.filter(node => securityItems(node).length > 0);
  const checked = nodes.filter(advisoriesChecked);
  const unchecked = nodes.filter(node => !advisoriesChecked(node));
  const failed = checked.filter(
    node => advisoryError(node) && !affected.includes(node)
  );

  if (affected.length > 0) {
    return html`${affected.map(
        node =>
          html`<${NodeUpdatesCard}
            key=${node.id}
            node=${node}
            reload=${reload}
            security
          />`
      )}
      <${FailedLines} nodes=${failed} />
      <${NotCheckedLine} nodes=${unchecked} />`;
  }

  if (checked.length === 0) {
    return html`<${Card}>
      <${Empty} title="Security advisories not checked">
        <p class="muted small">
          No node looks its advisories up: <code>updates.advisories</code> is
          off, or the nodes run an older Vespiary (<a
            href=${ADVISORIES_DOCS}
            target="_blank"
            rel="noopener noreferrer"
            >security advisories</a
          >).
        </p>
      <//>
    <//>`;
  }

  const clean = checked.filter(node => !advisoryError(node));

  return html`<${Card}>
    <${Empty} title="No known security advisories">
      ${
        clean.length > 0
          ? html`<p class="muted small">
              None affects the installed versions
              ${clean.length === 1 ? `${clean[0].name}` : `${clean.length} nodes`}
              last reported.
            </p>`
          : null
      }
      <${FailedLines} nodes=${failed} />
      <${NotCheckedLine} nodes=${unchecked} />
    <//>
  <//>`;
};
