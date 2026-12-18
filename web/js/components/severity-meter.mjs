import { classes, html } from '../lib/html.mjs';

/** @import { Markup, Tone } from '../types.d.ts' */

/** The bars, out of three, and the tone of each level. */
const LEVELS = /** @type {Record<string, [number, Tone]>} */ ({
  debug: [1, 'neutral'],
  info: [1, 'info'],
  notice: [1, 'info'],
  warning: [2, 'warn'],
  error: [3, 'danger'],
  critical: [3, 'danger'],
});

/**
 * How bad a log entry is: three bars, more and redder the worse, with its
 * level in words beside them, so it reads without its colour.
 *
 * @param {{ level: string }} props - The level: `debug`, `info`, `notice`,
 * `warning`, `error` or `critical`
 * @returns {Markup} The meter
 */
export const SeverityMeter = ({ level }) => {
  const [bars, tone] = LEVELS[level] ?? [1, 'neutral'];

  return html`<span class=${classes('severity', tone)}>
    <span class="severity-bars" aria-hidden="true">
      ${[1, 2, 3].map(bar => html`<i class=${bar <= bars ? 'on' : undefined}></i>`)}
    </span>
    <span class="severity-label">${level}</span>
  </span>`;
};
