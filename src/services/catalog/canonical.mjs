/**
 * Sort object keys recursively for publisher-independent signatures.
 * @param {unknown} value - JSON data
 * @returns {string} The canonical JSON text
 */
export function canonical(value) {
  return JSON.stringify(value, (_, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(
          Object.keys(v)
            .toSorted()
            .map(k => [k, v[k]])
        )
      : v
  );
}
