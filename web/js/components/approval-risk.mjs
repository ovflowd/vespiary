import { RISK_LABELS } from '../lib/approval-risk.mjs';
import { html } from '../lib/html.mjs';
import { Badge } from './ui/badge.mjs';

/** @import { ApprovalRisk } from '../lib/approval-risk.mjs' */
/** @import { Markup } from '../types.d.ts' */

/**
 * The risk on a row, with its sentence in a tooltip.
 *
 * @param {{ risk: ApprovalRisk | null }} props - The risk, if a rule names one
 * @returns {Markup} The badge
 */
export const RiskBadge = ({ risk }) =>
  risk &&
  html`<${Badge}
    tone="warn"
    detail=${risk.file ? `${risk.why}: ${risk.file}` : risk.why}
    >${RISK_LABELS[risk.category]}<//
  >`;

/**
 * The risk in an opened approval, its sentence in sight.
 *
 * @param {{ risk: ApprovalRisk | null }} props - The risk, if a rule names one
 * @returns {Markup} The line
 */
export const RiskLine = ({ risk }) =>
  risk &&
  html`<p class="approval-risk small">
    <strong>${RISK_LABELS[risk.category]}:</strong> ${risk.why}
    ${risk.file && html`: <code class="data-string">${risk.file}</code>`}
  </p>`;
