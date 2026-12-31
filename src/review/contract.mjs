import { hash } from 'node:crypto';

import { z } from 'zod';

import { cutText } from '#core/text.mjs';
import { RESULT_TEXT_MAX } from '#services/constants.mjs';
import { incompleteInspection, sha } from '#services/review/verdict.mjs';

/** @import { Job } from '#services/types.d.ts' */

const blockBudget = RESULT_TEXT_MAX - 8192;
export const completionStatus = z.enum(['complete', 'incomplete']);
export const reportBudget = `Keep the entire report within ${RESULT_TEXT_MAX} UTF-8 bytes and the JSON within ${blockBudget} bytes. Use compact JSON and concise reproductions and suggestions so every finding or answer fits.`;

export const classes = /** @type {const} */ ([
  'access-control',
  'data-loss',
  'draft-loss',
  'stale-write',
  'lease-retry-race',
  'upgrade-break',
  'crash-wedge',
  'failing-check',
  'wrong-result',
  'decision-violation',
  'logic',
  'ux-polish',
  'docs',
  'test-gap',
  'other',
]);
export const severity = z.enum(['critical', 'high', 'medium', 'low']);
export const reachability = z.enum([
  'ordinary single-user flow',
  'multi-actor race',
  'admin-only',
  'theoretical',
]);
const field = z.string().trim().min(1).max(400);
const explanation = z.string().trim().min(1).max(2000);
const singleLine = field.regex(/^[^\r\n\u2028\u2029]+$/);
const inspectionPath = z
  .string()
  .min(1)
  .regex(/^[^\r\n\u2028\u2029]+$/)
  .refine(
    path =>
      !path.startsWith('/') &&
      !path.includes('\\') &&
      !path.split('/').some(part => ['', '.', '..'].includes(part))
  );
export const comparisonLimit = 4;
const run = z.strictObject({
  sha,
  exit: z.union([z.literal(0), z.literal(1), z.null()]),
  output: field,
});
const comparison = z.strictObject({
  command: singleLine,
  head: run,
  previous: run.nullable(),
  base: run.nullable(),
});

const reportedFinding = z.strictObject({
  // Older prompts requested an id. It never identifies a finding for us.
  id: z.unknown().optional(),
  class: z.enum(classes),
  severity,
  origin: z.enum([
    'previous-unfixed',
    'introduced-by-fix',
    'pre-existing-in-branch',
    'out-of-scope',
  ]),
  reachable: reachability,
  blocking: z.boolean(),
  comparison: comparison.optional(),
  reproduction: explanation
    .refine(value => !/^(?:none|n\/?a|unknown|todo)$/i.test(value))
    .nullable(),
  location: z.strictObject({
    file: singleLine.pipe(inspectionPath),
    symbol: singleLine,
    component: field,
    line: z.int().positive(),
  }),
  suggestion: explanation,
});

/** A fix can be the only approved round that reaches the queue. Review the
 * whole remaining change from the original target whenever it was recorded.
 * @param {Pick<Job,'metadata'|'createdBy'|'autopilot'|'projectId'>} work - Reviewed job
 * @param {Job} [root] - Trusted work root for pre-upgrade fixes
 * @returns {string | undefined}
 * The base commit to compare against, if available.
 */
export function reviewBase(work, root) {
  const { fixCommit, commit, baseCommit, originalBase } = work.metadata;
  if (work.createdBy !== 'review-autopilot') {
    return baseCommit;
  }
  if (
    root &&
    root.id === work.autopilot?.root &&
    root.projectId === work.projectId &&
    root.metadata.baseCommit
  ) {
    return root.metadata.baseCommit;
  }
  if (typeof fixCommit !== 'string') {
    return baseCommit;
  }
  if (originalBase) {
    return originalBase;
  }
  // Fixes queued before an upgrade name only the commit they continue.
  const { lastReviewed = fixCommit } = work.metadata;
  return lastReviewed && lastReviewed !== commit ? lastReviewed : baseCommit;
}

export const inspection = z.strictObject({
  sha,
  files: z.union([
    z.array(inspectionPath).min(1),
    z.array(z.int().nonnegative()).min(1),
  ]),
  checks: z
    .array(z.strictObject({ command: explanation, result: explanation }))
    .min(1),
});

