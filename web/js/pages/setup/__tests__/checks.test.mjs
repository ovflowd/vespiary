import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

import { anyoneLinked, loadSetupChecks, loadWizardChecks } from '../checks.mjs';

const realFetch = globalThis.fetch;

/**
 * Answers the dashboard's GETs from a table, by path under /api/v1.
 *
 * @param {Record<string, unknown>} answers - Body of each path
 * @returns {string[]} The paths asked, in order
 */
const serve = answers => {
  /** @type {string[]} */
  const asked = [];
  globalThis.fetch = /** @type {any} */ (
    async (/** @type {string} */ url) => {
      const path = url.replace('/api/v1', '');
      asked.push(path);

      return Response.json(answers[path]);
    }
  );

  return asked;
};

/** A fresh setup: nothing made yet. */
const EMPTY = {
  '/accounts': { accounts: [] },
  '/projects': { projects: [] },
  '/people': { people: [{ id: 'p1', identities: {} }] },
  '/settings/messaging': { value: { channels: [] } },
  '/settings/orchestrator': { version: 0 },
  '/settings/swarm': { version: 0 },
};

describe('setup checks', () => {
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it('counts a person as linked only with an id on some platform', () => {
    assert.equal(anyoneLinked([]), false);
    assert.equal(anyoneLinked([{ identities: { telegram: [] } }]), false);
    assert.equal(anyoneLinked([{}]), false);
    assert.equal(anyoneLinked([{ identities: { telegram: ['42'] } }]), true);
  });

  it('finds nothing done on a fresh setup', async () => {
    serve(EMPTY);
    const checks = await loadWizardChecks(new AbortController().signal);
    assert.deepEqual(checks, {
      accounts: false,
      project: false,
      messaging: false,
      people: false,
      passkey: true,
      providers: false,
    });
  });

  it('judges each step from what exists', async () => {
    serve({
      ...EMPTY,
      '/accounts': { accounts: [{ id: 'a' }] },
      '/projects': { projects: [{ id: 'p' }] },
      '/settings/messaging': { value: { channels: [{ id: 'tg' }] } },
      '/people': { people: [{ identities: { discord: ['1'] } }] },
      '/settings/swarm': { version: 3 },
    });
    const checks = await loadWizardChecks(new AbortController().signal);
    assert.ok(Object.values(checks).every(Boolean), JSON.stringify(checks));
  });

  it('leaves the agents settings out of the Overview checklist', async () => {
    const asked = serve(EMPTY);
    const checks = await loadSetupChecks(new AbortController().signal);
    assert.deepEqual(Object.keys(checks), [
      'accounts',
      'project',
      'messaging',
      'people',
    ]);
    assert.ok(!asked.some(path => path.startsWith('/settings/orchestrator')));
  });
});
