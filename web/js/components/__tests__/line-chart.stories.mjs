import { expect } from 'storybook/test';

import { cssColor, LineChart } from '../chart.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 11, 17, 12);
const X = Array.from({ length: 24 }, (_, index) => NOW - (23 - index) * HOUR);

/**
 * A wave between two values, for example data.
 *
 * @param {number} base - The middle
 * @param {number} swing - How far it goes up and down
 * @returns {number[]} One value per hour
 */
const wave = (base, swing) =>
  X.map((_, index) => Math.round(base + swing * Math.sin(index / 3)));

/** @type {Meta<typeof LineChart>} */
export default {
  title: 'Data/LineChart',
  component: LineChart,
  args: {
    x: X,
    series: [{ label: 'CPU %', values: wave(40, 25) }],
    summary: 'CPU use over the last 24 hours, between 15 and 65 %',
    caption: 'CPU, last 24 hours',
    min: 0,
    max: 100,
    format: (/** @type {number} */ value) => `${value}%`,
  },
};

/**
 * The canvas draws the theme's colour, resolved from the stylesheet's
 * `light-dark()` pair.
 *
 * @type {StoryObj<typeof LineChart>}
 */
export const OneSeries = {
  play: async () => {
    const dark = document.documentElement.dataset.theme === 'dark';
    await expect(cssColor('--chart-1')).toBe(
      dark ? 'rgb(242, 181, 68)' : 'rgb(178, 111, 0)'
    );
  },
};

/** @type {StoryObj<typeof LineChart>} */
export const SeveralSeries = {
  args: {
    series: [
      { label: 'Input', values: wave(800, 300) },
      { label: 'Output', values: wave(300, 120) },
      { label: 'Cache read', values: wave(1500, 600) },
    ],
    summary: 'Tokens per hour by kind',
    caption: 'Tokens per hour',
    min: 0,
    max: undefined,
    format: undefined,
  },
};

/** @type {StoryObj<typeof LineChart>} */
export const Sparkline = {
  args: { spark: true, height: 48, caption: undefined },
};