/**
 * @param {string} recorded - Comparison base known when the job is queued
 * @returns {string} How to choose the comparison base at review time.
 */
export const reviewScope = recorded =>
  `Use the diff base specified in the checkout instructions when they provide one. Otherwise compare against ${recorded}.`;

/**
 * @param {boolean} triage - Independent blocker assessment
 * @returns {string} The report instructions for the chosen inspection scope.
 */
export const inspectionInstructions = triage =>
  `Include inspected: {sha, files, checks}. Use the full reviewed head SHA, distinct repo-relative changed paths actually opened (${triage ? 'at least half, rounded up' : 'open and list every changed file exactly once'}), and one or more {command, result} entries describing actual checks. For both paths and zero-based indices, use the same comparison base used to review the code. For indices, use the order from git diff --no-ext-diff --no-textconv --name-only -z BASE HEAD -- run at the repository root. If unavailable, mark incomplete.`;

/** Compare the report with the independently collected pinned diff.
 * @param {z.infer<typeof inspection>} inspected - Reported inspection
 * @param {unknown} head - Pinned commit
 * @param {unknown} paths - Changed paths from the executor or leader
 * @param {{triage?:boolean,ignored?:string[]}} [options] - Sampling or extra paths to record
 * @returns {string | undefined}
 * A rejection reason, or undefined when the inspection agrees.
 */
export function inspectionFailure(
  inspected,
  head,
  paths,
  { triage = false, ignored = [] } = {}
) {
  if (inspected.sha !== head) {
    return 'inspected.sha differs from the pinned head.';
  }
  if (paths === undefined) {
    return 'Could not verify changed paths. Update the executor node and retry the review.';
  }
  if (!Array.isArray(paths)) {
    return 'Executor reviewFiles must be an array.';
  }
  if (!paths.length) {
    return 'Executor reviewFiles is empty.';
  }
  if (paths.some(path => typeof path !== 'string' || !path)) {
    return 'Executor reviewFiles contains an invalid path.';
  }
  const changed = new Set(paths);
  if (changed.size !== paths.length) {
    return 'Executor reviewFiles contains duplicates.';
  }
  return coverageFailure(inspected.files, changed, triage, ignored);
}

/** @param {(string|number)[]} files - Distinct reported paths or indices
 * @param {Set<string>} changed - Verified diff
 * @param {boolean} triage - Require a sample of changed paths
 * @param {string[]} ignored - Extra paths recorded for a full review
 * @returns {string|undefined} Why the evidence is insufficient */
function coverageFailure(files, changed, triage, ignored) {
  if (new Set(files).size !== files.length) {
    return 'inspected.files contains duplicates.';
  }
  let covered = 0;
  for (const [i, file] of files.entries()) {
    if (typeof file === 'number' && file >= changed.size) {
      return `inspected.files[${i}] is an out-of-range index.`;
    }
    if (typeof file === 'string' && !changed.has(file)) {
      if (triage) {
        return `inspected.files[${i}] is outside the changed paths.`;
      }
      ignored.push(file);
      continue;
    }
    covered++;
  }
  if (covered < (triage ? Math.ceil(changed.size / 2) : changed.size)) {
    return `inspected.files covers ${covered} of ${changed.size} changed files.`;
  }
}

export const finding = reportedFinding.transform(item => ({
  ...item,
  id: fingerprint(item),
}));

export const contract = z.strictObject({
  version: z.literal(1),
  head: sha,
  status: completionStatus,
  inspected: inspection,
  findings: z.array(finding).max(50),
});

/** @typedef {z.infer<typeof finding>} Finding */

/** Identify the same site even after the surrounding lines move.
 * @param {Pick<z.infer<typeof reportedFinding>,'location'|'class'>} item - Finding site
 * @returns {string} The stable identifier used to match findings across rounds.
 */
export function fingerprint(item) {
  const { file, symbol } = item.location;
  return hash('sha256', JSON.stringify([file, symbol, item.class]));
}

/** Bound result text without letting a clipped structured report appear terminal.
 * @param {string} text - Full result
 * @returns {string}
 * Bounded text with an explicit marker for a clipped structured report.
 */
