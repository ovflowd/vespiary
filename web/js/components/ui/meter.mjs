import { DASH, pct } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';

/** @import { Markup } from '../../types.d.ts' */

/** Share of a meter above which it shows as high. */
export const METER_HIGH = 0.9;

/**
 * A labelled progress bar that turns high above 90 %.
 *
 * @param
 * {{ label: string, value: number | null | undefined, detail?: Markup, max?: number }}
 * props - Label, value out of `max`, and text instead of the percentage
 * @returns {Markup} The meter
 */
export const Meter = ({ label, value, detail, max = 100 }) => {
  const known = typeof value === 'number' && !Number.isNaN(value);

  return html`<div
    class=${`meter${known && value / max > METER_HIGH ? ' high' : ''}`}
  >
    <div class="meter-head">
      <span>${label}</span
      ><span class="muted"
        >${detail ?? (known ? pct((value / max) * 100) : DASH)}</span
      >
    </div>
    <progress
      max=${max}
      value=${known ? value : undefined}
      aria-valuetext=${known ? undefined : 'unknown'}
      aria-label=${label}
    ></progress>
  </div>`;
};
