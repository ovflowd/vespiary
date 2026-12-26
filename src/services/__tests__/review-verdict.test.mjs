import assert from 'node:assert/strict';
import { it } from 'node:test';

import { fingerprint } from '#src/review/contract.mjs';
import { convergeReports } from '#test/review-reports.mjs';

import { parseReview } from '../job-model.mjs';
import { structuredVerdict } from '../review/reports.mjs';
import { parseVerdict } from '../review/verdict.mjs';

/** @import { Finding } from '#src/review/contract.mjs' */

const head = 'a'.repeat(40);
const next = 'b'.repeat(40);

const defect =
  '1. src/job.mjs:90 — crash\nRelease blocker: yes\nReproduction: open a job\nSuggested fix: check the value';
const note =
  '2. src/job.mjs:12 — naming\nRelease blocker: no\nReproduction: read line 12\nSuggested fix: rename';
const changes = `CHANGES REQUESTED\nReviewed commit: ${head}\n${defect}\n${note}`;

/** @param {string} report - Sample review
 * @returns {ReturnType<typeof parseVerdict>} */
const parse = report => parseVerdict(report, head, head);

it('reads legacy headers, explicit severity, Markdown and tables', () => {
  assert.equal(parse('APPROVED').verdict, 'APPROVED');
  assert.deepEqual(parse('BLOCKER src/x:2 crashes').blockers, [
    'BLOCKER src/x:2 crashes',
  ]);
  assert.deepEqual(parse(changes), {
    verdict: 'CHANGES REQUESTED',
    reviewedSha: head,
    blockers: [defect],
    minors: [note],
  });
  assert.equal(
    parse('APPROVED\n**Release blocker: yes**\nx:1 crash').blockers.length,
    1
  );
  assert.equal(parse(`CHANGES REQUESTED\n${note}`).verdict, 'APPROVED');
  const numbered =
    'BLOCKER src/x:2 crashes\nReproduction:\n1. Open a file\n2. Save it\nFix: lock first';
  assert.deepEqual(parse(numbered).blockers, [numbered]);
  const table = parse(`## CHANGES REQUESTED
| File | Release blocker | Reproduction | Fix |
| --- | --- | --- | --- |
| a:5 | **yes** | save | lock |
| b:7 | no | view | rename |`);
  assert.deepEqual(table.blockers, ['| a:5 | **yes** | save | lock |']);
  assert.deepEqual(table.minors, ['| b:7 | no | view | rename |']);
  assert.equal(parse('APPROVED\n| Release blocker | yes |').blockers.length, 1);
});

it('fails closed on refusals, ambiguous changes and conflicting commit evidence', () => {
  for (const text of [
    '',
    'Looks good',
    'BLOCKER',
    'APPROVED\nRelease blocker: maybe',
    'APPROVED\nReviewed commit: abc123',
    'APPROVED\nI did not inspect the code.',
    'CHANGES REQUESTED',
    'APPROVED\nNo code inspected',
    'APPROVED\nI cannot assist with this',
    `APPROVED\nReviewed commit: ${next}`,
  ]) {
    assert.equal(parse(text).verdict, 'review failed');
  }
  assert.equal(parseVerdict('APPROVED', head, next).reviewedSha, null);
});

it('requires blocker summaries to agree with the verdict and findings', () => {
  for (const report of [
    `APPROVED\nRelease blockers: 1\n${defect}`,
    `CHANGES REQUESTED\n## Blockers (2)\n${defect}`,
    `CHANGES REQUESTED\nBlocker count: 1\n${note}`,
    `CHANGES REQUESTED\nBlockers: none\n${defect}`,
    `APPROVED\nBlocker count: 1\nBlocker count: 0`,
    'APPROVED\nBlocker count:',
    'APPROVED\nSummary: one blocker',
    'APPROVED\nMinors: 0, Blockers: 1, Blockers: 0',
  ]) {
    assert.equal(parse(report).verdict, 'review failed', report);
  }
  for (const summary of [
    'Blocker count: 1',
    'Blockers: 1 (see below)',
    '1 blocker (see the finding and reproduction below)',
    'Summary: 1 blocker, 0 minors',
  ]) {
    assert.deepEqual(
      parse(`CHANGES REQUESTED\n${summary}\n${defect}`).blockers,
      [defect]
    );
  }
});