export function boundResultText(text) {
  if (text.length <= RESULT_TEXT_MAX) {
    return text;
  }
  const clipped = '\n[Structured report exceeded the result limit.]';
  if (/^```vespiary-(?:review|triage)\r?$/m.test(text)) {
    return cutText(text, RESULT_TEXT_MAX - clipped.length) + clipped;
  }
  return cutText(text, RESULT_TEXT_MAX);
}

export const malformedJson = 'Malformed JSON in terminal block.';

/** Parse one terminal tagged block and ignore any quoted examples in the report.
 * @param {string} report - Reviewer output
 * @param {string} tag - Fence language
 * @returns {{ reason: string;
 * value?: undefined;
 * } | { reason?: undefined;
 * value: unknown;
 * }} The decoded payload or a reason the terminal block was rejected.
 */
export function readBlock(report, tag) {
  if (Buffer.byteLength(report) > RESULT_TEXT_MAX) {
    return { reason: 'Report exceeds the UTF-8 byte limit.' };
  }
  const lines = report.trimEnd().split(/\r?\n/);
  if (lines.pop() !== '```') {
    return { reason: 'Report must end with a closing fence.' };
  }
  const start = lines.lastIndexOf(`\`\`\`${tag}`);
  if (start < 0) {
    return { reason: `Missing ${tag} opening fence.` };
  }
  if (incompleteInspection(lines.slice(0, start).join('\n'))) {
    return { reason: 'Report prose indicates incomplete inspection.' };
  }
  const json = lines.slice(start + 1).join('\n');
  if (Buffer.byteLength(json) > blockBudget) {
    return { reason: 'JSON block exceeds the UTF-8 byte limit.' };
  }
  try {
    return { value: /** @type {unknown} */ (JSON.parse(json)) };
  } catch {
    return { reason: malformedJson };
  }
}

/** @param {string} report - Reviewer output
 * @param {unknown} head - Expected commit
 * @param {unknown} paths - Changed paths from the executor or leader
 * @param {unknown} actual - Executor checkout
 * @returns {{reason: string, findings?: undefined, ignoredReviewFiles?: undefined} | {reason?: undefined,
 * findings: Finding[], ignoredReviewFiles?: string[]}}
 * Validated findings or a reason the report cannot be accepted.
 */
export function validateFindings(report, head, paths, actual) {
  if (!sha.safeParse(head).success) {
    return { reason: 'Invalid pinned head.' };
  }
  if (actual !== head) {
    return { reason: 'Executor baseCommit differs from the pinned head.' };
  }
  const block = readBlock(report, 'vespiary-review');
  if (block.reason) {
    return { reason: block.reason };
  }
  const parsed = contract.safeParse(block.value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    if (
      issue.code === 'invalid_union' &&
      issue.path.join('.') === 'inspected.files'
    ) {
      return {
        reason:
          'inspected.files must contain only repository-relative paths or only nonnegative integer indices.',
      };
    }
    const path = issue.path.join('.') || 'review block';
    return { reason: `Invalid ${path} (${issue.code}).` };
  }
  const { status, inspected, findings } = parsed.data;
  if (status !== 'complete') {
    return { reason: 'Review status is incomplete.' };
  }
  if (parsed.data.head !== head) {
    return { reason: 'Reported head differs from the pinned head.' };
  }
  /** @type {string[]} */
  const ignoredReviewFiles = [];
  const reason = inspectionFailure(inspected, head, paths, {
    ignored: ignoredReviewFiles,
  });
  if (reason) {
    return { reason };
  }
  if (findings.filter(item => item.comparison).length > comparisonLimit) {
    return { reason: 'Too many reproduction comparisons.' };
  }
  const ids = findings.map(item => item.id);
  if (new Set(ids).size !== ids.length) {
    return { reason: 'Duplicate finding fingerprints.' };
  }
  return ignoredReviewFiles.length
    ? { findings, ignoredReviewFiles }
    : { findings };
}

/** @param {string} report - Reviewer output
 * @param {unknown} head - Expected commit
 * @param {unknown} paths - Changed paths from the executor or leader
 * @returns {Finding[] | undefined}
 * Validated findings, or undefined for a rejected report.
 */
export function parseFindings(report, head, paths) {
  return validateFindings(report, head, paths, head).findings;
}

