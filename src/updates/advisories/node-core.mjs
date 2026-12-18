import { z } from 'zod';

import { ADVISORY_ID, ADVISORY_LINK, NODE_CORE_INDEX } from './constants.mjs';
import { osvLink } from './osv.mjs';
import { fixInAnotherLine, lowestInLine, satisfies } from './semver-range.mjs';
import { firstSentence, severityOf, summaryOf } from './text.mjs';

/** @import { UpdatesDeps } from '../types.d.ts' */
/** @import { Advisory } from './types.d.ts' */

const entrySchema = z.object({
  cve: z.array(z.string().max(40)).max(20).default([]),
  vulnerable: z.string().max(500),
  patched: z.string().max(500).default(''),
  ref: z.string().max(500).optional(),
  description: z.string().optional(),
  overview: z.string().optional(),
  severity: z.string().max(40).optional(),
  affectedEnvironments: z.array(z.string().max(40)).max(20).optional(),
});

const indexSchema = z.record(z.string().max(20), z.unknown());

/** @typedef {z.infer<typeof indexSchema>} NodeCoreIndex */

/**
 * The Node.js security working group's database of core advisories.
 *
 * @param {UpdatesDeps} deps - The fetcher
 * @returns {Promise<NodeCoreIndex>} Its entries by number
 */
export const fetchNodeCoreIndex = async deps => {
  const body = await deps.fetchJson(NODE_CORE_INDEX);

  return indexSchema.parse(body);
};

/**
 * Where to read a core advisory: its nodejs.org post, else osv.dev's page of
 * its CVE, else the database's own file.
 *
 * @param {z.infer<typeof entrySchema>} entry - The entry
 * @param {string} key - Its number in the database
 * @returns {string} The URL
 */
const linkOf = (entry, key) => {
  if (entry.ref && ADVISORY_LINK.test(entry.ref)) {
    return entry.ref;
  }

  return entry.cve[0]
    ? osvLink(entry.cve[0])
    : `https://github.com/nodejs/security-wg/blob/main/vuln/core/${encodeURIComponent(key)}.json`;
};

/**
 * Whether an entry concerns a platform: its `affectedEnvironments` name it
 * (as `process.platform` does) or `all`, or are not given.
 *
 * @param {z.infer<typeof entrySchema>} entry - The entry
 * @param {string} platform - Such as `linux`
 * @returns {boolean} True when it does
 */
const concerns = (entry, platform) =>
  !entry.affectedEnvironments ||
  entry.affectedEnvironments.some(name => name === 'all' || name === platform);

/**
 * The first fixed version: in the installed line, else in another one, as
 * for an end-of-life odd line whose fix is to move to a supported one.
 *
 * @param {string} version - The installed version
 * @param {string} patched - The entry's `patched` range
 * @returns {string | null} The version, or null
 */
const fixedFor = (version, patched) =>
  patched
    ? (lowestInLine(version, patched) ?? fixInAnotherLine(version, patched))
    : null;

/**
 * The core advisories that affect a Node.js version on a platform: in an
 * entry's `vulnerable` range and not in its `patched` one. An entry whose
 * ranges cannot be read is left out, so none is claimed on a guess.
 *
 * @param {NodeCoreIndex} index - The database
 * @param {string} version - The installed version, such as `24.12.0`
 * @param {string} [platform] - The host's `process.platform`
 * @returns {Advisory[]} The advisories
 */
export const nodeCoreAdvisories = (
  index,
  version,
  platform = process.platform
) => {
  /** @type {Advisory[]} */
  const found = [];

  for (const [key, raw] of Object.entries(index)) {
    const parsed = entrySchema.safeParse(raw);

    if (!parsed.success) {
      continue;
    }

    const entry = parsed.data;
    const vulnerable = satisfies(version, entry.vulnerable);
    const patched = entry.patched ? satisfies(version, entry.patched) : false;

    if (
      vulnerable !== true ||
      patched !== false ||
      !concerns(entry, platform)
    ) {
      continue;
    }

    const cves = entry.cve.filter(cve => ADVISORY_ID.test(cve));
    const [id = `NSWG-CORE-${key}`, ...aliases] = cves;

    found.push({
      id,
      aliases: aliases.slice(0, 5),
      severity: severityOf(entry.severity),
      score: null,
      cvss: null,
      summary: summaryOf(entry.description) ?? firstSentence(entry.overview),
      fixed: fixedFor(version, entry.patched),
      url: linkOf({ ...entry, cve: cves }, key),
    });
  }

  return found;
};