for (const [name, cases] of Object.entries({
  'rejects slash-separated blocker annotations that are not file paths': [
    'Summary: 0 minors (Blockers / 1 outstanding)',
    'Summary: 0 minors (Blockers/1 outstanding)',
    '0 minors (1 outstanding/Blocker)',
    '0 minors (Blockers/1)',
    '0 minors (Blockers/none)',
    '0 minors (Blockers/one outstanding)',
    'Summary: 0 minors (Blockers/open:1)',
    'Summary: 0 minors (Blockers/outstanding:2)',
    'Summary: 0 minors (Blockers/one)',
    'Summary: 0 minors (Blockers/still-open:1)',
    'Summary: 0 minors (Blockers/twenty-one)',
  ],
  'requires complete counts on both sides of summary slashes': [
    'Blockers: 0/1 resolved',
    'Blockers: 0/1',
    '0 / 0 blockers',
    '0 blockers /',
    '0 blockers / Minors:',
    'Summary: Blockers / Minors',
    'Summary: 0 minors (Blockers: 0/1 resolved)',
  ],
  'rejects outstanding blocker totals in annotated summaries': [
    'Summary: 0 minors (1 blocker remains: tests fail)',
    'Summary: 0 minors (1 blocker. Tests fail.)',
    '0 blockers (notes (2 release blockers still open))',
    '0 minors (1 blocker is unresolved)',
  ],
  'rejects incomplete or contradictory annotated blocker totals': [
    'Summary: 0 minors (1 blocker: tests fail)',
    'Summary: 0 blockers (Blockers:)',
    '0 blockers (notes (2 release blockers — broken build))',
    '0 minors (see below, Blocker:)',
    '0 minors (Release blockers)',
  ],
  'validates blocker counts inside annotations': [
    'Blockers: 0 (Blocker count: 1)',
    'Summary: 0 minors (1 blocker)',
    '0 blockers (see below, Release blockers = 2) (tests passed)',
    '0 minors (notes (1 blocker))',
  ],
  'rejects incomplete and contradictory combined counts': [
    'Blockers =',
    'Summary: Blockers:',
    'Blockers: / 0 minors',
    'Blockers - unknown (see below)',
    'Blocker count -',
    'Summary: 1 blocker / 0 minors',
    '0 minors/Release blockers = 1',
  ],
})) {
  it(name, () => {
    for (const body of cases) {
      const legacy = parse(`APPROVED\n${body}`);
      const pinned = structuredVerdict(
        `${body}\nVERDICT: APPROVED ${head}`,
        head,
        head
      );
      assert.equal(legacy.verdict, 'review failed', body);
      assert.equal(pinned.verdict, 'review failed', body);
    }
  });
}

it('distinguishes standalone blocker counts from prose in legacy and SHA-bound reviews', () => {
  for (const format of ['legacy', 'SHA-bound']) {
    /** @param {string} body - Report body
     * @returns {ReturnType<typeof parseVerdict>} */
    const approve = body =>
      format === 'legacy'
        ? parse(`APPROVED\n${body}`)
        : structuredVerdict(`${body}\nVERDICT: APPROVED ${head}`, head, head);

    for (const body of [
      '1 blocker (see below)',
      '**2 release blockers (see the findings and tests below)**',
      '1 blocker (see below), 0 minors',
      'Summary: 1 blocker (see validation (unit tests))',
      '1 blocker, 0 minors, see validation for details',
      'Summary: 1 blocker (see validation (unit tests)',
      '1 blocker (see below) (unit tests',
      '0 blockers (see below) (unit tests',
      '0 blockers (see below) (notes) (unit tests',
      'Blockers (0) (see below) (unit tests',
      '0 blockers (see below))',
      'Blockers: (1, see below) (unit tests passed)',
      'Summary: Release blockers = (unknown) (unit tests passed), 0 minors',
      'Blockers (unknown) (unit tests passed)',
    ]) {
      assert.equal(
        approve(body).verdict,
        'review failed',
        `${format}: ${body}`
      );
    }
    for (const body of [
      '0 blockers (see below)',
      'Reviewed src/blocker/index.mjs',
      'Reviewed files (src/blocker/index.mjs)',
      'Summary: 0 minors (blockers/tests/index.mjs)',
      'Summary: 0 minors (1 blocker open in R01 was fixed in R02)',
      'Summary: 0 minors (1 blocker was resolved before review.)',
      '0 blockers (Blocker count: 0) / 0 minors',
      'Blockers: 0 (unit tests passed)',
      'Blockers: (none) (unit tests passed)',
      'Summary: 0 blockers (all checks (including unit tests) passed)',
      'Blockers (0) (see below) (unit tests passed)',
      '1 blocker (see below) was resolved before this review.',
      '1 blocker was fixed and verified.',
    ]) {
      assert.equal(approve(body).verdict, 'APPROVED', `${format}: ${body}`);
    }
  }
});