/**
 * @param {unknown} head - Pinned commit
 * @returns {string} The expected findings block with the pinned head filled in.
 */
export const findingsFormat = head =>
  [
    'Keep the human-readable report. End with a fenced vespiary-review JSON block with exactly these top-level keys:',
    JSON.stringify({
      version: 1,
      head,
      status: 'complete',
      inspected: { sha: head, files: [], checks: [] },
      findings: [],
    }),
    inspectionInstructions(false),
    reportBudget,
    'Set status to "incomplete" if you could not inspect the code or finish the review.',
    'Each finding has class, severity, origin, reachable, blocking, reproduction, location, suggestion.',
    'location has single-line file (repo-relative) and symbol, component (stable subsystem), and line (positive integer).',
    'Omit the id. Vespiary assigns it. Reuse the same symbol and component across rounds.',
    `class: ${classes.join(' | ')}. severity: ${severity.options.join(' | ')}.`,
    `reachable: ${reachability.options.join(' | ')}.`,
    'origin: previous-unfixed | introduced-by-fix | pre-existing-in-branch | out-of-scope.',
    'Use wrong-result for incorrect output and decision-violation for a contradiction of a recorded decision. Set blocking true for these in scope. Give expected and actual results or cite the decision.',
    'Use out-of-scope and blocking false for defects already on the target base and gaps in their test coverage. Pre-existing-in-branch means introduced on this branch before the current fix. Use test-gap for missing coverage alone. Report an actual regression under its own class.',
    'If a check fails that this change did not cause, report it with class failing-check, origin out-of-scope and blocking false.',
    'blocking is a JSON boolean. reproduction is exact steps or a test path (null if unavailable). suggestion is text.',
    'Use findings: [] only after a complete review with no findings.',
  ].join('\n');

/** @param {string} report - Original text
 * @param {string} tag - Expected fence language
 * @returns {string} Candidate for validation only */
const normalizeFence = (report, tag) =>
  report.replace(/^```json\r?$/m, `\`\`\`${tag}`).replace(/\}$/, '}\n```');

/** Allow a single fence correction only when the original evidence already
 * proves a complete review. No content inside or before the block may change.
 * @param {string} report - First response
 * @param {string} head - Pinned checkout
 * @param {string[]|undefined} paths - Executor diff
 * @returns {string|undefined} The only acceptable correction */
export function correctedFence(report, head, paths) {
  if (Buffer.byteLength(report) > RESULT_TEXT_MAX) {
    return;
  }
  const fixed = normalizeFence(report, 'vespiary-review');
  if (
    fixed !== report &&
    fixed.split(/^```vespiary-review\r?$/m).length === 2 &&
    parseFindings(fixed, head, paths)
  ) {
    return fixed;
  }
}

const listed = z.object({
  files: z.array(z.unknown()).min(1),
  checks: z.array(z.unknown()).min(1),
});

/** Distinguish a refusal from an incomplete inspection even when another
 * schema error was reported first. Neither gets a format repair.
 * @param {string} text - Failed report
 * @param {unknown} head - Work commit
 * @param {unknown} paths - Executor diff
 * @param {boolean} triage - Whether sampling is allowed
 * @returns {'declined'|'incomplete'|undefined} Why the same reviewer cannot
 * retry, undefined when in doubt */
export function reportProblem(text, head, paths, triage) {
  const tag = triage ? 'vespiary-triage' : 'vespiary-review';
  const fixed = normalizeFence(text, tag);
  const prose = fixed.split(/^```vespiary-(?:review|triage)\r?$/m)[0];
  if (incompleteInspection(prose)) {
    return 'declined';
  }
  const data = z
    .object({
      head: z.unknown().optional(),
      status: z.unknown().optional(),
      inspected: z.unknown().optional(),
    })
    .safeParse(readBlock(fixed, tag).value).data;
  if (data?.status === 'incomplete') {
    return 'incomplete';
  }
  if (data?.status !== 'complete' || data.head !== head) {
    return;
  }
  const evidence = listed.safeParse(data.inspected).data;
  if (!evidence) {
    return 'declined';
  }
  const changed = Array.isArray(paths) ? paths.length : 0;
  if (evidence.files.length < (triage ? Math.ceil(changed / 2) : changed)) {
    return 'incomplete';
  }
}
