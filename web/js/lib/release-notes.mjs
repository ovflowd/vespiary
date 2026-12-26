import { compareVersions } from './version-order.mjs';

/** @typedef {{version:string, date?:string|null, url?:string, notes?:string|null}} Release */
/** @typedef {{label:string, source:string}} Section */

const versionHeading =
  /^##\s+\[?v?(Unreleased|\d+\.\d+\.\d+[\w.+-]*)\]?(?:\s+(?:-\s*|\()?(\d{4}-\d{2}-\d{2})\)?)?\s*$/i;
const sectionHeading =
  /^(Added|Changed|Fixed|Security(?:\s+(?:fixes|updates|patches|advisories))?)\s*:?\s*$/i;
const securityEntry =
  /\b(?:security\s+(?:fix(?:es)?|patch(?:es)?|updates?|advisories|advisory|issues?|hardening)|CVE-\d{4}-\d+|GHSA-[\w-]+|vulnerabilit(?:y|ies))\b/i;

/**
 * Split only at headings outside fenced examples, retaining all other Markdown.
 * @param {string} source - Changelog or individual release
 * @param {RegExp} heading - Section delimiter
 * @returns {{ name: string; date: string; lines: string[] }[]} Release entries grouped under their associated date and heading.
 */
const split = (source, heading) => {
  const groups = [{ name: '', date: '', lines: /** @type {string[]} */ ([]) }];
  let fence = '';
  for (const line of source.split(/\r?\n/)) {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker && !fence) {
      fence = marker;
    } else if (marker?.startsWith(fence) && line.trim() === marker) {
      fence = '';
    }
    const match = !fence && heading.exec(line);
    if (match) {
      groups.push({ name: match[1], date: match[2] ?? '', lines: [] });
    } else {
      groups.at(-1)?.lines.push(line);
    }
  }
  return groups;
};

/**
 * Accept both the repository's parenthesized dates and Keep a Changelog links.
 * @param {string} source - CHANGELOG.md
 * @returns {Release[]} Releases in document order
 */
export const parseChangelog = source => {
  const links = new Map(
    Array.from(
      source.matchAll(/^\[v?([^\]]+)\]:\s+(https:\/\/\S+)\s*$/gm),
      match => [match[1], match[2]]
    )
  );
  return split(source, versionHeading)
    .slice(1)
    .map(({ name, date, lines }) => ({
      version: name,
      date,
      url: links.get(name),
      notes: lines.join('\n').trim(),
    }));
};

/**
 * Compare release versions including numeric prerelease identifiers.
 * Unknown marketplace labels can match exactly but never imply an upgrade.
 * @param {string} version - Candidate
 * @param {string} installed - Baseline
 * @returns {number} The comparison result for ordering a release relative to the installed version.
 */
export const releaseOrder = (version, installed) => {
  const pattern = /^v?\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/;
  if (!pattern.test(version) || !pattern.test(installed)) {
    return version === installed ? 0 : Number.NaN;
  }
  return compareVersions(version.split('+')[0], installed.split('+')[0]);
};

/**
 * The upstream version of a system package, without the epoch and revision
 * its distribution adds.
 * @param {{install?:string}} item - Component
 * @param {string|null} [version] - Reported version, such as `1:1.9.0-1.fc41`
 * @returns {string | null | undefined} The upstream release version with package-specific suffixes removed.
 */
export const upstreamVersion = ({ install }, version) =>
  install === 'package'
    ? version?.replaceAll(/^\d+:|-\d[\w.+~]*$/g, '')
    : version;

/**
 * Match individual entries with their continuation lines. A security label
 * applies to every entry under it, until the next heading.
 * @param {Release} release - One version
 * @param {string} query - Search text
 * @param {boolean} security - Restrict to security changes
 * @returns {Section[]} Visible Markdown blocks
 */
export const sectionsFor = (release, query, security) => {
  const term = query.trim().toLowerCase();
  const notes = release.notes ?? '';
  return split(notes, /^#{1,4}\s+(.+?)\s*$/).flatMap(({ name, lines }) => {
    const heading = sectionHeading.exec(name)?.[1] ?? '';
    const isSecurity = /^security\b/i.test(heading);
    const label = isSecurity ? 'Security' : heading;
    const match = `${release.version} ${name}`.toLowerCase().includes(term);
    const body = lines.join('\n').trim();
    const filtered = body
      .split(/(?=^[-*+]\s)/m)
      .filter(
        entry =>
          (match || entry.toLowerCase().includes(term)) &&
          (!security || isSecurity || securityEntry.test(entry))
      )
      .join('')
      .trim();
    if (!filtered && (security || term || !name)) {
      return [];
    }
    const source = name && !label ? `### ${name}\n\n${filtered}` : filtered;
    return [{ label, source }];
  });
};

/**
 * Keep the installed release line, excluding the baseline and any later targets.
 * A component already at its target only has that version's notes.
 * @param {Release[]} rows - Published releases followed by bundled history
 * @param {string|null} [installed] - Running version, if any
 * @param {string|null} [latest] - Target version, if known
 * @returns {Release[]} The deduplicated releases ordered from newest to oldest.
 */
export const updateReleases = (rows, installed, latest) => {
  /** @type {Map<string,Release>} */
  const versions = new Map();
  const baseline = installed === latest ? 0 : 1;
  const prerelease = installed?.includes('-') || latest?.includes('-');
  for (const row of rows) {
    if (
      (!installed || releaseOrder(row.version, installed) >= baseline) &&
      (!latest || releaseOrder(row.version, latest) <= 0) &&
      (prerelease || !row.version.includes('-'))
    ) {
      versions.set(row.version.replace(/^v/, ''), row);
    }
  }
  return [...versions.values()].toSorted((a, b) =>
    releaseOrder(b.version, a.version)
  );
};
