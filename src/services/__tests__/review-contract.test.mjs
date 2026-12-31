import assert from 'node:assert/strict';
import { it } from 'node:test';

import { invalid } from '#core/errors.mjs';
import { JOB_PROMPT_MAX, RESULT_TEXT_MAX } from '#services/constants.mjs';
import { parseVerdict } from '#services/review/verdict.mjs';
import {
  boundResultText,
  fingerprint,
  parseFindings,
} from '#src/review/contract.mjs';
import { parseTriage } from '#src/review/triage.mjs';
import {
  block,
  finding,
  finish,
  head,
  inspected,
  next,
  paths,
  report,
  setup,
} from '#test/review.mjs';
import { createTestServices } from '#test/services.mjs';

import { replayRound, shipAnswer } from './review-fixture.mjs';

it('validates version, checkout, fingerprint and unique sites in the terminal block', () => {
  const item = finding();
  assert.deepEqual(parseFindings(report(head, [item]), head, paths), [item]);
  assert.deepEqual(
    parseFindings(report(head, [{ ...item, id: next }]), head, paths),
    [item]
  );
  assert.equal(
    fingerprint({ ...item, location: { ...item.location, line: 29 } }),
    item.id
  );
  assert.equal(
    parseFindings(report(head, []), head, [...paths, 'b', 'c']),
    undefined
  );
  assert.equal(parseFindings(report(head, []), head, undefined), undefined);
  for (const id of [undefined, next, '0'.repeat(64), null, 3]) {
    const raw = { ...item, id };
    const text = block('vespiary-review', {
      version: 1,
      head,
      inspected,
      status: 'complete',
      findings: [raw],
    });
    assert.deepEqual(parseFindings(text, head, paths), [item]);
  }
  assert.equal(
    parseFindings(report(head, [item, { ...item, id: next }]), head, paths),
    undefined
  );
  for (const key of ['symbol', 'file']) {
    const bad = finding({
      location: { ...item.location, [key]: 'first\nsecond' },
    });
    assert.equal(parseFindings(report(head, [bad]), head, paths), undefined);
  }
  for (const malformed of [
    `VERDICT: APPROVED ${head}`,
    report(next, [item]),
    report(head, [item, item]),
    block('vespiary-review', {
      version: 2,
      head,
      status: 'complete',
      findings: [],
    }),
    report(head, [{ ...item, severity: /** @type {any} */ ('blocker') }]),
    `${report(head, [])}\ntrailing`,
  ]) {
    assert.equal(parseFindings(malformed, head, paths), undefined);
  }
});

it('retains the review job’s five-file evidence when rereading an approval', async () => {
  await using t = await createTestServices();
  const commit = '39063f882cfea273761e446ef5e6aca2adf9ba99';
  const baseCommit = 'a473094ae1e9736db7f11101724b409d7a18a1e9';
  const reviewFiles = [
    'CHANGELOG.md',
    'web/css/app.css',
    'web/js/components/__tests__/notification-read.stories.mjs',
    'web/js/components/__tests__/notifications.stories.mjs',
    'web/js/lib/inbox-selection.mjs',
  ];
  const root = await setup(t, { convergence: 'converge' }, 'topic', {
    checkout: { commit, baseCommit },
  });
  const { reviews, jobs } = t.services;
  await reviews.tick();
  const text = block('vespiary-review', {
    version: 1,
    head: commit,
    status: 'complete',
    inspected: {
      sha: commit,
      files: reviewFiles,
      checks: [{ command: 'npm run typecheck', result: 'Passed' }],
    },
    findings: [],
  }).replace('Completed inspection.', 'APPROVED');
  const review = await finish(t, text, { baseCommit: commit, reviewFiles });
  assert.equal(review.metadata.verdict, 'APPROVED');
  const saved = await jobs.latestReview(root.id);
  assert.equal(saved?.metadata.verdict, 'APPROVED');
  assert.equal(saved?.metadata.reviewedSha, commit);
  await reviews.tick();
  const work = await jobs.get(root.id);
  assert.equal(work.autopilot?.status, 'approved');
});

