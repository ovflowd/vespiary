/** @param {string} text - Stored verdict or phase */
export const sentence = text =>
  text.charAt(0).toUpperCase() + text.slice(1).toLowerCase();

/** @param {any} item - Structured decision, when available
 * @param {string} text - Original report */
function describe(item, text) {
  const site = item?.location;
  const path = site
    ? `${site.file}:${site.line}`
    : text.match(/[^\s]+:\d+\b/)?.[0];
  const summary = item?.class
    ? sentence(item.class.replaceAll('-', ' ')) +
      (site?.symbol ? ` in ${site.symbol}` : '')
    : text
        .replace(path ?? '', '')
        .trim()
        .split('\n')[0] || 'Review finding';
  return {
    path,
    title: summary.length > 100 ? `${summary.slice(0, 99)}…` : summary,
  };
}

/** @param {any} next - Next valid round
 * @param {any} item - Structured finding
 * @param {string} text - Strict report */
function repeatedIn(next, item, text) {
  return item?.id
    ? next?.findings?.some(
        (/** @type {any} */ other) => other.id === item.id && other.blocks
      )
    : next?.blockers?.includes(text);
}

/** @param {any} round - Review
 * @param {boolean} blocker - Severity
 * @param {number} index - Position in severity group */
function responseFor(round, blocker, index) {
  return (
    blocker &&
    round.responses?.find(
      (/** @type {any} */ entry) => entry.id === `B${index + 1}`
    )
  );
}

/** @param {any} response - Fix report
 * @param {any} next - Next completed review
 * @param {any} item - Structured decision
 * @param {string} text - Strict report */
function findingStatus(response, next, item, text) {
  const fixed =
    response?.status === 'fixed' && next && !repeatedIn(next, item, text);
  return fixed ? 'Fixed in next round' : 'Open';
}

/** @param {any} round - Saved review
 * @param {boolean} blocker - Severity
 * @param {number} index - Position in severity group */
const findingPosition = (round, blocker, index) =>
  blocker ? index : (round.blockers?.length ?? 0) + index;

/** Follow-ups are filed for non-blockers first, then for any blockers
 * accepted at triage. Keep unmatched links at round level for old reports.
 * @param {any} round - Saved review
 * @param {any} [next] - Next completed review */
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
        followUp: item ? links.shift() : undefined,
        status: findingStatus(response, next, item, text),
      });
    }
  }
  return {
    rows: rows.toSorted((a, b) => Number(b.blocker) - Number(a.blocker)),
    links,
  };
}
