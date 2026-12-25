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

describe('gh/glab option in the project forms', () => {
  it('keeps job credentials disabled even with a legacy mapping', () => {
    for (const picked of [...accounts, null]) {
      const props = optionFor(picked);
      assert.equal(props.disabled, true);
      assert.equal(props.checked, false);
      assert.match(props.hint, /Only the daemon/);
    }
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

  it('marks legacy mappings as off', () => {
    assert.equal(JobToolsBadge({ tools: false, jobTools: app.jobTools }), null);
    for (const { jobTools } of accounts) {
      assert.equal(
        text(JobToolsBadge({ tools: true, jobTools })),
        'gh/glab off'
      );
    }
  });
});