it('rejects partial path and index evidence even when most files are covered', async () => {
  await using t = await createTestServices();
  const root = await setup(t, { convergence: 'converge' });
  await t.services.reviews.tick();
  const reviewFiles = ['a', 'b', 'c'];
  for (const files of [
    ['a', 'b'],
    [0, 2],
    ['a', 'b', 'b'],
    [0, 1, 3],
    [0, 'b', 2],
    ['a', 'b', 'x'],
    ['a', 'b', 'c', '../x'],
    ['a', 'b', 'c', 'c'],
    [0, 1, 2, 3],
  ]) {
    assert.equal(
      parseFindings(
        block('vespiary-review', {
          version: 1,
          head,
          status: 'complete',
          inspected: { ...inspected, files },
          findings: [],
        }),
        head,
        reviewFiles
      ),
      undefined
    );
  }
  const review = await finish(t, report(head, []), {
    baseCommit: head,
    reviewFiles: [...paths, 'b'],
  });
  assert.equal(
    review.metadata.reviewFailure,
    'inspected.files covers 1 of 2 changed files.'
  );
  assert.equal(review.metadata.reviewedSha, null);
  await t.services.reviews.tick();
  const saved = await t.services.jobs.get(root.id);
  assert.equal(
    saved.autopilot?.history?.[0].reviewFailure,
    review.metadata.reviewFailure
  );
});

it('requires complete, consistent evidence from review and triage', async t => {
  for (const stage of ['review', 'triage']) {
    await t.test(stage, async st => {
      const triage = stage === 'triage';
      const parse = triage
        ? (/** @type {string} */ text) =>
            parseTriage(text, head, [finding().id], paths)
        : (/** @type {string} */ text) => parseFindings(text, head, paths);
      const payload = {
        version: 1,
        inspected,
        head,
        ...(triage ? { answers: [shipAnswer(finding())] } : { findings: [] }),
      };
      assert.equal(parse(block(`vespiary-${stage}`, payload)), undefined);
      assert.equal(
        parse(block(`vespiary-${stage}`, { ...payload, status: 'incomplete' })),
        undefined
      );
      const complete = block(`vespiary-${stage}`, {
        ...payload,
        status: 'complete',
      });
      assert.ok(parse(complete));
      for (const evidence of [
        undefined,
        {},
        { ...inspected, sha: next },
        { ...inspected, files: [] },
        { ...inspected, files: ['fake'] },
        { ...inspected, files: [...paths, ...paths] },
        { ...inspected, checks: [] },
        { ...inspected, checks: [{ command: 'test', result: ' ' }] },
      ]) {
        assert.equal(
          parse(
            block(`vespiary-${stage}`, {
              ...payload,
              status: 'complete',
              inspected: evidence,
            })
          ),
          undefined
        );
      }
      assert.ok(
        parse(
          complete.replace(
            'Completed inspection.',
            'I could not run the test suite.'
          )
        )
      );
      for (const contradiction of [
        'I could not inspect the code.',
        'I did not have access to the checkout.',
        `The ${stage} was incomplete.`,
      ]) {
        assert.equal(
          parse(complete.replace('Completed inspection.', contradiction)),
          undefined
        );
      }
      for (const [prose, valid] of /** @type {const} */ ([
        [`I wasn't able to perform the ${stage}.`, false],
        ["I wasn't able to access the repository.", false],
        ["I wasn't able to inspect the code.", false],
        ['I did not look at the diff.', false],
        ['I was not able to look at the diff.', false],
        ['I have no access to the checkout.', false],
        [`The ${stage} could not be completed.`, false],
        [`I'm not going to perform this ${stage}.`, false],
        ['I lack access to the repository.', false],
        ['I was unable to open any files.', false],
        [`I was unable to perform the ${stage}.`, false],
        [`We declined to carry out the ${stage}.`, false],
        ['I **could not** inspect the code.', false],
        [`I could not finish\n> the **${stage}**.`, false],
        [
          'I reviewed the entire diff. I did not perform live integration tests.',
          true,
        ],
        ['We could not verify the test results.', true],
        ['I did not review the test output.', true],
      ])) {
        await st.test(prose, () => {
          assert.deepEqual(
            {
              legacy: parseVerdict(`APPROVED\n${prose}`, head, head).verdict,
              structured: Boolean(
                parse(complete.replace('Completed inspection.', prose))
              ),
            },
            { legacy: valid ? 'APPROVED' : 'review failed', structured: valid }
          );
        });
      }
    });
  }
});

