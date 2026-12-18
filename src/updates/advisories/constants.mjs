/** OSV.dev's API: a batch query of package versions, then one vuln per id. */
export const OSV_API = 'https://api.osv.dev/v1';

/** Where an advisory is read in a browser. */
export const OSV_PAGE = 'https://osv.dev/vulnerability';

/** The Node.js security working group's database of Node.js core advisories. */
export const NODE_CORE_INDEX =
  'https://raw.githubusercontent.com/nodejs/security-wg/main/vuln/core/index.json';

/** How long a node trusts the advisories it looked up. */
export const ADVISORY_TTL_MS = 12 * 3_600_000;

/** How soon a node asks again after a lookup failed, unless forced. */
export const ADVISORY_RETRY_MS = 30 * 60_000;

/** The least time between two lookups, even forced ones (Check now). */
export const ADVISORY_MIN_INTERVAL_MS = 5 * 60_000;

/** How long one lookup round may take before it stops asking. */
export const ADVISORY_BUDGET_MS = 30_000;

/** Advisory details fetched at once, and at most per lookup round. */
export const DETAIL_CONCURRENCY = 4;
export const MAX_DETAILS = 200;

/** Advisories kept per component, the fixable and most severe first. */
export const MAX_ADVISORIES = 40;

/** The longest summary kept. */
export const SUMMARY_CHARS = 200;

/** Severity labels, most severe first. */
export const SEVERITIES = /** @type {const} */ ([
  'critical',
  'high',
  'medium',
  'low',
  'negligible',
]);

/**
 * An advisory id as OSV and the Node.js database write them, held to what
 * makes a safe path segment of a link.
 */
export const ADVISORY_ID = /^[A-Za-z0-9][\w.:-]{0,99}$/;

/**
 * Where an advisory link may point: an advisory's page on osv.dev, a
 * nodejs.org security release post, or a file of the Node.js core database.
 * Each is matched to its end, so no `..` or second path leads elsewhere.
 */
export const ADVISORY_LINK =
  /^https:\/\/(?:osv\.dev\/vulnerability\/[A-Za-z0-9](?:[\w.-]|%3A){0,300}|nodejs\.org\/[a-z]{2}\/blog\/vulnerability\/[\w-]{1,100}\/?(?:#[\w-]{1,100})?|github\.com\/nodejs\/security-wg\/blob\/main\/vuln\/core\/\d{1,6}\.json)$/;

/**
 * Failed reads of one advisory's details after which it no longer marks a
 * lookup partial: it stays listed, and is read again with the rest.
 */
export const MAX_DETAIL_MISSES = 3;
