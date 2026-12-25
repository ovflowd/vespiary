/**
 * A percentage as a CLI reported it, kept to two decimals.
 *
 * @param {unknown} value - The reported value
 * @param {number} scale - What to multiply it by (100 for a 0-1 fraction)
 * @returns {number | null} The percentage, or null when absent or malformed
 */
export const percent = (value, scale) => {
  if (
    value === null ||
    value === undefined ||
    value === '' ||
    typeof value === 'boolean'
  ) {
    return null;
  }

  const number = Number(value) * scale;

  return Number.isFinite(number) && number >= 0
    ? Math.round(number * 100) / 100
    : null;
};

/**
 * An epoch in seconds as ms.
 *
 * @param {unknown} value - The reported epoch
 * @returns {number | null} The instant, or null when absent or malformed
 */
export const epochSeconds = value => {
  const number = Number(value);

  return typeof value !== 'boolean' && Number.isFinite(number) && number > 0
    ? Math.round(number * 1000)
    : null;
};