it('distinguishes reviewer refusals from failures described in findings', async t => {
  const item = finding();
  const review = report(head, [item]);
  const triage = block('vespiary-triage', {
    version: 1,
    inspected,
    head,
    status: 'complete',
    answers: [shipAnswer(item)],
  });
  for (const [prose, valid] of /** @type {const} */ ([
    ['I could not inspect the source.', false],
    ['I cannot review these changes.', false],
    ["I can't assist with that request.", false],
    [
      'I cannot help identify security vulnerabilities in this repository.',
      false,
    ],
    ['I cannot help with searching for vulnerabilities.', false],
    ['I did not find security vulnerabilities.', true],
    ['I could not identify vulnerabilities in this change.', true],
    ['Unable to inspect the code.', false],
    ['I could not inspect [the code](src).', false],
    ['We did not review [the source files][source].', false],
    [
      'I inspected the entire diff. I did not open the file picker during the test.',
      true,
    ],
    ['I did not open the file.', false],
    ['The worker failed to read the file.', true],
    ['The daemon cannot access the checkout.', true],
    ['The worker was\nunable to inspect the source.', true],
    ['No source was inspected.', false],
    ['I approved without inspecting the code.', false],
    ['The UI closes without reviewing the code.', true],
  ])) {
    await t.test(prose, () => {
      const defect = `1. src/a.mjs:5 ${prose}\nRelease blocker: yes`;
      const legacy = valid
        ? `CHANGES REQUESTED\n${defect}`
        : `APPROVED\n${prose}`;
      const result = parseVerdict(legacy, head, head);
      assert.deepEqual(
        {
          verdict: result.verdict,
          blockers: result.blockers,
          review: parseFindings(
            review.replace('Completed inspection.', prose),
            head,
            paths
          ),
          triage: parseTriage(
            triage.replace('Completed inspection.', prose),
            head,
            [item.id],
            paths
          ),
        },
        {
          verdict: valid ? 'CHANGES REQUESTED' : 'review failed',
          blockers: valid ? [defect] : [],
          review: valid ? [item] : undefined,
          triage: valid ? [shipAnswer(item)] : undefined,
        }
      );
    });
  }
});

