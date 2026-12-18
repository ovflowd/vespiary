import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { accountView } from '#git/job-tools.mjs';

import { CheckField } from '../../components/fields.mjs';

// The router reads the location when it loads.
globalThis.window = /** @type {any} */ ({
  location: { hash: '#/integrations/git?tab=projects' },
  addEventListener() {},
  history: { replaceState() {} },
});
const {
  accountFor,
  JobToolsBadge,
  JobToolsField,
  keepsJobTools,
  mappingDraft,
  toolsFor,
  withAccount,
} = await import('../git/job-tools.mjs');

/**
 * An account as GET /git shows it, with the daemon's own `jobTools`.
 *
 * @param {string} label - The label
 * @param {string} hostType - github, gitlab, gitea or generic
 * @param {string} method - github-app, token, oauth or ssh
 * @param {{ isDefault?: boolean, scopes?: string[], host?: string }} [extra]
 * - Whether it is its host's default, the scopes its last test found, and its
 * host when not the type's public one
 * @returns {any} The account
 */
const account = (label, hostType, method, extra = {}) =>
  accountView(
    /** @type {any} */ ({
      id: `ga_${label}`,
      label,
      host: extra.host ?? (hostType === 'gitlab' ? 'gitlab.com' : 'github.com'),
      hostType,
      method,
      isDefault: extra.isDefault ?? false,
      secretRef: null,
      lastCheck: extra.scopes
        ? { status: 'ok', at: 1, detail: '', scopes: extra.scopes }
        : null,
    })
  );

const app = account('app', 'github', 'github-app');
const lab = account('lab', 'gitlab', 'token');
const pat = account('pat', 'github', 'token', { isDefault: true });
const deploy = account('deploy', 'github', 'ssh');
const forge = account('forge', 'generic', 'token');
const accounts = [app, lab, pat, deploy, forge];
const app2 = account('app2', 'github', 'github-app');

/**
 * The text of a rendered tree, each link's `href` in brackets before it.
 *
 * @param {any} node - A node of the html tag's output
 * @returns {string} The raw text
 */
const raw = node => {
  if (node === null || node === undefined || typeof node === 'boolean') {
    return '';
  }

  if (Array.isArray(node)) {
    return node.map(raw).join('');
  }

  if (typeof node !== 'object') {
    return String(node);
  }

  const link = node.props?.href ? `[${node.props.href}] ` : '';

  return link + raw(node.props?.children);
};

/**
 * The text of a rendered tree with its white space collapsed.
 *
 * @param {any} node - A node of the html tag's output
 * @returns {string} The text
 */
const text = node => raw(node).replaceAll(/\s+/gu, ' ').trim();

const github = { host: 'github.com' };

/**
 * The CheckField the gh/glab option renders for an account on github.com,
 * and its props.
 *
 * @param {any} picked - The account, or null
 * @param {boolean} [checked] - Whether it is ticked
 * @returns {any} The CheckField's props
 */
const optionFor = (picked, checked = true) => {
  const field = /** @type {any} */ (
    JobToolsField({
      tools: toolsFor(picked, github),
      checked,
      onChange: () => {},
    })
  );
  assert.equal(field.type, CheckField);

  return field.props;
};

/**
 * A project row as GET /git lists it.
 *
 * @param {Record<string, unknown>} fields - What differs from an unmapped
 * github.com project with gh/glab off
 * @returns {any} The row
 */
const rowOf = fields => ({
  projectId: 'p_web',
  repo: github,
  mapped: false,
  accountId: null,
  accountFrom: null,
  profileId: null,
  profileFrom: null,
  tools: false,
  ...fields,
});

