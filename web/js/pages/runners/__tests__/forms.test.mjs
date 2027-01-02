import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { parseCredential } from '#runners/github/options.mjs';
import {
  kindOptions,
  kindSummary,
  RUNNER_KIND_IDS,
  RUNNER_KINDS,
} from '#runners/kinds.mjs';

import { stubWindow } from '../../../__tests__/window.mjs';
import { ActionButton } from '../../../components/buttons/action-button.mjs';
import { FormError } from '../../../components/ui/form-error.mjs';
import { fieldErrors } from '../../../lib/api.mjs';

// The router reads the location when it loads.
stubWindow('#/integrations/runners');
const { authState } = await import('../../../lib/session.mjs');
// The cards are an owner's: nobody else gets Configure and Remove.
authState.value = /** @type {any} */ ({ user: { rights: { admin: true } } });
const { SourceInputs } = await import('../kinds/github-credential.mjs');
const { kindView, unknownKind } = await import('../kinds/index.mjs');
const { addBody, changeBody, poolNodes, restartText, savePool } =
  await import('../pool-draft.mjs');
const { PoolCard } = await import('../pool-card.mjs');

/** @import { RunnerKind } from '../types.d.ts' */

/**
 * A form's values for a new pool of a kind, as the form starts them, with
 * changes on top.
 *
 * @param {string} kind - The kind
 * @param {Record<string, any>} [given] - Changes
 * @returns {any} The values
 */
const draftFor = (kind, given = {}) => ({
  kind,
  node: 'n_1',
  name: '',
  instances: '2',
  label: '',
  mcp: true,
  options: kindView(kind).options(null),
  credential: kindView(kind).credential(null),
  ...given,
});

/**
 * The form errors the server's refusal of these options gives, as the
 * dashboard reads them from the API error.
 *
 * @param {string} kind - The kind
 * @param {Record<string, unknown>} options - The options
 * @returns {Record<string, string>} The errors by field
 */
const refusal = (kind, options) => {
  try {
    kindOptions(kind, options);
  } catch (error) {
    return fieldErrors(/** @type {any} */ (error).details);
  }

  throw new Error(`${kind} accepted ${JSON.stringify(options)}`);
};

/**
 * The form errors the server's refusal of a GitHub credential gives.
 *
 * @param {Record<string, unknown>} credential - The credential
 * @returns {Record<string, string>} The errors by field
 */
const credentialRefusal = credential => {
  try {
    parseCredential(JSON.stringify(credential));
  } catch (error) {
    return fieldErrors(/** @type {any} */ (error).details);
  }

  throw new Error('the credential was accepted');
};

/**
 * The error each field of a rendered form shows, by its label, and each
 * alert below the fields as `alert`. Parts of the form are rendered in
 * turn, fields (which take an `error`) are not; parts that need a
 * component's hooks are left out.
 *
 * @param {any} node - The output of the html tag
 * @returns {[string, string][]} Label and error of each field with one
 */
const shownErrors = node => {
  if (node === null || typeof node !== 'object') {
    return [];
  }

  if (Array.isArray(node)) {
    return node.flatMap(shownErrors);
  }

  const props = node.props ?? {};

  if (node.type === FormError) {
    return props.message ? [['alert', String(props.message)]] : [];
  }

  if ('error' in props) {
    return props.error ? [[String(props.label), String(props.error)]] : [];
  }

  if (typeof node.type === 'function' && 'errors' in props) {
    try {
      return shownErrors(node.type(props));
    } catch {
      return [];
    }
  }

  return shownErrors(props.children);
};

/**
 * A setter factory that ignores what it is given.
 *
 * @returns {() => void} The setter
 */
const noop = () => () => {};

/**
 * What a kind's form fields show for these errors, by field label.
 *
 * @param {string} kind - The kind
 * @param {Record<string, string>} errors - The errors by field
 * @param {Record<string, unknown>} [options] - Options as typed, on top of
 * the defaults
 * @returns {Map<string, string>} The errors shown
 */
