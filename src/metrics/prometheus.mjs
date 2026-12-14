/**
 * Prometheus text exposition format 0.0.4
 * (https://prometheus.io/docs/instrumenting/exposition_formats/).
 */

import { METRIC_NAME } from './constants.mjs';

/**
 * @import {
 *   FamilyWriter,
 *   MetricFamily,
 *   MetricLabels,
 *   MetricType,
 *   Registry,
 * } from './types.d.ts'
 */

/**
 * Escapes a label value: backslash, double quote and line feed.
 *
 * @param {string} value - The raw label value
 * @returns {string} The escaped value
 */
export const escapeLabel = value =>
  value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', '\\n');

/**
 * Escapes HELP text: backslash and line feed.
 *
 * @param {string} value - The raw help text
 * @returns {string} The escaped text
 */
const escapeHelp = value =>
  value.replaceAll('\\', '\\\\').replaceAll('\n', '\\n');

/**
 * Formats a sample value, spelling out the special floats.
 *
 * @param {number} value - The sample value
 * @returns {string} The value as Prometheus writes it
 */
const formatValue = value => {
  if (Number.isNaN(value)) {
    return 'NaN';
  }

  if (value === Infinity) {
    return '+Inf';
  }

  if (value === -Infinity) {
    return '-Inf';
  }

  return String(value);
};

/**
 * Formats a sample's labels, leaving out null and undefined ones.
 *
 * @param {MetricLabels | undefined} labels - The sample's labels
 * @returns {string} `{name="value",...}`, or an empty string without labels
 */
const formatLabels = labels => {
  const pairs = Object.entries(labels ?? {})
    .filter(([, value]) => value !== null && value !== undefined)
    .map(([key, value]) => `${key}="${escapeLabel(String(value))}"`);

  return pairs.length > 0 ? `{${pairs.join(',')}}` : '';
};

/**
 * The lines of one family: HELP, TYPE and its samples.
 *
 * @param {MetricFamily} family - The family to render
 * @returns {string[]} The lines
 */
const renderFamily = family => [
  `# HELP ${family.name} ${escapeHelp(family.help)}`,
  `# TYPE ${family.name} ${family.type}`,
  ...family.samples.map(
    sample =>
      `${family.name}${formatLabels(sample.labels)} ${formatValue(sample.value)}`
  ),
];

/**
 * Builds metric families in insertion order; families without samples are
 * left out.
 *
 * @returns {Registry} The registry
 */
export const createRegistry = () => {
  /** @type {Map<string, MetricFamily>} */
  const families = new Map();

  return {
    /**
     * Gets or creates a metric family.
     *
     * @param {string} name - The metric name
     * @param {string} help - The HELP text
     * @param {MetricType} [type] - Gauge or counter
     * @returns {FamilyWriter} Adds samples to the family
     */
    family(name, help, type = 'gauge') {
      if (!METRIC_NAME.test(name)) {
        throw new TypeError(`invalid metric name ${name}`);
      }

      const family = families.get(name) ?? { name, help, type, samples: [] };
      families.set(name, family);

      return {
        /**
         * Adds a sample; null and undefined values are skipped.
         *
         * @param {number | null | undefined} value - The sample value
         * @param {MetricLabels} [labels] - The sample's labels
         */
        set(value, labels) {
          if (value === null || value === undefined) {
            return;
          }

          family.samples.push({ labels, value });
        },
      };
    },

    /**
     * Renders every family with samples.
     *
     * @returns {string} The exposition text, ending in a newline
     */
    render() {
      const lines = [...families.values()]
        .filter(family => family.samples.length > 0)
        .flatMap(renderFamily);

      return `${lines.join('\n')}\n`;
    },
  };
};
