import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  pushCause,
  pushLine,
  pushNext,
  PUSH_CAUSES,
  readPush,
  savedText,
} from '../push-outcome.mjs';

/** @import { PushCause } from '../push-outcome.mjs' */

/** @type {[string, PushCause][]} */
const reasons = [
  ['git transport failed: certificate not trusted', 'certificate'],
  ['git.example.com did not answer: self-signed certificate', 'certificate'],
  [
    'git.example.com did not answer: unable to verify the first certificate',
    'certificate',
  ],
  ['git transport failed: authentication failed', 'login'],
  [
    'git transport failed: permission denied: Permission to o/r.git denied to bot.',
    'login',
  ],
  ['git credential expired or too close to expiry', 'login'],
  ['gh could not refresh the login on n1', 'login'],
  ['git transport failed: network error', 'network'],
  ['git transport failed: network error: Internal Server Error', 'network'],
  ['git.example.com did not answer', 'network'],
  [
    "git fetch failed: fatal: unable to access 'https://git.example.com/o/r.git/': Unexpected TLS EOF (missing close_notify)",
    'network',
  ],
  [
    "git fetch failed: fatal: unable to access 'https://git.example.com/o/r.git/': SSL certificate problem: self-signed certificate",
    'certificate',
  ],
  ['git transport failed: non-fast-forward', 'moved'],
  ['push refused: non-fast-forward', 'moved'],
  ['git transport failed: rejected (GH013)', 'rejected'],
  [
    'git transport failed: hook declined: GH006: Protected branch update failed.',
    'rejected',
  ],
  ['push refused: default remote branch', 'rejected'],
  ['push skipped: symbolic remote branch', 'rejected'],
  ['Pre-push hooks require a new isolated job', 'other'],
  // Git names no rule: a host key it does not know, a repository not found.
  ['git transport failed: rejected', 'other'],
  ['git transport failed: rejected Could not retain a recovery ref.', 'other'],
];

describe('why a branch was not pushed', () => {
  for (const [reason, cause] of reasons) {
    it(`sorts "${reason}" as ${cause}`, () => {
      assert.equal(pushCause(reason), cause);
    });
  }

  it("goes by Git's own word, not by what the host wrote after it", () => {
    assert.equal(
      pushCause(
        'git transport failed: rejected: connection to the certificate service timed out'
      ),
      'rejected'
    );
  });

  it('does not go by the name of a branch', () => {
    for (const name of [
      'fix/certificate-rotation',
      'feature/authentication',
      'fix/self-signed-certs',
      'rejected-orders',
    ]) {
      const reason = `cannot verify branch protection for ${name}`;
      assert.equal(pushCause(`${reason}: HTTP 503`), 'network');
      assert.equal(pushCause(`${reason}: HTTP 401`), 'login');
      assert.equal(
        pushCause(`${reason}: the Git host limits requests`),
        'network'
      );
    }
  });

  it('blames no rule when Git gave no reason for a refusal', () => {
    const text = savedText({
      node: 'n1',
      reason: 'git transport failed: rejected',
    });
    assert.doesNotMatch(text, /rule/);
    assert.match(
      text,
      /rejected\. Fix the cause, then use Push again on the job's page \(CLI: vespiary jobs push\)\.$/
    );
    assert.equal(readPush({ pushError: text })?.label, '');
  });

  it('gives each cause a step of its own', () => {
    assert.match(pushNext('certificate'), /trust store.*docs\/git-hosts\.md/);
    assert.doesNotMatch(pushNext('certificate'), /sign in/i);
    assert.match(pushNext('login'), /^Sign in to the Git host again/);
    assert.equal(
      pushNext('network'),
      "Once the Git host answers, use Push again on the job's page (CLI: vespiary jobs push)."
    );
    assert.equal(
      pushNext('network', true),
      'Once the Git host answers, run the job again: a satellite cannot push saved work later.'
    );
    assert.match(pushNext('moved'), /Run the job again/);
    // Such a rule can be what keeps a secret or a workflow file out.
    assert.match(pushNext('rejected'), /^Read the reason and fix the work/);
    const steps = Object.keys(PUSH_CAUSES).map(cause =>
      pushNext(/** @type {PushCause} */ (cause))
    );
    assert.equal(new Set(steps).size, steps.length);
  });
});