const formErrors = (kind, errors, options = {}) => {
  const draft = draftFor(kind);
  const fields = kindView(kind).Fields({
    draft: { ...draft, options: { ...draft.options, ...options } },
    set: noop,
    setOption: noop,
    setCredential: noop,
    pool: null,
    kind: undefined,
    errors,
  });

  return new Map(shownErrors(fields));
};

/**
 * What the credential inputs show for a source and these errors.
 *
 * @param {Record<string, string>} credential - The inputs
 * @param {Record<string, string>} errors - The errors by field
 * @returns {Map<string, string>} The errors shown
 */
const inputs = (credential, errors) =>
  new Map(
    shownErrors(
      SourceInputs({
        draft: { ...draftFor('github'), credential },
        set: noop,
        setOption: noop,
        setCredential: noop,
        pool: null,
        kind: undefined,
        errors,
        accounts: [],
      })
    )
  );

/**
 * Where the links of a rendered part point.
 *
 * @param {any} node - The output of the html tag
 * @returns {string[]} Each link's href
 */
const linksOf = node => {
  if (node === null || typeof node !== 'object') {
    return [];
  }

  if (Array.isArray(node)) {
    return node.flatMap(linksOf);
  }

  const props = node.props ?? {};
  const own = node.type === 'a' ? [String(props.href)] : [];

  return [...own, ...linksOf(props.hint), ...linksOf(props.children)];
};

/**
 * What the credential inputs show for a pool picking a git account.
 *
 * @param {{ value: string, label: string }[]} accounts - The usable accounts
 * @param {Error | null} [accountsError] - Why they did not load
 * @returns {any} The account select as rendered
 */
const accountInputs = (accounts, accountsError = null) => {
  const shown = /** @type {any} */ (
    SourceInputs({
      draft: { ...draftFor('github'), credential: { source: 'account' } },
      set: noop,
      setOption: noop,
      setCredential: noop,
      pool: null,
      kind: undefined,
      errors: {},
      accounts,
      accountsError,
    })
  );

  return shown.type(shown.props);
};

