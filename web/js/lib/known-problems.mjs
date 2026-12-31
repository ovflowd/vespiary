/** How the list may be ordered, the first one by default. */
export const SORTS = {
  newest: 'Newest',
  reported: 'Most reported',
  name: 'File name',
};

/** How long ago a problem may have been seen last. */
export const SEEN = { '': 'Any time', day: 'Past day', week: 'Past week' };

const DAY = 86_400_000;
const SPANS = { day: DAY, week: 7 * DAY };
const PATH = /^\S+\/\S+$/;

/** One known problem as the list shows it.
 * @typedef {object} Problem
 * @property {string} id - Its record
 * @property {string} file - Where the check failed
 * @property {string} symbol - What failed there
 * @property {string} name - The symbol, a long path cut to its end
 * @property {number} reports - How often it was reported
 * @property {number} seenAt - When last
 * @property {number} [createdAt] - When first
 */

/** The problems of one file.
 * @typedef {object} ProblemFile
 * @property {string} file - Its path
 * @property {string} name - Its last part
 * @property {string} folder - The rest
 * @property {Problem[]} problems - In the chosen order
 * @property {number} reports - Of all of them
 * @property {number} seenAt - The newest of them
 */

/** A test name is stored as a JSON string.
 * @param {string} symbol - As reported
 * @returns {string} Without the quotes */
const unquoted = symbol => {
  if (!symbol.startsWith('"')) {
    return symbol;
  }
  try {
    return String(JSON.parse(symbol));
  } catch {
    return symbol;
  }
};

/** @param {string} symbol - Function, test or path
 * @returns {string} A path of more than two parts as its last two */
const shortened = symbol => {
  const parts = PATH.test(symbol) ? symbol.split('/') : [];
  return parts.length > 2 ? `…/${parts.slice(-2).join('/')}` : symbol;
};

/** @param {any} item - Follow-up record
 * @returns {Problem} What the list needs of it */
export const problemOf = ({ id, finding, reports, seenAt, createdAt }) => {
  const { file, symbol } = finding.location;
  const full = unquoted(symbol ?? '');
  const name = shortened(full) || file.slice(file.lastIndexOf('/') + 1);
  return { id, file, symbol: full, name, reports, seenAt, createdAt };
};

/** @typedef {{name:string,reports:number,seenAt:number}} Ranked */

/** @param {Ranked} a - One
 * @param {Ranked} b - Another
 * @returns {number} The one seen last comes first */
const newestFirst = (a, b) => b.seenAt - a.seenAt;

/** @param {Ranked} a - One
 * @param {Ranked} b - Another
 * @returns {number} The one reported most comes first */
const mostReported = (a, b) => b.reports - a.reports || newestFirst(a, b);

/** @param {Ranked} a - One
 * @param {Ranked} b - Another
 * @returns {number} By name */
const byName = (a, b) => a.name.localeCompare(b.name);

/** @type {Record<keyof typeof SORTS,(a:Ranked,b:Ranked)=>number>} */
const ORDERS = {
  newest: newestFirst,
  reported: mostReported,
  name: byName,
};

/** @param {string} file - Path
 * @param {Problem[]} problems - All of that file, in order
 * @returns {ProblemFile} The group with its totals */
const fileOf = (file, problems) => {
  const cut = file.lastIndexOf('/');
  let reports = 0;
  let seenAt = 0;
  for (const problem of problems) {
    reports += problem.reports;
    seenAt = Math.max(seenAt, problem.seenAt);
  }
  return {
    file,
    name: file.slice(cut + 1),
    folder: file.slice(0, Math.max(cut, 0)),
    problems,
    reports,
    seenAt,
  };
};

/**
 * The matching problems by file, files and their problems in one order.
 * @param {Problem[]} problems - All of the project
 * @param {{search:string,seen:string,sort:string,now:number}} view - Filters and order
 * @returns {ProblemFile[]} One entry for each file that has a match
 */
export const problemFiles = (problems, { search, seen, sort, now }) => {
  const term = search.trim().toLowerCase();
  const span = SPANS[/** @type {keyof typeof SPANS} */ (seen)];
  const order = ORDERS[/** @type {keyof typeof SORTS} */ (sort)];
  const found = problems.filter(
    p =>
      `${p.file}#${p.symbol}`.toLowerCase().includes(term) &&
      (!span || now - p.seenAt <= span)
  );
  return Array.from(
    Map.groupBy(found.toSorted(order), p => p.file),
    group => fileOf(...group)
  ).toSorted(order);
};
