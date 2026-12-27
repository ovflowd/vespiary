import { html } from '../lib/html.mjs';
import { Tooltip } from './tooltip.mjs';
import { Badge } from './ui/badge.mjs';

/** @import { Markup } from '../types.d.ts' */
/** @import { Tone } from '../types.d.ts' */

/** @type {Record<string,[string,Tone]>} */
const TRENDS = {
  converging: ['Fewer blockers', 'ok'],
  diverging: ['More blockers', 'danger'],
};

/** Room for the mark on the last round. */
const LINE = { width: 56, height: 20, inset: 4 };

/** The line starts at zero, so a small change looks small. An even one has no
 * height to show and runs through the middle.
 * @param {number[]} counts - Blockers of each round
 * @returns {number[][]} Points of the line */
const linePoints = counts => {
  const { width, height, inset } = LINE;
  const high = Math.max(...counts);
  const even = counts.every(count => count === high);
  return counts.map((count, i) => [
    inset + (i * (width - 2 * inset)) / (counts.length - 1),
    height - inset - (even ? 0.5 : count / high) * (height - 2 * inset),
  ]);
};

/** One round has no trend yet.
 * @param {{pilot:any}} props - Completed reviews
 * @returns {Markup} Markup for the row, or no content when hidden.
 */
export const ReviewProgress = ({ pilot }) => {
  const counts = /** @type {number[]} */ (pilot.counts ?? []);
  if (counts.length < 2) {
    return null;
  }
  const [words, tone] = TRENDS[pilot.trend] ?? [
    'Blockers unchanged',
    'neutral',
  ];
  const points = linePoints(counts);
  const [x, y] = points.at(-1) ?? [];
  const label = `Blockers found in each review round: ${counts.join(', ')}`;
  return html`<span class="row review-trend">
    <${Badge} tone=${tone} plain>${words}<//>
    <${Tooltip} content=${label} description=${null}>
      <button
        type="button"
        class="review-line"
        data-tone=${tone}
        aria-label=${label}
      >
        <svg
          width=${LINE.width}
          viewBox=${`0 0 ${LINE.width} ${LINE.height}`}
          aria-hidden="true"
        >
          <polyline points=${points.join(' ')} />
          <circle cx=${x} cy=${y} r="2.75" />
        </svg>
      </button>
    <//>
  </span>`;
};