describe('runner pool forms', () => {
  it("shows the server's refusal of an option next to its field", () => {
    const github = formErrors(
      'github',
      refusal('github', { scope: 'nope', memory: 'lots' })
    );
    assert.match(github.get('Scope') ?? '', /org:<org>/);
    assert.match(github.get('Memory per runner') ?? '', /size/);

    const claude = formErrors(
      'claude',
      refusal('claude', { hookConcurrency: 0 })
    );
    assert.ok(claude.get('Sessions starting at once'));
  });

  it('shows a refused GitHub label, which its chips cannot, and option errors no field shows', () => {
    const labels = ['gpu', 'gpu box'];
    const shown = formErrors(
      'github',
      refusal('github', { scope: 'org:acme', labels }),
      { labels }
    );
    assert.match(shown.get('alert') ?? '', /^Label "gpu box": letters/);

    const many = formErrors(
      'github',
      refusal('github', {
        scope: 'org:acme',
        labels: Array.from({ length: 21 }, (_, n) => `l${n}`),
      })
    );
    assert.match(many.get('alert') ?? '', /^labels: /);

    const claude = formErrors('claude', { 'options.logLevel': 'invalid' });
    assert.equal(claude.get('alert'), 'logLevel: invalid');
  });

  it("shows the server's refusal of a GitHub credential next to its input", () => {
    const app = inputs(
      { source: 'app' },
      credentialRefusal({ type: 'app', appId: 0, privateKey: 'short' })
    );
    assert.ok(app.get('App id'));
    assert.match(app.get('Private key') ?? '', /./);

    const token = inputs(
      { source: 'token' },
      credentialRefusal({ type: 'token', token: 'short' })
    );
    assert.ok(token.get('Token'));
  });

  it('points to Integrations → Git for the git accounts a GitHub pool uses', () => {
    for (const accounts of [[], [{ value: 'ga_1', label: 'ci (token)' }]]) {
      assert.deepEqual(linksOf(accountInputs(accounts)), [
        '#/integrations/git',
      ]);
    }
  });

  it('cannot add a GitHub pool by git account while none can register runners', () => {
    const { props } = accountInputs([]);

    // A required select whose only option is empty: the browser refuses
    // the form, where it used to add a pool without a credential.
    assert.equal(props.label, 'Git account');
    assert.equal(props.required, true);
    assert.deepEqual(
      props.options.map((/** @type {any} */ option) => option.value),
      ['']
    );
  });

  it('says the git accounts did not load rather than that there are none', () => {
    const shown = /** @type {any[]} */ (
      accountInputs([], new Error('offline'))
    ).filter(node => node && typeof node === 'object');
    const [notice, select] = shown;
    assert.equal(notice.props.error.message, 'offline');
    assert.equal(select.props.options[0].label, 'Not loaded');
    assert.match(String(select.props.hint), /github\.com GitHub App/);
  });

  it('clears a GitHub limit with null, which the server reads as its default', () => {
    const view = kindView('github');
    const pool = {
      kind: 'github',
      instances: 1,
      options: { scope: 'org:acme', memory: '8G' },
    };
    const draft = { ...draftFor('github'), options: view.options(pool) };
    draft.options.memory = ' ';

    const options = view.toOptions(draft, pool);
    assert.equal(/** @type {any} */ (options).memory, null);
    assert.equal(
      kindOptions('github', { ...pool.options, ...options }).memory,
      undefined
    );
  });

  it("starts a new pool from the server's own defaults, so a changed default cannot be overridden unseen", () => {
    /**
     * Options without a default: what the admin must give (the scope), or
     * an empty field for the install's limit.
     */
    const blank = new Set(['scope', 'memory', 'cpu']);
    const given = { github: { scope: 'org:acme' } };

    for (const id of RUNNER_KIND_IDS) {
      const server = kindOptions(
        id,
        /** @type {Record<string, unknown>} */ (given)[id] ?? {}
      );
      const form = kindView(id).options(null);

      for (const [key, value] of Object.entries(form)) {
        if (!blank.has(key)) {
          assert.deepEqual(value, server[key], `${id} ${key}`);
        }
      }
    }
  });

  it('offers satellites as pool nodes only for GitHub Actions, which the primary drives there', () => {
    const nodes = [
      { id: 'n_p', role: 'standalone', capabilities: ['agents', 'runners'] },
      { id: 'n_s', role: 'satellite', capabilities: ['runners'] },
      { id: 'n_a', role: 'satellite', capabilities: ['agents'] },
    ];
    const ids = (/** @type {string} */ id) =>
      poolNodes(nodes, listed(id)).map(node => node.id);

    assert.deepEqual(ids('github'), ['n_p', 'n_s']);
    assert.deepEqual(ids('claude'), ['n_p']);
    assert.deepEqual(ids('codex'), ['n_p']);
  });

  it('has a view for every kind the server knows, and a generic one for others', () => {
    for (const id of RUNNER_KIND_IDS) {
      assert.notEqual(kindView(id).label, id, `${id} has a view of its own`);
    }

    const other = kindView('future');
    assert.equal(other.label, 'future');
    assert.deepEqual(
      other.toOptions(
        { ...draftFor('future'), options: { json: '{"a":1}' } },
        null
      ),
      { a: 1 }
    );
  });

  it('adds a Claude pool with its secret and numbers as typed', () => {
    const draft = draftFor('claude', {
      label: 'office',
      credential: { secret: ' env-secret ' },
    });
    draft.options.hookConcurrency = '0';

    const body = addBody(draft, kindView('claude'));

    assert.equal(body.secret, 'env-secret');
    assert.equal(body.label, 'office');
    assert.equal(body.instances, 2);
    assert.equal(
      /** @type {any} */ (body.options).hookConcurrency,
      0,
      'a typed 0 is sent, for the server to refuse'
    );
    assert.equal(body.name, undefined, 'the server names it');
  });

  it('keeps a stored secret when its field is left empty', () => {
    const pool = {
      kind: 'claude',
      instances: 2,
      options: { minIdle: 1 },
    };
    const draft = {
      ...draftFor('claude'),
      options: kindView('claude').options(pool),
    };

    assert.equal(kindView('claude').toSecret(draft), undefined);
    const body = changeBody(draft, {
      view: kindView('claude'),
      mcp: true,
      pool,
    });
    assert.equal(/** @type {any} */ (body.options).minIdle, 1);
    assert.equal(body.label, null);
  });

  it('builds a GitHub credential as the CLI does, or names a git account instead', () => {
    const view = kindView('github');
    const app = draftFor('github', {
      credential: {
        source: 'app',
        appId: '123',
        appKey: '-----BEGIN RSA PRIVATE KEY-----',
        installationId: '',
      },
    });

    assert.deepEqual(JSON.parse(String(view.toSecret(app))), {
      type: 'app',
      appId: 123,
      privateKey: '-----BEGIN RSA PRIVATE KEY-----',
    });
    assert.equal(
      /** @type {any} */ (view.toOptions(app, null)).account,
      null,
      'its own credential stops using an account'
    );

    const token = draftFor('github', {
      credential: { source: 'token', token: ' github_pat_x ' },
    });
    assert.deepEqual(JSON.parse(String(view.toSecret(token))), {
      type: 'token',
      token: 'github_pat_x',
    });

    const account = draftFor('github', {
      credential: { source: 'account', account: 'ga_1' },
    });
    account.options.scope = ' org:acme ';
    assert.equal(view.toSecret(account), undefined);
    const body = addBody(account, view);
    assert.equal(/** @type {any} */ (body.options).account, 'ga_1');
    assert.equal(/** @type {any} */ (body.options).scope, 'org:acme');
    assert.equal(body.label, undefined, 'GitHub runners use no pool label');
  });

  it('leaves a GitHub credential alone while changing a pool, unless told', () => {
    const view = kindView('github');
    const pool = {
      kind: 'github',
      instances: 1,
      options: { scope: 'org:acme', account: 'ga_1', memory: '8G' },
    };
    const draft = {
      ...draftFor('github'),
      options: view.options(pool),
      credential: view.credential(pool),
    };
    const body = changeBody(draft, { view, mcp: false, pool });

    assert.equal(view.toSecret(draft), undefined);
    assert.equal('account' in /** @type {any} */ (body.options), false);
    assert.equal(/** @type {any} */ (body.options).memory, '8G');
    assert.equal('mcp' in body, false, 'GitHub sessions get no MCP');
  });
});

