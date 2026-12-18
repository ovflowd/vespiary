import { z } from 'zod';

import { unavailable } from '#core/errors.mjs';

import { compareVersions } from '../versions.mjs';
import { ADVISORY_ID, OSV_API, OSV_PAGE } from './constants.mjs';
import { cvss3Score, ratingOf } from './cvss.mjs';
import { firstSentence, severityOf, summaryOf } from './text.mjs';

/** @import { UpdatesDeps } from '../types.d.ts' */
/** @import { Advisory, AdvisoryTarget } from './types.d.ts' */

const batchAnswer = z.object({
  results: z
    .array(
      z.object({
        vulns: z
          .array(
            z.object({
              id: z.string().max(200),
              modified: z.string().max(64).optional(),
            })
          )
          .max(1000)
          .optional(),
      })
    )
    .max(1000),
});

const rangeSchema = z.object({
  type: z.string().max(32),
  events: z.array(z.record(z.string(), z.string())).max(200),
});

const vulnSchema = z.object({
  id: z.string().regex(ADVISORY_ID),
  summary: z.string().optional(),
  details: z.string().optional(),
  aliases: z.array(z.string()).max(100).optional(),
  upstream: z.array(z.string()).max(100).optional(),
  modified: z.string().max(64).optional(),
  severity: z
    .array(z.object({ type: z.string().max(32), score: z.string().max(300) }))
    .max(20)
    .optional(),
  database_specific: z.record(z.string(), z.unknown()).optional(),
  affected: z
    .array(
      z.object({
        package: z
          .object({ name: z.string(), ecosystem: z.string() })
          .optional(),
        ranges: z.array(rangeSchema).max(50).optional(),
        ecosystem_specific: z.record(z.string(), z.unknown()).optional(),
      })
    )
    .max(500)
    .optional(),
});

/** @typedef {z.infer<typeof vulnSchema>} OsvVuln */

/** A CVE or GHSA id, the names people search for. */
const ALIAS = /^(?:CVE|GHSA)-[\w-]{4,40}$/;

/**
 * A distribution's notice (USN, DSA, DLA), which repeats the per-CVE records
 * OSV also lists for the same package version.
 */
const NOTICE = /^(?:USN|DSA|DLA|DTSA)-/;

/**
 * Whether an ecosystem is a Debian or Ubuntu release.
 *
 * @param {string} ecosystem - OSV's ecosystem
 * @returns {boolean} True for a distribution
 */
const isDistribution = ecosystem => /^(?:Debian|Ubuntu):/.test(ecosystem);

/**
 * Asks OSV which advisories affect each package version, in one request.
 * An id that is no safe advisory id is left out, and so is a
 * distribution's notice: its per-CVE records list the same fixes once each.
 *
 * @param {UpdatesDeps} deps - The fetcher
 * @param {AdvisoryTarget[]} targets - The package versions
 * @returns {Promise<{ id: string, modified: string }[][]>} Per target, the
 * advisory ids and when each last changed
 */
export const queryBatch = async (deps, targets) => {
  const body = await deps.postJson(`${OSV_API}/querybatch`, {
    queries: targets.map(target => ({
      package: { name: target.name, ecosystem: target.ecosystem },
      version: target.version,
    })),
  });
  const { results } = batchAnswer.parse(body);

  if (results.length !== targets.length) {
    throw unavailable(
      `OSV answered ${results.length} results for ${targets.length} queries`
    );
  }

  return results.map((result, index) =>
    (result.vulns ?? [])
      .filter(
        vuln =>
          ADVISORY_ID.test(vuln.id) &&
          !(
            isDistribution(targets[index]?.ecosystem ?? '') &&
            NOTICE.test(vuln.id)
          )
      )
      .map(vuln => ({ id: vuln.id, modified: vuln.modified ?? '' }))
  );
};

/**
 * One advisory, as OSV has it.
 *
 * @param {UpdatesDeps} deps - The fetcher
 * @param {string} id - Its id
 * @returns {Promise<OsvVuln>} The advisory
 */
