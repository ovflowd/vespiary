import { hash } from 'node:crypto';

import { z } from 'zod';

import { RESULT_TEXT_MAX } from '#services/constants.mjs';
import { incompleteInspection, sha } from '#services/review/verdict.mjs';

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
export const finding = z.strictObject({
  id: z.string().regex(/^[a-f0-9]{64}$/),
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

/** Use the verification delta for managed fixes. A disputed, unchanged
 * checkout still needs inspection against the original branch base.
 * @param {Pick<import('#services/types.d.ts').Job,'metadata'|'createdBy'>} work - Reviewed job */
export function reviewBase(work) {
  const { fixCommit, commit, baseCommit, originalBase } = work.metadata;
  if (work.createdBy !== 'review-autopilot' || typeof fixCommit !== 'string') {
    return baseCommit;
  }
  return fixCommit !== commit ? fixCommit : (originalBase ?? baseCommit);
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

export const inspectionInstructions =
  'Include inspected: {sha, files, checks}. Use the full reviewed head SHA, distinct repo-relative changed paths actually opened (at least half, rounded up), and one or more {command, result} entries describing actual checks. For compact evidence, files may instead list zero-based indices of opened paths in git diff --no-ext-diff --no-textconv --name-only -z BASE HEAD -- order. If unavailable, mark incomplete.';

/** Compare the report with paths collected before launching the reviewer.
 * @param {z.infer<typeof inspection>} inspected - Reported inspection
 * @param {unknown} head - Pinned commit
 * @param {unknown} paths - Executor diff */
export function inspectedDiff(inspected, head, paths) {
  if (inspected.sha !== head || !Array.isArray(paths)) {
    return false;
  }
  const changed = new Set(paths);
  /** @type {(string|number)[]} */
  const files = inspected.files;
  return (
    new Set(files).size === files.length &&
    files.length * 2 >= changed.size &&
    files.every(file =>
      typeof file === 'number' ? file < changed.size : changed.has(file)
    )
  );
}

export const contract = z.strictObject({
  version: z.literal(1),
  head: sha,
  status: completionStatus,
  inspected: inspection,
  findings: z.array(finding).max(50),
});

/** @typedef {z.infer<typeof finding>} Finding */

/** Identify the same site even after the surrounding lines move.
 * @param {Pick<Finding,'location'|'class'>} item - Finding site */
export function fingerprint(item) {
  const { file, symbol } = item.location;
  return hash('sha256', JSON.stringify([file, symbol, item.class]));
}

/** Bound result text without letting a clipped structured report appear terminal.
 * @param {string} text - Full result */
export function boundResultText(text) {
  if (text.length <= RESULT_TEXT_MAX) {
    return text;
  }
  const clipped = '\n[Structured report exceeded the result limit.]';
  if (/^```vespiary-(?:review|triage)\r?$/m.test(text)) {
    return text.slice(0, RESULT_TEXT_MAX - clipped.length) + clipped;
  }
  return text.slice(0, RESULT_TEXT_MAX);
}

/** Parse one terminal tagged block and ignore any quoted examples in the report.
 * @param {string} report - Reviewer output
 * @param {string} tag - Fence language */
export function readBlock(report, tag) {
  if (Buffer.byteLength(report) > RESULT_TEXT_MAX) {
    return;
  }
  const lines = report.trimEnd().split(/\r?\n/);
  if (lines.pop() !== '```') {
    return;
  }
  const start = lines.lastIndexOf(`\`\`\`${tag}`);
  if (start < 0 || incompleteInspection(lines.slice(0, start).join('\n'))) {
    return;
  }
  const json = lines.slice(start + 1).join('\n');
  if (Buffer.byteLength(json) > blockBudget) {
    return;
  }
  try {
    return /** @type {unknown} */ (JSON.parse(json));
  } catch {
    return;
  }
}

/** Enforce the version, checkout and uniqueness before trusting findings.
 * @param {string} report - Reviewer output
 * @param {unknown} head - Expected commit
 * @param {unknown} paths - Executor diff */
export function parseFindings(report, head, paths) {
  const parsed = contract.safeParse(readBlock(report, 'vespiary-review'));
  if (
    !parsed.success ||
    parsed.data.status !== 'complete' ||
    parsed.data.head !== head ||
    !inspectedDiff(parsed.data.inspected, head, paths)
  ) {
    return;
  }
  const items = parsed.data.findings;
  const ids = items.map(fingerprint);
  if (
    new Set(ids).size === ids.length &&
    items.every((item, i) => item.id === ids[i])
  ) {
    return items;
  }
}

/** @param {unknown} head - Pinned commit */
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
    inspectionInstructions,
    reportBudget,
    'Set status to "incomplete" if you could not inspect the code or finish the review.',
    'Each finding has id, class, severity, origin, reachable, blocking, reproduction, location, suggestion.',
    'location has single-line file (repo-relative) and symbol, component (stable subsystem), and line (positive integer).',
    'id is lowercase hex SHA-256 of compact JSON.stringify([location.file, location.symbol, class]), UTF-8. Reuse the same symbol and component across rounds.',
    `class: ${classes.join(' | ')}. severity: ${severity.options.join(' | ')}.`,
    `reachable: ${reachability.options.join(' | ')}.`,
    'origin: previous-unfixed | introduced-by-fix | pre-existing-in-branch | out-of-scope.',
    'blocking is a JSON boolean. reproduction is exact steps or a test path (null if unavailable). suggestion is text.',
    'Use findings: [] only after a complete review with no findings.',
  ].join('\n');