/**
 * Effects that record each request, refuse the first PATCH as a shrink
 * to confirm, and answer the confirmation with `confirmed`.
 *
 * @param {boolean} confirmed - What the user answers
 * @returns {{ effects: any, calls: string[] }} The effects and what
 * happened, in order
 */
const recording = confirmed => {
  /** @type {string[]} */
  const calls = [];
  let refused = false;

  return {
    calls,
    effects: {
      api: {
        async put(/** @type {string} */ path) {
          calls.push(`PUT ${path}`);
        },
        async patch(/** @type {string} */ path) {
          calls.push(`PATCH ${path}`);

          if (!refused) {
            refused = true;
            throw Object.assign(new Error('shrinking resets slots'), {
              status: 409,
              details: { confirm: 'force' },
            });
          }
        },
      },
      async confirm() {
        calls.push('confirm');

        return confirmed;
      },
      toast(/** @type {string} */ text) {
        calls.push(`toast ${text}`);
      },
    },
  };
};

describe('saving a changed pool', () => {
  it('sends a new secret before the change, then the change with force once confirmed', async () => {
    const { effects, calls } = recording(true);
    const saved = await savePool(
      { pool: { name: 'ci' }, body: { instances: 1 }, secret: 'new' },
      effects
    );

    assert.equal(saved, true);
    assert.deepEqual(calls, [
      'PUT /runners/ci/secret',
      'PATCH /runners/ci',
      'confirm',
      'PATCH /runners/ci?force=true',
    ]);
  });

  it('says the secret was saved when the user backs out of the shrink', async () => {
    const { effects, calls } = recording(false);
    const saved = await savePool(
      { pool: { name: 'ci' }, body: { instances: 1 }, secret: 'new' },
      effects
    );

    assert.equal(saved, false);
    assert.equal(calls[0], 'PUT /runners/ci/secret');
    assert.match(calls.at(-1) ?? '', /^toast ci: the new secret is saved/);

    const quiet = recording(false);
    await savePool(
      { pool: { name: 'ci' }, body: { instances: 1 }, secret: undefined },
      quiet.effects
    );
    assert.deepEqual(quiet.calls, ['PATCH /runners/ci', 'confirm']);
  });
});

