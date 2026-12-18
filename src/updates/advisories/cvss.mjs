/**
 * CVSS 3.x base scores, from a vector such as
 * `CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H`, as the specification's
 * formulas give them. CVSS 4.0 vectors are not scored: the label comes from the
 * advisory's own database instead.
 */

const WEIGHTS = /** @type {const} */ ({
  AV: { N: 0.85, A: 0.62, L: 0.55, P: 0.2 },
  AC: { L: 0.77, H: 0.44 },
  UI: { N: 0.85, R: 0.62 },
  CIA: { H: 0.56, L: 0.22, N: 0 },
});

/**
 * The privileges required weight, which depends on the scope.
 *
 * @param {string} value - `N`, `L` or `H`
 * @param {boolean} changed - Whether the scope changes
 * @returns {number | undefined} The weight, or undefined when unknown
 */
const privileges = (value, changed) =>
  ({ N: 0.85, L: changed ? 0.68 : 0.62, H: changed ? 0.5 : 0.27 })[value];

/**
 * Rounds up to one decimal as CVSS 3.1 does, avoiding floating point drift.
 *
 * @param {number} value - The raw score
 * @returns {number} The score
 */
const roundUp = value => {
  const scaled = Math.round(value * 100_000);

  return scaled % 10_000 === 0
    ? scaled / 100_000
    : (Math.floor(scaled / 10_000) + 1) / 10;
};

/**
 * The metrics of a vector.
 *
 * @param {string} vector - The vector
 * @returns {Record<string, string>} Metric → value
 */
const metricsOf = vector =>
  Object.fromEntries(
    vector
      .split('/')
      .slice(1)
      .map(part => part.split(':'))
      .filter(pair => pair.length === 2)
  );

/**
 * The base score of a CVSS 3.0 or 3.1 vector.
 *
 * @param {string} vector - The vector
 * @returns {number | null} The score, 0 to 10, or null when not a 3.x vector
 */
export const cvss3Score = vector => {
  if (!/^CVSS:3\.[01]\//.test(vector)) {
    return null;
  }

  const m = metricsOf(vector);
  const changed = m.S === 'C';
  const av = WEIGHTS.AV[/** @type {'N'} */ (m.AV)];
  const ac = WEIGHTS.AC[/** @type {'L'} */ (m.AC)];
  const pr = privileges(m.PR ?? '', changed);
  const ui = WEIGHTS.UI[/** @type {'N'} */ (m.UI)];
  const c = WEIGHTS.CIA[/** @type {'H'} */ (m.C)];
  const i = WEIGHTS.CIA[/** @type {'H'} */ (m.I)];
  const a = WEIGHTS.CIA[/** @type {'H'} */ (m.A)];
  const known = [av, ac, pr, ui, c, i, a].every(
    weight => typeof weight === 'number'
  );

  if (!known || (m.S !== 'U' && m.S !== 'C')) {
    return null;
  }

  const iss = 1 - (1 - Number(c)) * (1 - Number(i)) * (1 - Number(a));
  const impact = changed
    ? 7.52 * (iss - 0.029) - 3.25 * (iss - 0.02) ** 15
    : 6.42 * iss;
  const exploitability =
    8.22 * Number(av) * Number(ac) * Number(pr) * Number(ui);

  if (impact <= 0) {
    return 0;
  }

  const raw = changed
    ? Math.min(1.08 * (impact + exploitability), 10)
    : Math.min(impact + exploitability, 10);

  return roundUp(raw);
};

/**
 * The qualitative rating of a CVSS score.
 *
 * @param {number} score - 0 to 10
 * @returns {'critical' | 'high' | 'medium' | 'low' | null} The rating, null
 * for none (0)
 */
export const ratingOf = score => {
  if (score >= 9) {
    return 'critical';
  }

  if (score >= 7) {
    return 'high';
  }

  if (score >= 4) {
    return 'medium';
  }

  return score > 0 ? 'low' : null;
};