export const fetchVuln = async (deps, id) => {
  const body = await deps.fetchJson(
    `${OSV_API}/vulns/${encodeURIComponent(id)}`
  );

  return vulnSchema.parse(body);
};

/**
 * The page of an advisory on osv.dev.
 *
 * @param {string} id - Its id
 * @returns {string} The URL
 */
export const osvLink = id => `${OSV_PAGE}/${encodeURIComponent(id)}`;

/**
 * An advisory known only by its id, when its details could not be read.
 *
 * @param {string} id - Its id
 * @returns {Advisory} The advisory
 */
export const bareAdvisory = id => ({
  id,
  aliases: [],
  severity: null,
  score: null,
  cvss: null,
  summary: null,
  fixed: null,
  url: osvLink(id),
});

/**
 * The first version that fixes a target: among the `fixed` events of the
 * advisory's entries for its package, for npm the lowest one past the
 * installed version, for a distribution its own release's.
 *
 * @param {OsvVuln} vuln - The advisory
 * @param {AdvisoryTarget} target - The package version
 * @returns {string | null} The version, or null when none is fixed yet
 */
const fixedFor = (vuln, target) => {
  const fixes = (vuln.affected ?? [])
    .filter(
      entry =>
        entry.package?.ecosystem === target.ecosystem &&
        entry.package.name === target.name
    )
    .flatMap(entry => entry.ranges ?? [])
    .flatMap(range => range.events)
    .map(event => event.fixed)
    .filter(fixed => typeof fixed === 'string' && fixed.length <= 128);

  if (target.ecosystem !== 'npm') {
    return fixes[0] ?? null;
  }

  const later = fixes
    .filter(fixed => compareVersions(fixed, target.version) > 0)
    .toSorted(compareVersions);

  return later[0] ?? null;
};

/**
 * The severity an advisory's database gives it: GitHub's in its own field,
 * Ubuntu's priority, Debian's urgency for the package.
 *
 * @param {OsvVuln} vuln - The advisory
 * @param {AdvisoryTarget} target - The package version
 * @returns {ReturnType<typeof severityOf>} The severity
 */
const labelledSeverity = (vuln, target) => {
  const own = severityOf(vuln.database_specific?.severity);
  const ubuntu = severityOf(
    vuln.severity?.find(entry => entry.type === 'Ubuntu')?.score
  );
  const debian = severityOf(
    (vuln.affected ?? []).find(
      entry =>
        entry.package?.ecosystem === target.ecosystem &&
        entry.package.name === target.name
    )?.ecosystem_specific?.urgency
  );

  return own ?? ubuntu ?? debian;
};

/**
 * What a report keeps of an OSV advisory for one package version.
 *
 * @param {OsvVuln} vuln - The advisory
 * @param {AdvisoryTarget} target - The package version
 * @returns {Advisory} The advisory
 */
export const toAdvisory = (vuln, target) => {
  const vectors = (vuln.severity ?? []).filter(entry =>
    /^CVSS_V[34]$/.test(entry.type)
  );
  const v3 = vectors.find(entry => entry.type === 'CVSS_V3')?.score ?? null;
  const vector = v3 ?? vectors[0]?.score ?? null;
  const score = v3 ? cvss3Score(v3) : null;
  const aliases = [
    ...new Set([...(vuln.aliases ?? []), ...(vuln.upstream ?? [])]),
  ].filter(alias => alias !== vuln.id && ALIAS.test(alias));

  return {
    id: vuln.id,
    aliases: aliases.slice(0, 5),
    severity:
      labelledSeverity(vuln, target) ??
      (score === null ? null : ratingOf(score)),
    score,
    cvss: vector?.startsWith('CVSS:') ? vector : null,
    summary: summaryOf(vuln.summary) ?? firstSentence(vuln.details),
    fixed: fixedFor(vuln, target),
    url: osvLink(vuln.id),
  };
};
