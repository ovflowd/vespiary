import { DASH, usd } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import { Tooltip } from './tooltip.mjs';

/** @import { Markup } from '../types.d.ts' */

const INCLUDED = 'Included in subscription';
/** After a charge the same reads as an addition. */
const PLUS = 'plus subscriptions';

/**
 * Separate reported charges from subscription usage, even on mixed days.
 *
 * @param {{records?: number, reportedRecords?: number, subscriptionRecords?: number, estimatedCostUsd?: number | null, costUsd?: number}} totals - Usage totals
 * @returns {{label: string, detail?: string}} The charge and optional estimate
 */
export const usageCost = totals => {
  const {
    records,
    reportedRecords,
    subscriptionRecords,
    estimatedCostUsd,
    costUsd,
  } = totals;
  if (!records) {
    return { label: DASH };
  }
  const parts = [];
  if (reportedRecords || costUsd) {
    parts.push(usd(costUsd));
  }
  if (subscriptionRecords) {
    parts.push(parts.length ? PLUS : INCLUDED);
  }
  if (!parts.length) {
    return { label: 'Not reported' };
  }

  return {
    label: parts.join(' · '),
    ...(estimatedCostUsd && subscriptionRecords
      ? {
          detail: `Estimated API equivalent for subscription usage: ${usd(estimatedCostUsd)}`,
        }
      : {}),
  };
};

/**
 * The cost in a usage breakdown, with an estimate on focus or hover.
 *
 * @param {{totals: Parameters<typeof usageCost>[0]}} props - Usage totals
 * @returns {Markup} A cost or its explanation
 */
export const UsageCost = ({ totals }) => {
  const { label, detail } = usageCost(totals);
  const [amount, note] = label.split(` · ${PLUS}`);
  const plain =
    label === INCLUDED ? html`<span class="cost-note">${label}</span>` : label;
  const text =
    note === undefined
      ? plain
      : html`${amount}<span class="cost-dot"> · </span
          ><span class="cost-note">${PLUS}</span>`;
  return detail
    ? html`<${Tooltip} content=${detail}
        ><button class="meter-detail" type="button">${text}</button><//
      >`
    : text;
};
