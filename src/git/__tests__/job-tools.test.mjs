import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { hasErrorCode } from '#core/errors.mjs';
import {
  accountView,
  assertJobTools,
  jobTools,
  projectJobTools,
  toolsMintable,
} from '#git/job-tools.mjs';

/** @import { GitAccountRecord, GitCheck } from '#git/types.d.ts' */

/**
 * An account of a host type and method, as the store keeps it.
 *
 * @param {Pick<GitAccountRecord, 'label' | 'hostType' | 'method'>} kind -
 * The label, host type and method
 * @param {Partial<GitCheck> | null} [check] - Its last test
 * @returns {GitAccountRecord} The account
 */
const account = (kind, check = null) =>
  /** @type {GitAccountRecord} */ ({
    id: `ga_${kind.label}`,
    host: kind.hostType === 'gitlab' ? 'gitlab.com' : 'github.com',
    secretRef: 'secret:1',
    lastCheck: check ? { status: 'ok', at: 1, detail: '', ...check } : null,
    ...kind,
  });

const app = account({ label: 'app', hostType: 'github', method: 'github-app' });
const lab = account({ label: 'lab', hostType: 'gitlab', method: 'token' });
const github = /** @type {const} */ ({
  host: 'github.com',
  path: 'acme/web',
  transport: 'https',
});

describe('gh/glab in jobs by account', () => {
  it('gives gh to a GitHub App and glab to a GitLab token or a tested sign-in', () => {
    assert.deepEqual(jobTools(app), { cli: 'gh', reason: null, fix: null });
    assert.deepEqual(jobTools(lab), { cli: 'glab', reason: null, fix: null });
    assert.deepEqual(
      jobTools(
        account(
          { label: 'labo', hostType: 'gitlab', method: 'oauth' },
          { scopes: ['api', 'read_user'] }
        )
      ),
      { cli: 'glab', reason: null, fix: null }
    );
    assert.ok(toolsMintable(app) && toolsMintable(lab));
  });

  it('asks for a test of a GitLab sign-in, whose default scopes lack api', () => {
    const untested = jobTools(
      account({ label: 'labo', hostType: 'gitlab', method: 'oauth' })
    );
    assert.equal(untested.cli, null);
    assert.equal(untested.fix, 'test');
    assert.match(
      untested.reason ?? '',
      /^labo is a GitLab sign-in, and no test has shown it has the api scope$/
    );
    const unread = jobTools(
      account(
        { label: 'labo', hostType: 'gitlab', method: 'oauth' },
        { status: 'fail', detail: 'unreachable' }
      )
    );
    assert.equal(
      unread.fix,
      'test',
      'a test that read no scopes is not enough'
    );
    const signedIn = jobTools(
      account(
        { label: 'labo', hostType: 'gitlab', method: 'oauth' },
        { scopes: ['read_user', 'write_repository'] }
      )
    );
    assert.equal(signedIn.cli, null);
    assert.equal(signedIn.fix, 'grant');
    assert.match(signedIn.reason ?? '', /without the api scope/);
  });

  it('says why every other kind gives neither', () => {
    const cases = [
      [{ hostType: 'github', method: 'token' }, /personal access token/],
      [{ hostType: 'github', method: 'oauth' }, /GitHub sign-in/],
      [{ hostType: 'gitlab', method: 'ssh' }, /SSH key, which reaches git/],
      [{ hostType: 'generic', method: 'ssh' }, /SSH key/],
      [{ hostType: 'generic', method: 'token' }, /plain git account/],
      [{ hostType: 'gitea', method: 'token' }, /Gitea or Forgejo/],
    ];
    for (const [kind, reason] of cases) {
      const found = jobTools(
        account(/** @type {any} */ ({ label: 'acct', ...kind }))
      );
      assert.equal(found.cli, null, JSON.stringify(kind));
      assert.equal(found.fix, 'connect');
      assert.match(found.reason ?? '', /^acct /);
      assert.match(found.reason ?? '', /** @type {RegExp} */ (reason));
    }
  });

  it("goes by the project's repository too", () => {
    assert.equal(projectJobTools({ account: app, repo: github }).cli, 'gh');
    const local = projectJobTools({ account: app, repo: null });
    assert.equal(local.cli, null);
    assert.equal(local.fix, null, 'no account would help');
    assert.match(local.reason ?? '', /no remote repository/);
    const none = projectJobTools({ account: null, repo: github });
    assert.equal(none.fix, 'connect');
    assert.match(
      none.reason ?? '',
      /no account is mapped, and github\.com has no default/
    );
    const elsewhere = projectJobTools({ account: lab, repo: github });
    assert.equal(elsewhere.cli, null);
    assert.equal(elsewhere.fix, 'connect');
    assert.match(
      elsewhere.reason ?? '',
      /^lab is an account on gitlab\.com, and the repository is on github\.com/
    );
    const key = account({ label: 'key', hostType: 'gitlab', method: 'ssh' });
    assert.match(
      projectJobTools({ account: key, repo: github }).reason ?? '',
      /^key is an SSH key/,
      'what the account is comes before where'
    );
    const port = projectJobTools({
      account: lab,
      repo: { host: 'gitlab.com:2222', path: 'g/r', transport: 'ssh' },
    });
    assert.equal(port.cli, 'glab', 'an SSH port is the same host');
  });

  it("goes by what the account's last test found", () => {
    const noApi = account(
      { label: 'lab', hostType: 'gitlab', method: 'token' },
      { scopes: ['read_api', 'write_repository'] }
    );
    assert.equal(jobTools(noApi).cli, null);
    assert.equal(jobTools(noApi).fix, 'grant');
    assert.match(jobTools(noApi).reason ?? '', /without the api scope/);
    const withApi = account(
      { label: 'lab', hostType: 'gitlab', method: 'token' },
      { scopes: ['api'] }
    );
    assert.equal(jobTools(withApi).cli, 'glab');
    const noPulls = account(
      { label: 'app', hostType: 'github', method: 'github-app' },
      { scopes: ['contents:write', 'metadata:read', 'pull_requests:read'] }
    );
    assert.match(jobTools(noPulls).reason ?? '', /Pull requests: read and/);
    const unknown = account(
      { label: 'lab', hostType: 'gitlab', method: 'token' },
      { status: 'fail', detail: 'unreachable' }
    );
    assert.equal(
      jobTools(unknown).cli,
      'glab',
      'a test that saw no scopes proves nothing'
    );
  });

  it('refuses with the reason, and shows the account without its secret', () => {
    assert.doesNotThrow(() => assertJobTools({ account: app, repo: github }));
    const pat = account({ label: 'pat', hostType: 'github', method: 'token' });
    assert.throws(
      () => assertJobTools({ account: pat, repo: github }),
      error =>
        hasErrorCode(error, 'E_INVALID') &&
        /GitHub App, or a GitLab token .*: pat is a personal access token/.test(
          /** @type {Error} */ (error).message
        )
    );
    assert.throws(
      () => assertJobTools({ account: null, repo: github }),
      /no account is mapped/
    );
    assert.throws(
      () => assertJobTools({ account: app, repo: null }),
      /no remote repository/
    );
    const view = accountView(pat);
    assert.equal('secretRef' in view, false);
    assert.equal(view.jobTools.cli, null);
  });
});