/**
 * The labels of the buttons a rendered part shows, their icons left out.
 * Components are rendered in turn; those that need hooks to render are looked
 * into instead.
 *
 * @param {any} node - The output of the html tag
 * @returns {string[]} Each button's text
 */
const buttonsOf = node => {
  if (node === null || typeof node !== 'object') {
    return [];
  }

  if (Array.isArray(node)) {
    return node.flatMap(buttonsOf);
  }

  const props = node.props ?? {};

  if (node.type?.name === 'RowAction') {
    return [props.label];
  }

  if (node.type === 'button' || node.type === ActionButton) {
    return [
      [props.children]
        .flat(Infinity)
        .filter(child => typeof child !== 'object')
        .join('')
        .trim(),
    ];
  }

  if (typeof node.type === 'function') {
    try {
      return buttonsOf(node.type(props));
    } catch {
      return buttonsOf(props.children);
    }
  }

  return buttonsOf(props.children);
};

/**
 * A kind as the API lists it.
 *
 * @param {string} id - The kind
 * @returns {RunnerKind} The kind
 */
const listed = id => {
  /** @type {unknown} */
  const kind = kindSummary(
    RUNNER_KINDS[id],
    /** @type {any} */ ({ codex: { enabled: true } })
  );

  return /** @type {RunnerKind} */ (kind);
};

/**
 * A pool's card as rendered, with one slot that runs a session.
 *
 * @param {RunnerKind} kind - The pool's kind
 * @param {string} desired - Its desired state
 * @returns {string[]} The card's buttons
 */
const cardButtons = (kind, desired) =>
  buttonsOf(
    PoolCard({
      pool: {
        name: 'p',
        kind: kind.id,
        nodeId: 'n_1',
        desired,
        options: {},
        slots: [{ n: 1, desired: 'running', status: { state: 'busy' } }],
      },
      kind,
      reload: async () => {},
      configure: () => {},
    })
  );

describe('pool cards', () => {
  it('offer the actions of a kind the API lists', () => {
    assert.deepEqual(cardButtons(listed('claude'), 'running'), [
      'Review terms',
      'Drain p',
      'Restart orchestrator p',
      'Configure',
      'Stop',
      'Drain',
      'End session',
    ]);
  });

  it('offer only removal, once stopped, for a kind this Vespiary does not know, as the API refuses the rest', () => {
    const future = unknownKind('future');

    assert.deepEqual(cardButtons(future, 'stopped'), ['Remove']);
    assert.deepEqual(cardButtons(future, 'running'), []);
  });
});

describe('the restart hint after saving a pool', () => {
  const running = {
    name: 'p',
    desired: 'running',
    options: { minIdle: 0 },
    mcpEnabled: true,
  };
  it('names what a running pool reads only when it restarts, by its kind', () => {
    const claude = listed('claude');

    assert.equal(
      restartText(claude, running, {
        body: { options: { minIdle: 0 } },
        secret: true,
      }),
      'p keeps its old environment secret until it restarts: Restart orchestrator.'
    );
    assert.equal(
      restartText(claude, running, {
        body: { options: { minIdle: 1 } },
        secret: true,
      }),
      'p keeps its old options and environment secret until it restarts: Restart orchestrator.'
    );
    assert.equal(
      restartText(
        listed('codex'),
        { ...running, options: {} },
        { body: { options: {}, mcp: false }, secret: false }
      ),
      'p keeps its old MCP access until it restarts: Restart.'
    );
  });

  it('says nothing when nothing waits for a restart', () => {
    const change = { body: { options: { minIdle: 1 } }, secret: true };

    assert.equal(
      restartText(listed('claude'), { ...running, desired: 'stopped' }, change),
      null
    );
    assert.equal(restartText(listed('github'), running, change), null);
    assert.equal(
      restartText(listed('claude'), running, {
        body: { options: { minIdle: 0 } },
        secret: false,
      }),
      null
    );
  });
});