for (const format of ['legacy', 'SHA-bound']) {
  it(`accepts extensionless file paths in ${format} review annotations`, () => {
    for (const body of [
      'Reviewed files (src/blocker/README)',
      'Reviewed files (src/blocker/README:10:2)',
      'Reviewed files (src/blocker/README and src/index.mjs)',
      'Summary: 0 minors (blockers/tests/Dockerfile:12)',
      'Reviewed files (blocker/entry-point, src/index.mjs)',
    ]) {
      const result =
        format === 'legacy'
          ? parse(`APPROVED\n${body}`)
          : structuredVerdict(`${body}\nVERDICT: APPROVED ${head}`, head, head);
      assert.equal(result.verdict, 'APPROVED', body);
    }
  });
}

it('rejects conditional headers, refusals and incomplete or contradictory findings', () => {
  for (const report of [
    'APPROVED if the tests pass',
    'APPROVED (pending checks)',
    "APPROVED\nI can't do this review.",
    'APPROVED\nI was unable to complete the review.',
    'APPROVED\nI have not reviewed the code.',
    'APPROVED\nI must decline this request.',
    'APPROVED\nCHANGES REQUESTED',
    `APPROVED\n1. Defect\nSeverity: HIGH\n${note}`,
    `APPROVED\n1. Defect — Release blocker: unclear\n${note}`,
    `APPROVED\n1. Defect\nRelease blocker: no or yes\n${note}`,
    `APPROVED\n1. Defect\nsrc/file:2\n${note}`,
    `APPROVED\n1. MINOR: naming\nRelease blocker: yes\n${note}`,
    'APPROVED\nRelease blocker: no',
    'APPROVED\n| File | Release blocker |\n| --- | --- |\n| x:1 | maybe |\n| y:2 | no |',
    `APPROVED\nReviewed commit: ${head}\n${note}\nReviewed SHA: ${next}`,
    `APPROVED\nReviewed commit: ${head}\n${note}\nCommit: ${next}`,
  ]) {
    assert.equal(parse(report).verdict, 'review failed', report);
  }
});

it('separates numbered findings from report headers, counts and reproductions', () => {
  const first =
    '1. Crash\nsrc/file:3\nRelease blocker: yes\nReproduction: foo || bar\nSuggested fix: guard';
  const second =
    '2. Naming\nsrc/other:10\nRelease blocker: no\nReproduction: read\nSuggested fix: rename';
  const result = parse(
    `BLOCKER\nReviewed commit: ${head}\n${first}\n${second}`
  );
  assert.deepEqual(result.blockers, [first]);
  assert.deepEqual(result.minors, [second]);
  const legacy = parse(`BLOCKER\nReviewed commit: ${head}\n1. src/x:2 crashes`);
  assert.deepEqual(legacy.blockers, ['1. src/x:2 crashes']);
  assert.equal(
    parse(`BLOCKER\nReviewed commit: ${head}`).verdict,
    'review failed'
  );
  assert.equal(
    parse(
      `APPROVED\n## Blocker findings\nBlocker count: 0\n## MINOR\n${second}`
    ).verdict,
    'APPROVED'
  );
});

it('distinguishes finding commit evidence from named historical references', () => {
  for (const evidence of [
    `Reviewed commit ${next}`,
    `Reviewed SHA: ${next}`,
    `(${next})`,
  ]) {
    const value = parse(
      `APPROVED\nReviewed commit: ${head}\n${note}\n${evidence}`
    );
    assert.equal(value.verdict, 'review failed', evidence);
  }
  const value = parse(
    `APPROVED\nReviewed commit: ${head} against ${next}\n${note}\nPrior commit: ${next}`
  );
  assert.equal(value.verdict, 'APPROVED');
});

it('does not turn a blocker section without findings into a writable fix', () => {
  const value = parse(`APPROVED\n## Blockers\nNone.\n## Minor\n${note}`);
  assert.deepEqual(value.blockers, []);
  assert.deepEqual(value.minors, [note]);
});

