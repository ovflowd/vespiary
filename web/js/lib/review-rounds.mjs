/**
 * @param {string} text - Stored verdict or phase
 * @returns {string} The text with only the first character capitalized.
 */
export const sentence = text =>
  text.charAt(0).toUpperCase() + text.slice(1).toLowerCase();

// A path has a directory or a source extension: `localhost:8080` and `12:30`
// are neither.
const location =
  /(?<![\w./-])(?:\(|\[)?`?((?=[\w@.-]*\/|[\w@.-]*\.(?:[cm]?[jt]sx?|css|html|json|md|py|rb|rs|go|java|sh|sql|toml|ya?ml):)[\w@.-]+(?:\/[\w@.-]+)*:\d+(?:[-–−]\d+)?\b)`?(?:\)|\])?/gu;
// Code spans, paths and dunder names such as `__init__.py` keep their marks.
const emphasis =
  /((`+).*?\2)|(?<![/*])\*\*(?![/*])|(?<![\w./\\])__(?!\s)((?:(?!__).)+)(?<!\s)__(?![\w/]|\.\w)/g;
const metadata =
  /^\s*(?:[-*+]\s+)?(?:release[ -]blocker\s*\??\s*[:=|-]\s*(?:yes|no)|severity\s*[:=|-]\s*(?:minor|blocker))\.?\s*$/i;

/**
 * @param {string} text - Line or table cell
 * @returns {boolean} Whether the input consists entirely of file locations and separators.
 */
const onlyLocations = text =>
  Boolean(text.match(location)) &&
  !text.replaceAll(location, '').replaceAll(/[\s*,;]/g, '');

/** Keep the description of a finding saved as a Markdown table row.
 * @param {string} line - Heading
 * @param {Set<string>} paths - Collects the row's location cells
 * @returns {string} The table row as readable finding text.
 */
function tableText(line, paths) {
  const row = /^\|(.*)\|$/.exec(line.trim())?.[1];
  if (row === undefined) {
    return line;
  }
  const cells = [];
  for (const [value] of row.matchAll(/(?:`[^`]*`|\\\||[^|])+/g)) {
    const cell = value.trim();
    if (onlyLocations(cell)) {
      for (const match of cell.matchAll(location)) {
        paths.add(match[1]);
      }
    } else if (cell && !/^(?:\[?(?:minor|blocker)\]?\.?|:?-+:?)$/i.test(cell)) {
      cells.push(cell);
    }
  }
  return cells.join(' — ');
}

/** Split saved reports at display time, keeping the source for copy and filing.
 * @param {string} text - One strict finding
 * @returns {{ paths: string[]; title: string; body: string }} The file references, heading, and body parsed from the finding.
 */
function parseFinding(text) {
  const lines = text
    .split(/\r?\n/)
    .filter(line => !metadata.test(line.replaceAll(/[*_`]/g, '')));
  /** @type {Set<string>} */
  const paths = new Set();
  let heading = '';
  while (!heading && lines.length) {
    const line = (lines.shift() ?? '')
      .trim()
      .replace(/^(?:#+\s*|[-*+]\s+|\d+[.)]\s+)+/, '')
      .replaceAll(emphasis, (_, code, tick, bold) => code ?? bold ?? '');
    heading = tableText(line, paths)
      .trim()
      .replace(/^\[?(?:minor|blocker)\b\]?\s*[:.—–-]?\s*/i, '')
      .replaceAll(location, (_, path, at, whole) => {
        paths.add(path);
        // Inside a sentence the path is part of what it says.
        return /\w/.test(whole.slice(0, at).replaceAll(location, ''))
          ? `\`${path}\``
          : '';
      })
      .replace(/^\s*(?:,|and|&|\+)\s+(?=[—–:-])/i, '')
      .replaceAll(/^[\s,;:—–-]+|[\s,;:—–-]+$/g, '')
      .trim();
  }
  while (lines[0]) {
    const site = lines[0].replace(/^\s*(?:location|files?)\s*:\s*/i, '');
    if (!onlyLocations(site)) {
      break;
    }
    for (const match of site.matchAll(location)) {
      paths.add(match[1]);
    }
    lines.shift();
  }
  const [title = 'Review finding'] =
    heading.match(/^(?:`[^`]*`|[^`.!?]|[.!?](?!\s|$))*[.!?]?/) ?? [];
  const rest = heading.slice(title.length).trim();
  return {
    paths: [...paths],
    title: title || 'Review finding',
    body: [rest, ...lines].join('\n').trim(),
  };
}

/** @param {any} item - Structured decision, when available
 * @param {string} text - Original report
 * @returns {{ paths: string[]; path: string; title: string; body: string }} The parsed finding with normalized source locations.
 */
function describe(item, text) {
  const site = item?.location;
  const parsed = item?.class
    ? {
        paths: [],
        title:
          sentence(item.class.replaceAll('-', ' ')) +
          (site?.symbol ? ` in ${site.symbol}` : ''),
        body: '',
      }
    : parseFinding(text);
  const paths = site ? [`${site.file}:${site.line}`] : parsed.paths;
  return { ...parsed, paths, path: paths[0] };
}