describe('what a job says about its branch', () => {
  it('reads back the node, the reason and the step of each cause', () => {
    for (const elsewhere of [false, true]) {
      for (const [reason, cause] of reasons) {
        const text = savedText({ node: 'big box', reason, elsewhere });
        assert.deepEqual(readPush({ pushError: text }), {
          cause,
          label: PUSH_CAUSES[cause],
          node: 'big box',
          reason: `${reason.replace(/\.$/, '')}.`,
          next: pushNext(cause, elsewhere),
        });
      }
    }
  });

  it('makes one sentence of what Git said in several lines', () => {
    const text = savedText({
      node: 'n1',
      reason: 'git transport failed: rejected: first line.\nsecond line',
    });
    assert.equal(
      readPush({ pushError: text })?.reason,
      'git transport failed: rejected: first line. second line.'
    );
  });

  it('reads the text of releases up to 0.3.0-rc.7 without repeating their advice as the reason', () => {
    const push = readPush({
      pushError:
        'The work is saved on node n1 but not pushed: git transport failed: network error. Sign in to the Git host again if the login stopped working, then retry the push.',
    });
    assert.equal(push?.cause, 'network');
    assert.equal(push?.node, 'n1');
    assert.equal(push?.reason, 'git transport failed: network error.');
    assert.equal(push?.next, pushNext('network'));
  });

  it('sends nobody to Git on a node, also for a text of an earlier release', () => {
    const steps = Object.keys(PUSH_CAUSES).flatMap(cause => [
      pushNext(/** @type {PushCause} */ (cause)),
      pushNext(/** @type {PushCause} */ (cause), true),
    ]);
    const earlier = readPush({
      pushError:
        'The work is saved on node n2 but not pushed: git.example.com did not answer. Sign in to the Git host again if the login stopped working, then push the branch from that node.',
    });
    assert.equal(earlier?.next, pushNext('network', true));
    for (const step of [...steps, earlier?.next ?? '']) {
      assert.doesNotMatch(
        step,
        /push the branch|from that node|retry the push/
      );
      assert.doesNotMatch(step, /\bgit (?:push|-C)\b/);
    }
    for (const cause of ['certificate', 'login', 'network', 'other']) {
      const step = pushNext(/** @type {PushCause} */ (cause));
      assert.match(
        step,
        /Push again on the job's page \(CLI: vespiary jobs push\)/
      );
      assert.match(
        pushNext(/** @type {PushCause} */ (cause), true),
        /run the job again: a satellite cannot push saved work later/
      );
    }
  });

  it('claims no saved work for a text that names no node', () => {
    const push = readPush({
      pushError: 'Detached HEAD has uncommitted changes',
    });
    assert.deepEqual(push, {
      cause: 'other',
      label: '',
      node: null,
      reason: 'Detached HEAD has uncommitted changes',
      next: '',
    });
    assert.equal(pushLine(/** @type {any} */ (push)), 'Not pushed');
  });

  it('tells a project that keeps its branches from a failure', () => {
    const push = readPush({ pushError: null, pushSkipped: 'project-disabled' });
    assert.equal(push?.cause, 'local');
    assert.match(push?.next ?? '', /project's settings/);
    assert.equal(readPush({ pushError: null, pushSkipped: null }), null);
    assert.equal(readPush({}), null);
  });

  it('says in one line why and where', () => {
    const push = readPush({
      pushError: savedText({
        node: 'n1',
        reason: 'git transport failed: certificate not trusted',
      }),
    });
    assert.equal(
      pushLine(/** @type {any} */ (push)),
      'Not pushed: certificate not trusted. Work saved on node n1'
    );
  });
});
