/**
 * @param {any} round - Review attempt
 * @returns {boolean} Whether the round recorded a reviewed commit.
 */
const validReview = round => Boolean(round.reviewedSha);

/** @param {any[]} history - Attempts
 * @param {number} index - History position
 * @param {any} [reviewed] - Linked job
 * @returns {number} The recorded round number, or the number derived from completed reviews.
 */
export function reviewNumber(history, index, reviewed) {
  return (
    history[index].round ??
    reviewed?.round ??
    history.slice(0, index).filter(validReview).length + 1
  );
}

/** Name an attempt by the round it belongs to. A failed one is repeated.
 * @param {any[]} history - Attempts
 * @param {number} index - History position
 * @returns {string} The display label, including a failed-attempt marker when applicable.
 */
export const roundLabel = (history, index) =>
  `Round ${reviewNumber(history, index)}${validReview(history[index]) ? '' : ', failed attempt'}`;

/** @param {any} round - Review attempt
 * @param {number} position - Finding index
 * @returns {string} The stable key that associates the finding with follow-up work.
 */
export const findingKey = (round, position) => `${round.reviewId}:${position}`;

/** @param {any} job - Work item
 * @param {number} index - History position
 * @param {number} position - Finding index
 * @returns {"Open" | "Follow-up filed" | "Fixed" | "Downgraded"} The finding status shown in the review timeline.
 */
export function findingStatus(job, index, position) {
  const round = job.autopilot.history[index];
  if (
    job.followUps?.some(
      (/** @type {any} */ r) => r.findingKey === findingKey(round, position)
    )
  ) {
    return 'Follow-up filed';
  }
  if (position >= round.blockers.length) {
    return 'Open';
  }
  const id = `B${position + 1}`;
  const response = round.responses?.find((/** @type {any} */ r) => r.id === id);
  if (response?.status === 'fixed') {
    return 'Fixed';
  }
  const ruling = job.autopilot.history
    .slice(index + 1)
    .find(validReview)
    ?.rulings?.find((/** @type {any} */ r) => r.id === id);
  return ruling?.status === 'dismissed' ? 'Downgraded' : 'Open';
}
