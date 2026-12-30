import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createUpgradedServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { control } from '../control.mjs';
import {
  ADA,
  WAITS,
  ASKS,
  queued,
  passes,
  entry,
  main,
  open,
  approve,
  choose,
  LAND,
  github,
} from './landing-rights-lab.mjs';

for (const driver of DRIVERS) {
  describe(`Checks behind a standing approval (${driver})`, () => {
    for (const requiredChecks of [[], ['test']]) {
      it(`requires a host rule for automatic landing with ${JSON.stringify(requiredChecks)}`, async () => {
        await using t = await createUpgradedServices({ driver });
        const repo = await queued(t, ['one'], {
          approvalMode: 'automatic',
          requiredChecks,
        });
        const { answer } = await github(repo);
        answer.checks = [];
        const before = await main(repo);
        await passes(repo);
        const stopped = await entry(repo);
        assert.equal(stopped.state, 'needs decision');
        assert.match(String(stopped.reason), /names no required check/);
        const after = await main(repo);
        assert.equal(after, before);
      });
    }

    it('asks a person where the host is not GitHub', async () => {
      await using t = await createUpgradedServices({ driver });
      const repo = await queued(t);
      delete repo.ctx.requiredChecks;
      const before = await main(repo);
      await passes(repo);
      const stopped = await entry(repo);
      assert.equal(stopped.state, 'needs decision');
      assert.match(String(stopped.reason), ASKS);
      assert.match(String(stopped.reason), /GitHub repository/);
      const asked = await open(repo);
      assert.equal(asked, 1);
      const after = await main(repo);
      assert.equal(after, before);
      await approve(repo, ADA);
      await passes(repo);
      const done = await entry(repo);
      assert.equal(done.state, 'landed');
    });

    for (const [what, change, why] of /** @type {const} */ ([
      [
        'the branch is not protected',
        { status: 404 },
        /main.*names no required check.*waitForRequiredCI/,
      ],
      ['the rule names no check', { checks: [] }, /names no required check/],
      ['a check failed', { conclusion: 'failure' }, /Required CI failed/],
    ])) {
      it(`asks a person when ${what}`, async () => {
        await using t = await createUpgradedServices({ driver });
        const repo = await queued(t);
        const { answer } = await github(repo);
        const passing = { ...answer };
        Object.assign(answer, change);
        const before = await main(repo);
        await passes(repo);
        const stopped = await entry(repo);
        assert.equal(stopped.state, 'needs decision');
        assert.match(String(stopped.reason), ASKS);
        assert.match(String(stopped.reason), why);
        const asked = await open(repo);
        assert.equal(asked, 1);
        // Once a person was asked, the answer is theirs.
        Object.assign(answer, passing);
        await passes(repo);
        const after = await main(repo);
        assert.equal(after, before);
      });
    }

    for (const approvalMode of /** @type {const} */ ([
      'standing',
      'automatic',
      'per-entry',
    ])) {
      for (const required of [true, false]) {
        it(`honors mandatory CI when classic checks are disabled (${approvalMode}, ${required ? 'passing ruleset' : 'no ruleset'})`, async () => {
          await using t = await createUpgradedServices({ driver });
          const repo = await queued(t, ['one'], {
            approvalMode,
            waitForRequiredCI: true,
          });
          const { answer, asked } = await github(repo);
          answer.status = 404;
          answer.message = 'Required status checks not enabled';
          if (required) {
            answer.rules.push({
              type: 'required_status_checks',
              parameters: {
                required_status_checks: [
                  { context: 'test', integration_id: 1 },
                ],
              },
            });
          }
          const before = await main(repo);
          await passes(repo);
          if (!required) {
            const stopped = await entry(repo);
            assert.match(String(stopped.reason), /main.*waitForRequiredCI/);
            const after = await main(repo);
            assert.equal(after, before);
            assert.deepEqual(asked(), []);
            return;
          }
          if (approvalMode === 'per-entry') {
            await approve(repo, ADA);
            await passes(repo);
          }
          const done = await entry(repo);
          assert.equal(done.state, 'landed');
          assert.equal(asked().at(-1), done.candidate);
        });
      }
    }

    it('fails work that stood aside once it is approved and mandatory CI is red', async () => {
      await using t = await createUpgradedServices({ driver });
      const repo = await queued(t, ['one', 'two'], {
        approvalMode: 'per-entry',
        waitForRequiredCI: true,
        requiredChecks: ['test'],
      });
      const { answer } = await github(repo);
      const before = await main(repo);
      await passes(repo);
      const waiting = await entry(repo);
      assert.equal(waiting.aside, true);
      assert.equal(waiting.state, 'needs decision');

      answer.conclusion = 'failure';
      await passes(repo, 4);
      const unread = await entry(repo);
      assert.equal(unread.state, 'needs decision');
      await approve(repo, ADA);
      await passes(repo, 4);
      const failed = await entry(repo);
      assert.equal(failed.state, 'failed');
      assert.match(String(failed.reason), /^Required CI failed/);
      const after = await main(repo);
      assert.equal(after, before);
    });

    it('asks after missing protection but keeps mandatory CI even for a person', async () => {
      await using t = await createUpgradedServices({ driver });
      const repo = await queued(t, ['one'], { waitForRequiredCI: true });
      const { answer } = await github(repo);
      answer.status = 404;
      const before = await main(repo);
      await passes(repo);
      const stopped = await entry(repo);
      assert.match(String(stopped.reason), /main.*waitForRequiredCI/);
      const requests = await open(repo);
      assert.equal(requests, 1);
      await approve(repo, ADA);
      await passes(repo);
      const after = await main(repo);
      assert.equal(after, before);
    });

    for (const [what, change, reason] of /** @type {const} */ ([
      ['has not reported', { conclusion: undefined }, WAITS],
      ['still runs', { conclusion: null }, WAITS],
      ['cannot be read for now', { status: 502 }, /HTTP 502/],
    ])) {
      for (const waitForRequiredCI of what === 'cannot be read for now'
        ? [false]
        : [false, true]) {
        it(`waits while a required check ${what}${waitForRequiredCI ? ' and every entry waits for them' : ''}`, async () => {
          await using t = await createUpgradedServices({ driver });
          const repo = await queued(t, ['one'], { waitForRequiredCI });
          const { answer, asked } = await github(repo);
          const passing = { ...answer };
          Object.assign(answer, change);
          const before = await main(repo);
          await passes(repo);
          const waiting = await entry(repo);
          assert.match(
            waiting.state,
            waitForRequiredCI ? /^checking$/ : /^needs decision$/
          );
          if (!waitForRequiredCI) {
            assert.match(String(waiting.reason), reason);
          }
          const requests = await open(repo);
          assert.equal(requests, 0);
          const held = await main(repo);
          assert.equal(held, before);
          Object.assign(answer, passing);
          if (!waitForRequiredCI) {
            await passes(repo, 1);
            const ready = await entry(repo);
            assert.equal(ready.state, 'landing');
            assert.equal(ready.reason, undefined);
          }
          await passes(repo);
          const done = await entry(repo);
          assert.equal(done.state, 'landed');
          const landed = await main(repo);
          assert.equal(landed, done.candidate);
          assert.equal(asked().at(-1), landed);
        });
      }
    }

    it('lets a person answer a request while the standing approval waits', async () => {
      await using t = await createUpgradedServices({ driver });
      const repo = await queued(t);
      const { ctx, p } = repo;
      await control(ctx, { action: 'revoke', id: p.id }, ADA, true);
      await passes(repo);
      repo.hooks.required = async () => false;
      await control(ctx, { action: 'grant', id: p.id }, ADA, true);
      await passes(repo);
      const waiting = await entry(repo);
      assert.match(String(waiting.reason), WAITS);
      await choose(repo, 'ada', LAND);
      await passes(repo);
      const done = await entry(repo);
      assert.equal(done.state, 'landed');
    });

    it('stops saying that it waits once the standing approval is revoked', async () => {
      await using t = await createUpgradedServices({ driver });
      const repo = await queued(t);
      repo.hooks.required = async () => false;
      await passes(repo);
      const waiting = await entry(repo);
      assert.match(String(waiting.reason), WAITS);
      await control(repo.ctx, { action: 'revoke', id: repo.p.id }, ADA, true);
      await passes(repo);
      const asked = await entry(repo);
      assert.equal(asked.reason, undefined);
      assert.ok(asked.decisionRef);
    });
  });
}
