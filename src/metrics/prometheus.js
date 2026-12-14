/**
 * Prometheus text exposition format 0.0.4 (https://prometheus.io/docs/instrumenting/exposition_formats/).
 */

export const PROMETHEUS_CONTENT_TYPE = "text/plain; version=0.0.4; charset=utf-8";

/**
 * Label values escape backslash, double quote and line feed.
 * @param {string} value
 */
export function escapeLabel(value) {
  return value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("\n", "\\n");
}

/** HELP text escapes backslash and line feed. @param {string} value */
const escapeHelp = (value) => value.replaceAll("\\", "\\\\").replaceAll("\n", "\\n");

/** @param {number} value */
function formatValue(value) {
  if (Number.isNaN(value)) return "NaN";
  if (value === Infinity) return "+Inf";
  if (value === -Infinity) return "-Inf";
  return String(value);
}

/**
 * @typedef {object} MetricFamily
 * @property {string} name
 * @property {string} help
 * @property {'gauge' | 'counter'} type
 * @property {{ labels?: Record<string, string | number | null | undefined>, value: number }[]} samples
 */

/**
 * Builds metric families in insertion order; families without samples are left out.
 */
export function createRegistry() {
  /** @type {Map<string, MetricFamily>} */
  const families = new Map();
  return {
    /**
     * @param {string} name
     * @param {string} help
     * @param {'gauge' | 'counter'} [type]
     */
    family(name, help, type = "gauge") {
      if (!/^[a-zA-Z_:][a-zA-Z0-9_:]*$/.test(name)) throw new TypeError(`invalid metric name ${name}`);
      let family = families.get(name);
      if (!family) {
        family = { name, help, type, samples: [] };
        families.set(name, family);
      }
      const target = family;
      return {
        /**
         * @param {number | null | undefined} value  null and undefined are skipped
         * @param {Record<string, string | number | null | undefined>} [labels]
         */
        set(value, labels) {
          if (value === null || value === undefined) return;
          target.samples.push({ labels, value });
        },
      };
    },

    /** @returns {string} */
    render() {
      /** @type {string[]} */
      const lines = [];
      for (const family of families.values()) {
        if (family.samples.length === 0) continue;
        lines.push(`# HELP ${family.name} ${escapeHelp(family.help)}`, `# TYPE ${family.name} ${family.type}`);
        for (const sample of family.samples) {
          const pairs = Object.entries(sample.labels ?? {})
            .filter(([, value]) => value !== null && value !== undefined)
            .map(([key, value]) => `${key}="${escapeLabel(String(value))}"`);
          const labels = pairs.length > 0 ? `{${pairs.join(",")}}` : "";
          lines.push(`${family.name}${labels} ${formatValue(sample.value)}`);
        }
      }
      return `${lines.join("\n")}\n`;
    },
  };
}