const CONNECT =
  /\. Connect a GitHub App or a GitLab token in \[#\/integrations\/git\] Integrations → Git\.$/;

describe('gh/glab option in the project forms', () => {
  it('offers gh for a GitHub App and glab for a GitLab token', () => {
    const gh = optionFor(app);
    assert.equal(gh.label, 'Give jobs gh');
    assert.equal(gh.disabled, undefined);
    assert.equal(gh.checked, true);
    assert.match(gh.hint, /minted for this repository and the job only/);
    const glab = /** @type {any} */ (
      JobToolsField({ tools: lab.jobTools, checked: false, onChange: () => {} })
    );
    assert.equal(glab.props.label, 'Give jobs glab');
    assert.equal(glab.props.checked, false);
    assert.match(glab.props.hint, /project access token/);
  });

  it('turns it off for every other account, with the reason and what to do', () => {
    const cases = [
      [pat, /^pat is a personal access token, .*/, CONNECT],
      [deploy, /^deploy is an SSH key, which reaches git only/, CONNECT],
      [forge, /^forge is a plain git account/, CONNECT],
      [
        account('app', 'github', 'github-app', {
          scopes: ['contents:write', 'metadata:read'],
        }),
        /^app's last test found it without the Pull requests: read and write permission\./,
        /\. Grant that, then test the account again in \[#\/integrations\/git\] Integrations → Git\.$/,
      ],
      [
        account('signin', 'gitlab', 'oauth', { host: 'github.com' }),
        /^signin is a GitLab sign-in, and no test has shown it has the api scope\./,
        /\. Test the account in \[#\/integrations\/git\] Integrations → Git\.$/,
      ],
      [
        null,
        /^No account is picked, and github\.com has no default account\./,
        CONNECT,
      ],
      [
        lab,
        /^lab is an account on gitlab\.com, and the repository is on github\.com\./,
        CONNECT,
      ],
    ];
    for (const [picked, reason, step] of cases) {
      const props = optionFor(picked);
      assert.equal(props.label, 'Give jobs gh or glab');
      assert.equal(props.disabled, true);
      assert.equal(props.checked, false, 'never shown ticked');
      const hint = text(props.hint);
      assert.match(hint, /** @type {RegExp} */ (reason));
      assert.match(hint, /** @type {RegExp} */ (step));
    }

    const local = /** @type {any} */ (
      JobToolsField({
        tools: toolsFor(app, null),
        checked: true,
        onChange() {},
      })
    );
    assert.equal(
      text(local.props.hint),
      'This project has no remote repository, so its jobs use no git account.',
      'no account would help, so no link'
    );
  });

  it('follows the account the project resolves to', () => {
    assert.equal(accountFor(accounts, github, 'ga_app'), app);
    assert.equal(accountFor(accounts, github, ''), pat, "the host's default");
    assert.equal(accountFor(accounts, { host: 'gitlab.com' }, ''), null);
    assert.equal(accountFor(accounts, null, ''), null);
    assert.equal(accountFor(accounts, github, 'ga_gone'), null);
    assert.equal(
      toolsFor(lab, { host: 'gitlab.com:2222' }).cli,
      'glab',
      'an SSH port is the same host'
    );
  });

  it('keeps the tick only while the CLI stays the same', () => {
    const gh = app.jobTools;
    const glab = lab.jobTools;
    assert.equal(keepsJobTools(true, gh, gh), true);
    assert.equal(keepsJobTools(true, gh, glab), false, 'glab can write more');
    assert.equal(keepsJobTools(true, gh, pat.jobTools), false);
    assert.equal(keepsJobTools(true, gh, toolsFor(null, github)), false);
    assert.equal(keepsJobTools(false, gh, gh), false, 'never ticks it');
  });

  it('starts the form with a stored tick only when the account honours it', () => {
    const own = mappingDraft(
      rowOf({
        mapped: true,
        accountId: 'ga_app',
        accountFrom: 'mapping',
        profileId: 'gp_bot',
        profileFrom: 'mapping',
        tools: true,
      }),
      accounts
    );
    assert.deepEqual(own, {
      account: 'ga_app',
      profile: 'gp_bot',
      tools: true,
    });
    const viaDefault = mappingDraft(
      rowOf({ accountId: 'ga_pat', accountFrom: 'host-default', tools: true }),
      accounts
    );
    assert.deepEqual(
      viaDefault,
      { account: '', profile: '', tools: false },
      "the host's default is a personal access token"
    );
  });

  it('clears the tick when the account picked changes what jobs get', () => {
    const context = { repo: github, accounts: [...accounts, app2] };
    const draft = { account: 'ga_app', profile: 'gp_bot', tools: true };
    assert.deepEqual(withAccount(draft, 'ga_app2', context), {
      account: 'ga_app2',
      profile: 'gp_bot',
      tools: true,
    });
    assert.equal(withAccount(draft, 'ga_pat', context).tools, false);
    assert.equal(withAccount(draft, '', context).tools, false, 'the default');
    assert.equal(withAccount(draft, 'ga_lab', context).tools, false);
    const unticked = { ...draft, tools: false };
    assert.equal(withAccount(unticked, 'ga_app2', context).tools, false);
  });

  it('shows the CLI a project gets, and the reason when its account cannot', () => {
    assert.equal(JobToolsBadge({ tools: false, jobTools: app.jobTools }), null);
    assert.equal(
      text(JobToolsBadge({ tools: true, jobTools: app.jobTools })),
      'gh'
    );
    assert.equal(
      text(JobToolsBadge({ tools: true, jobTools: lab.jobTools })),
      'glab'
    );
    const [badge, reason] = /** @type {any} */ (
      JobToolsBadge({ tools: true, jobTools: pat.jobTools })
    );
    assert.equal(text(badge), 'gh/glab off');
    assert.equal(badge.props.tone, 'warn');
    assert.equal(reason.props.class, 'muted small');
    assert.match(
      text(reason),
      /^pat is a personal access token/,
      'the reason is text, not only a tooltip'
    );
  });
});