/** Link a repository-relative range to the reviewed version.
 * @param {string} path - Display location
 * @param {string} [root] - Repository commit prefix
 * @param {string} [sha] - Reviewed commit
 * @returns {string | undefined} A link to the referenced file and lines at the reviewed revision, if available.
 */
export function findingUrl(path, root, sha) {
  const match = /^(.+):(\d+)(?:[-–−](\d+))?$/.exec(path);
  if (!match || !root || !sha || !/^https?:\/\/.+\/commits?\/$/.test(root)) {
    return;
  }
  const [, file, start, end] = match;
  const segments = file.split('/');
  if (
    segments.some(segment => !segment || segment === '..' || segment === '.')
  ) {
    return;
  }
  const bitbucket = root.endsWith('/commits/');
  const base = root.replace(/commits?\/$/, bitbucket ? 'src/' : 'blob/');
  const range = end
    ? `-${root.endsWith('/-/commit/') || bitbucket ? '' : 'L'}${end}`
    : '';
  return `${base}${encodeURIComponent(sha)}/${segments.map(encodeURIComponent).join('/')}#${bitbucket ? 'lines-' : 'L'}${start}${range}`;
}

/**
 * @param {string} text - Strict report
 * @returns {string} The first referenced path with its line number removed, if present.
 */
const fileOf = text => parseFinding(text).paths[0]?.replace(/:\d.*$/, '');

/** A blocker can come back with another line or id. The daemon records which
 * strict blockers recur. Structured ones match as in its `carried`, unless
 * their id names another finding of this round.
 * @param {any} round - Saved review
 * @param {any} next - Next valid round
 * @param {any} item - Structured finding
 * @param {string} text - Strict report
 * @returns {boolean | undefined} Whether the next review reports the same finding.
 */
function repeatedIn(round, next, item, text) {
  if (!item?.id) {
    const file = fileOf(text);
    return (
      next.blockers?.includes(text) ||
      next.recurring?.some((/** @type {string} */ id) => {
        const other = fileOf(next.blockers[Number(id.slice(1)) - 1]);
        return !file || !other || file === other;
      })
    );
  }
  const known = new Set(round.findings.map((/** @type {any} */ f) => f.id));
  return next.findings?.some(
    (/** @type {any} */ other) =>
      other.blocks &&
      (other.id === item.id ||
        (other.origin === 'previous-unfixed' &&
          !known.has(other.id) &&
          other.location.file === item.location.file &&
          (other.location.symbol === item.location.symbol ||
            other.class === item.class)))
  );
}

/** @param {any} round - Review
 * @param {boolean} blocker - Severity
 * @param {number} index - Position in severity group
 * @returns {{id: string, status: string, detail: string} | false | undefined} The recorded response to this blocker, false for a non-blocker, or undefined if unanswered.
 */
function responseFor(round, blocker, index) {
  return (
    blocker &&
    round.responses?.find(
      (/** @type {any} */ entry) => entry.id === `B${index + 1}`
    )
  );
}

/** @param {any} round - Saved review
 * @param {any} next - Next completed review
 * @param {{item:any,text:string,response:any}} row - Finding and fix report
 * @returns {boolean | undefined} Whether the finding was marked fixed and did not recur in the next review.
 */
const isFixed = (round, next, { item, text, response }) =>
  response?.status === 'fixed' && next && !repeatedIn(round, next, item, text);

/** @param {any} round - Saved review
 * @param {boolean} blocker - Severity
 * @param {number} index - Position in severity group
 * @returns {number} The combined finding index, with blockers first.
 */
const findingPosition = (round, blocker, index) =>
  blocker ? index : (round.blockers?.length ?? 0) + index;

/** @param {any} round - Saved review
 * @param {any} item - Structured finding
 * @param {string[]} links - Follow-ups of older rounds, in the order of their findings
 * @returns {string|undefined} The record it was filed as */
const followUpOf = (round, item, links) =>
  item && (round.filed?.[item.id] ?? links.shift());

/** Older rounds filed a follow-up for every non-blocker first, then for any
 * blocker accepted at triage. Keep their unmatched links at round level.
 * @param {any} round - Saved review
 * @param {any} [next] - Next completed review
 * @returns {{ rows: { text: any; response: any; followUp: string | undefined; status: string; paths: string[]; path: string; title: string; body: string; blocker: boolean; position: any; item: any }[]; links: any[] }} Findings ordered by severity and the associated follow-up links.
 */
export function findingRows(round, next) {
  const links = [...(round.followUpIds ?? [])];
  const rows = [];
  for (const blocker of [false, true]) {
    const items = round.findings?.filter(
      (/** @type {any} */ item) => item.blocks === blocker
    );
    const texts = (blocker ? round.blockers : round.minors) ?? [];
    const count = items?.length || texts.length;
    for (let index = 0; index < count; index++) {
      const item = items?.[index];
      const text = texts[index] ?? item?.suggestion ?? '';
      const response = responseFor(round, blocker, index);
      rows.push({
        blocker,
        position: findingPosition(round, blocker, index),
        item,
        ...describe(item, text),
        text,
        response,
        followUp: followUpOf(round, item, links),
        status: isFixed(round, next, { item, text, response })
          ? 'Fixed in next round'
          : 'Open',
      });
    }
  }
  return {
    rows: rows.toSorted((a, b) => Number(b.blocker) - Number(a.blocker)),
    links,
  };
}