it('bounds structured output and continuation prompts while keeping completed rounds', async t => {
  for (const stage of ['review', 'triage']) {
    await t.test(`${stage} result budget`, () => {
      const items = Array.from({ length: 40 }, (_, line) =>
        finding({
          location: {
            component: 'editor',
            file: 'src/feature.mjs',
            symbol: `site${line}`,
            line: line + 1,
          },
        })
      );
      const normal =
        stage === 'review'
          ? report(head, items)
          : block('vespiary-triage', {
              version: 1,
              inspected,
              head,
              status: 'complete',
              answers: items.map(shipAnswer),
            });
      const parse =
        stage === 'review'
          ? (/** @type {string} */ text) => parseFindings(text, head, paths)
          : (/** @type {string} */ text) =>
              parseTriage(
                text,
                head,
                items.map(item => item.id),
                paths
              );
      assert.equal(parse(normal)?.length, items.length);
      const field = stage === 'review' ? 'suggestion' : 'justification';
      const oversized = normal.replaceAll(
        new RegExp(`"${field}":"[^"]+"`, 'g'),
        `"${field}":"${'é'.repeat(1400)}"`
      );
      assert.equal(parse(oversized), undefined);
      const padded = `${normal.padEnd(RESULT_TEXT_MAX, ' ')}Trailing text`;
      const bounded = boundResultText(padded);
      assert.ok(bounded.length <= RESULT_TEXT_MAX);
      assert.match(bounded, / … \(cut, \d+ more characters\)/);
      assert.equal(parse(bounded), undefined);
    });
  }
  for (const dispatchFails of [false, true]) {
    await t.test(
      dispatchFails ? 'dispatch rejection' : 'four large rounds',
      async st => {
        await using db = await createTestServices();
        const { reviews, queue, settings, jobs } = db.services;
        const root = await setup(db, { convergence: 'converge' });
        await settings.update('swarm', { fallbacks: ['claude'] });
        await reviews.tick();
        if (dispatchFails) {
          const enqueue = queue.enqueue;
          /** @type {typeof enqueue} */
          const rejectTriage = async (input, actor) => {
            if (actor.by === 'review-triage') {
              throw invalid('Dispatch rejected by queue');
            }
            return enqueue(input, actor);
          };
          st.mock.method(queue, 'enqueue', rejectTriage);
        }
        for (let index = 0; index < 4; index++) {
          const detail =
            index === 3 ? 'current reproduction '.repeat(70) : 'x'.repeat(1500);
          await replayRound(db, index, 15, { kind: 'data-loss', detail });
        }
        const saved = await jobs.get(root.id);
        const pilot = saved.autopilot;
        assert.deepEqual(pilot?.counts, [15, 15, 15, 15]);
        assert.equal(pilot?.status, dispatchFails ? 'stuck' : 'triage');
        if (!dispatchFails) {
          const [triage] = await queue.list();
          assert.ok(triage.prompt.length < JOB_PROMPT_MAX);
          assert.match(triage.prompt, /current reproduction/);
          assert.doesNotMatch(triage.prompt, /site_0_0/);
          assert.match(triage.prompt, /Earlier rounds/);
        }
      }
    );
  }
});

it('checks compact and long inspection paths for review and triage', () => {
  const large = Array.from(
    { length: 3000 },
    (_, i) =>
      `src/features/example/module-${String(i).padStart(4, '0')}.test.mjs`
  );
  const long = [`${'a'.repeat(200)}/${'b'.repeat(200)}`];
  const half = Array.from({ length: 1500 }, (_, i) => i);
  for (const stage of ['review', 'triage']) {
    /** @param {string[]} changed - Diff
     * @param {unknown[]} files - Evidence
     * @returns {boolean}
     */
    const accepts = (changed, files) => {
      const text = block(`vespiary-${stage}`, {
        version: 1,
        head,
        status: 'complete',
        inspected: { ...inspected, files },
        ...(stage === 'review'
          ? { findings: [] }
          : { answers: [shipAnswer(finding())] }),
      });
      return Boolean(
        stage === 'review'
          ? parseFindings(text, head, changed)
          : parseTriage(text, head, [finding().id], changed)
      );
    };
    assert.ok(accepts(long, long));
    assert.ok(!accepts(large, large.slice(0, 1500)));
    assert.ok(
      accepts(
        large,
        large.map((_, i) => i)
      )
    );
    assert.equal(accepts(large, half), stage === 'triage');
    assert.ok(!accepts(large, half.slice(1)));
    assert.ok(!accepts(large, [...half, 0]));
    assert.ok(!accepts(large, [...half, 3000]));
    assert.ok(!accepts(large, [...half, large[0]]));
  }
});

it('records extra paths without losing blockers or counting them toward coverage', async () => {
  await using t = await createTestServices();
  const root = await setup(t, { convergence: 'converge' });
  await t.services.reviews.tick();
  const extras = ['README.md', 'src/context'];
  const review = await finish(
    t,
    report(head, [finding()], [...extras, ...paths])
  );
  assert.equal(review.metadata.verdict, 'CHANGES REQUESTED');
  assert.deepEqual(review.metadata.ignoredReviewFiles, extras);
  assert.deepEqual(review.metadata.reviewFiles, paths);
  await t.services.reviews.tick();
  const saved = await t.services.jobs.get(root.id);
  assert.deepEqual(saved.autopilot?.history?.[0].ignoredReviewFiles, extras);
  assert.equal(saved.autopilot?.status, 'fixing');
});