it('rejects unknown severity labels and absent review access', () => {
  for (const text of [
    "I don't have access to the repository.",
    'I have to decline the review.',
    'No review was carried out.',
    `[MAJOR] src/x:8 crash\n${note}`,
    `1. No severity specified\n${note}`,
    `1. Trouble\nRelease blocker: no\nSuggested fix:\n${note}`,
  ]) {
    assert.equal(parse(`APPROVED\n${text}`).verdict, 'review failed', text);
  }
});

it('distinguishes reviewer refusals from skipped tests and application failures', () => {
  for (const [prose, valid] of /** @type {const} */ ([
    ['I was unable to perform the review.', false],
    ['We declined to carry out the review.', false],
    ['I **could not** inspect the code.', false],
    ['I could not finish\n> the **review**.', false],
    [
      'I reviewed the entire diff. I did not perform live integration tests.',
      true,
    ],
    ['We could not verify the test results.', true],
    ['I did not review the test output.', true],
    ['I could not inspect the source.', false],
    ['I cannot review these changes.', false],
    ['Unable to inspect the code.', false],
    ['I could not inspect [the code](src).', false],
    ['We did not review [the source files][source].', false],
    ['The worker failed to read the file.', true],
    ['The daemon cannot access the checkout.', true],
    ['The worker was\nunable to inspect the source.', true],
    ['No source was inspected.', false],
    ['I approved without inspecting the code.', false],
    ['The UI closes without reviewing the code.', true],
  ])) {
    const body = valid
      ? `1. src/a.mjs:5 ${prose}\nRelease blocker: yes`
      : prose;
    const verdict = valid ? 'CHANGES REQUESTED' : 'APPROVED';
    for (const result of [
      parse(`${verdict}\n${body}`),
      structuredVerdict(`${body}\nVERDICT: ${verdict} ${head}`, head, head),
    ]) {
      assert.equal(result.verdict, valid ? verdict : 'review failed', prose);
      assert.deepEqual(result.blockers, valid ? [body] : [], prose);
    }
  }
});

it('approves complete converge reports with no findings and nothing else', () => {
  const row = { created_by: 'review-autopilot', reviewFiles: ['a'] };
  for (const { head: commit, text } of Object.values(convergeReports)) {
    assert.deepEqual(parseReview(row, text, commit, commit), {
      verdict: 'APPROVED',
      reviewedSha: commit,
      blockers: [],
      minors: [],
    });
    const failed = parseVerdict('', commit, commit);
    for (const [report, actual] of [
      [text.replace('"complete"', '"incomplete"'), commit],
      [text.replace(commit, head), commit],
      [text, head],
      [text.replace(/\n```\s*$/, ''), commit],
      [`I could not inspect the code.\n${text}`, commit],
    ]) {
      const result = parseReview(row, report, commit, actual);
      assert.ok('reviewFailure' in result && result.reviewFailure);
      assert.deepEqual(result, {
        ...failed,
        reviewFailure: result.reviewFailure,
      });
    }
  }
  const { head: commit, text } = convergeReports.approve;
  const location = {
    file: 'src/x.mjs',
    symbol: 'save',
    component: 'x',
    line: 2,
  };
  /** @type {Finding} */
  const item = {
    id: '',
    class: 'data-loss',
    severity: 'high',
    origin: 'introduced-by-fix',
    reachable: 'ordinary single-user flow',
    blocking: true,
    reproduction: 'tests/x.test.mjs',
    location,
    suggestion: 'Save first.',
  };
  item.id = fingerprint(item);
  const blocked = parseReview(
    row,
    text.replace('"findings":[]', `"findings":${JSON.stringify([item])}`),
    commit,
    commit
  );
  assert.equal(blocked.verdict, 'CHANGES REQUESTED');
  assert.equal(blocked.blockers.length, 1);
  const minor = parseReview(
    row,
    text.replace(
      '"findings":[]',
      `"findings":${JSON.stringify([{ ...item, blocking: false }])}`
    ),
    commit,
    commit
  );
  assert.equal(minor.verdict, 'APPROVED');
  assert.equal(minor.minors.length, 1);
  assert.equal(
    parseReview({ reviewFiles: ['a'] }, text, commit, commit).verdict,
    'review failed'
  );
});
