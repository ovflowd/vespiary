/**
 * How the dashboard reads security advisories in an updates report. The
 * CLI's copy is `src/updates/advisories/view.mjs`.
 */

/**
 * Where an advisory link may point, matched to its end as the daemon's
 * `ADVISORY_LINK` is.
 */
const SAFE_LINK =
  /^https:\/\/(?:osv\.dev\/vulnerability\/[A-Za-z0-9](?:[\w.-]|%3A){0,300}|nodejs\.org\/[a-z]{2}\/blog\/vulnerability\/[\w-]{1,100}\/?(?:#[\w-]{1,100})?|github\.com\/nodejs\/security-wg\/blob\/main\/vuln\/core\/\d{1,6}\.json)$/;

/**
 * The advisories of a component, empty when none were looked up.
 *
 * @param {{ advisories?: any[] }} item - The component
 * @returns {any[]} The advisories
 */
export const advisoriesOf = item =>
  Array.isArray(item?.advisories) ? item.advisories : [];

/**
 * The advisories of a component that a newer version fixes.
 *
 * @param {{ advisories?: any[] }} item - The component
 * @returns {any[]} The advisories
 */
export const fixableAdvisories = item =>
  advisoriesOf(item).filter(advisory => advisory.fixed);

/**
 * Whether a component has advisories a newer version fixes.
 *
 * @param {{ advisories?: any[] }} item - The component
 * @returns {boolean} True when it has
 */
export const hasFixableAdvisories = item => fixableAdvisories(item).length > 0;

/**
 * The components of a node with known advisories.
 *
 * @param {any} node - A row of GET /updates
 * @returns {any[]} The components, empty before its first check
 */
export const securityItems = node =>
  (node?.report?.items ?? []).filter(
    (/** @type {any} */ item) => advisoriesOf(item).length > 0
  );

/**
 * How urgently a component's row is shown: advisories with a fix first, then
 * advisories with none, then the rest.
 *
 * @param {any} item - The component
 * @returns {number} 0 is the most urgent
 */
const urgency = item => {
  if (hasFixableAdvisories(item)) {
    return 0;
  }

  return advisoriesOf(item).length > 0 ? 1 : 2;
};

/**
 * Components with security advisories first, the order otherwise kept.
 *
 * @param {any[]} items - The components
 * @returns {any[]} The components, sorted
 */
export const securityFirst = items =>
  items.toSorted((a, b) => urgency(a) - urgency(b));

/**
 * An advisory's link, when it points where advisories are published.
 *
 * @param {any} advisory - The advisory
 * @returns {string | null} The URL, or null
 */
export const advisoryLink = advisory =>
  typeof advisory?.url === 'string' && SAFE_LINK.test(advisory.url)
    ? advisory.url
    : null;

/**
 * Why a node could not check its advisories, if it could not.
 *
 * @param {any} node - A row of GET /updates
 * @returns {string | null} The reason
 */
export const advisoryError = node =>
  node?.report?.advisories?.enabled
    ? (node.report.advisories.error ?? null)
    : null;

/**
 * Whether a node looked its advisories up: false while `updates.advisories`
 * is off there, or when it runs a Vespiary that does not.
 *
 * @param {any} node - A row of GET /updates
 * @returns {boolean} True when it did
 */
export const advisoriesChecked = node =>
  node?.report?.advisories?.enabled === true;

/**
 * Whether a node's last advisory lookup only missed some details: the
 * advisories are known, some by their id alone.
 *
 * @param {string} error - The lookup's error
 * @returns {boolean} True when that is all that went wrong
 */
export const onlyDetailsMissing = error =>
  /^api\.osv\.dev: some advisory details could not be read$/.test(error);

/**
 * What to say of a component that is up to date but has an advisory a newer
 * version fixes, when its command would only reinstall the same version: an
 * agent CLI whose latest version was read before the fix came out. A system
 * package's command still upgrades it once apt's lists catch up, so it has
 * none.
 *
 * @param {any} item - The component
 * @returns {string | null} The note, or null
 */
export const pendingFixNote = item => {
  if (
    item.state !== 'current' ||
    item.restartPending === true ||
    item.kind === 'system'
  ) {
    return null;
  }

  const fixes = [
    ...new Set(fixableAdvisories(item).map(advisory => advisory.fixed)),
  ];

  return fixes.length > 0
    ? `Fixed in ${fixes.join(', ')}; Check now to refresh the latest version.`
    : null;
};
