import { DASH, usd } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import { Tooltip } from './tooltip.mjs';

/** @import { Markup } from '../types.d.ts' */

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
    parts.push('Included in subscription');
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
  return detail
    ? html`<${Tooltip} content=${detail}
        ><button class="meter-detail" type="button">${label}</button><//
      >`
    : label;
};
