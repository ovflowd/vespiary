/**
 * How the CLI, MCP and doctor read advisories in a report. The dashboard
 * has its own copy in `web/js/lib/advisories.mjs`.
 */

/** @import { NodeReport, UpdateItem } from '../types.d.ts' */
/** @import { Advisory } from './types.d.ts' */

/**
 * The advisories of a component, empty when none were looked up.
 *
 * @param {Pick<UpdateItem, 'advisories'>} item - The component
 * @returns {Advisory[]} The advisories
 */
export const advisoriesOf = item => item.advisories ?? [];

/**
 * The advisories of a component that a newer version fixes.
 *
 * @param {Pick<UpdateItem, 'advisories'>} item - The component
 * @returns {Advisory[]} The advisories
 */
export const fixableAdvisories = item =>
  advisoriesOf(item).filter(advisory => advisory.fixed !== null);

/**
 * Whether a component has advisories a newer version fixes.
 *
 * @param {Pick<UpdateItem, 'advisories'>} item - The component
 * @returns {boolean} True when it has
 */
export const hasFixableAdvisories = item => fixableAdvisories(item).length > 0;

/**
 * A component's advisories in a few words: `3 (2 fixable)`, or empty.
 *
 * @param {Pick<UpdateItem, 'advisories'>} item - The component
 * @returns {string} The words
 */
export const advisoryCount = item => {
  const all = advisoriesOf(item).length;

  if (all === 0) {
    return '';
  }

  const fixed = fixableAdvisories(item).length;

  return fixed === all ? String(all) : `${all} (${fixed} fixable)`;
};

/**
 * What to say of a component that is up to date but has an advisory a newer
 * version fixes, when its command would only reinstall the same version: an
 * agent CLI whose latest version was read before the fix came out. A system
 * package's command still upgrades it once apt's lists catch up, so it has
 * none.
 *
 * @param {Pick<UpdateItem, 'kind' | 'state' | 'restartPending' | 'advisories'>} item - The component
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

/**
 * One advisory on one line: its id, severity, summary and fix.
 *
 * @param {Advisory} advisory - The advisory
 * @returns {string} The line
 */
export const advisoryLine = advisory => {
  const score = advisory.score === null ? '' : ` ${advisory.score}`;
  const severity = advisory.severity ? ` [${advisory.severity}${score}]` : '';
  const aliases = advisory.aliases.length
    ? ` (${advisory.aliases.join(', ')})`
    : '';
  const summary = advisory.summary ? ` ${advisory.summary}` : '';
  const fix = advisory.fixed ? `fixed in ${advisory.fixed}` : 'no fix yet';

  return `${advisory.id}${aliases}${severity}:${summary} (${fix}) ${advisory.url}`;
};

/**
 * A node's advisories in a few words for a one-line summary, such as
 * `, 3 security advisories (2 fixed in a newer version)`, or why they could
 * not be checked; empty when there is nothing to say.
 *
 * @param {NodeReport | null} report - The node's report
 * @returns {string} The words, with a leading comma
 */
export const securitySummary = report => {
  const items = report?.items ?? [];
  const all = items.flatMap(advisoriesOf).length;
  const fixed = items.flatMap(fixableAdvisories).length;
  const error = report?.advisories?.error;

  if (all > 0) {
    return `, ${all} security ${all === 1 ? 'advisory' : 'advisories'} (${fixed} fixed in a newer version)`;
  }

  return error ? `, security advisories unknown (${error})` : '';
};
