import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { INTEGRATION_GROUPS } from '#integrations/constants.mjs';

import {
  GROUP_TITLES,
  SECTIONS,
  sectionOf,
  sectionPath,
  usersText,
} from '../integrations/sections.mjs';

// The router reads the location when it loads.
globalThis.window = /** @type {any} */ ({
  location: { hash: '#/integrations' },
  addEventListener() {},
  history: { replaceState() {} },
});
const { IntegrationCard } = await import('../integrations/card.mjs');

describe('Integrations page sections', () => {
  it('has a section and a title for every group the server lists', () => {
    assert.deepEqual(
      SECTIONS.flatMap(section => (section.group ? [section.group] : [])),
      [...INTEGRATION_GROUPS]
    );
    assert.deepEqual(Object.keys(GROUP_TITLES), [...INTEGRATION_GROUPS]);
  });

  it('links each group to its section', () => {
    assert.equal(sectionOf('agent'), 'agents');
    assert.equal(sectionOf('file'), 'files');
    assert.equal(sectionOf('nope'), 'all');
    assert.equal(sectionPath('all'), '/integrations');
    assert.equal(sectionPath('chat'), '/integrations/chat');
  });

  it('names what uses an integration', () => {
    assert.equal(
      usersText([
        { kind: 'project', name: 'site' },
        { kind: 'runner-pool', name: 'ci' },
      ]),
      'project site, runner pool ci'
    );
  });
});

/**
 * Every text child of a rendered tree, in order, with the small components
 * that only choose between buttons rendered in place.
 *
 * @param {any} node - A node of the html tag's output
 * @returns {string[]} The text pieces
 */
const texts = node => {
  if (node === null || node === undefined || typeof node === 'boolean') {
    return [];
  }

  if (Array.isArray(node)) {
    return node.flatMap(texts);
  }

  if (typeof node !== 'object') {
    const text = String(node).trim();

    return text ? [text] : [];
  }

  if (node.type?.name === 'RemoveAction') {
    return texts(node.type(node.props));
  }

  return [node.props?.children].flat().flatMap(texts);
};

/**
 * A card's text, for an integration as the server lists it.
 *
 * @param {Record<string, unknown>} fields - What differs from an account
 * @returns {string[]} The text pieces
 */
const card = fields =>
  texts(
    IntegrationCard({
      item: {
        id: 'agent:ac_1',
        ref: 'ac_1',
        group: 'agent',
        kind: 'codex',
        name: 'default',
        status: 'ok',
        detail: null,
        usedBy: 0,
        users: [],
        checkedAt: null,
        signIn: false,
        removable: true,
        ...fields,
      },
      reload: () => {},
      onSignIn: () => {},
    })
  );

describe('integration card', () => {
  it('offers Sign in wherever a sign-in exists, git accounts too', () => {
    assert.ok(card({ signIn: true }).includes('Sign in'));
    assert.ok(
      card({
        id: 'git:ga_1',
        group: 'git',
        kind: 'github',
        signIn: true,
      }).includes('Sign in')
    );
    assert.ok(!card({ signIn: false }).includes('Sign in'));
  });

  it('points a local runtime to its settings instead of Disconnect', () => {
    assert.ok(card({}).includes('Disconnect'));
    const runtime = card({
      id: 'agent:ollama',
      ref: 'ollama',
      kind: 'ollama',
      name: 'Ollama',
      removable: false,
    });
    assert.ok(!runtime.includes('Disconnect'));
    assert.ok(runtime.includes('Settings'));
  });
});
