import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  advisoriesChecked,
  advisoryError,
  advisoryLink,
  onlyDetailsMissing,
  securityFirst,
  securityItems,
} from '../advisories.mjs';
import {
  availableUpdates,
  hasReleaseNotes,
  listedItems,
  needsUpdate,
} from '../updates.mjs';

const FIXED = {
  id: 'GHSA-1',
  fixed: '2.1.251',
  url: 'https://osv.dev/vulnerability/GHSA-1',
};
const UNFIXED = {
  id: 'UBUNTU-CVE-1',
  fixed: null,
  url: 'https://osv.dev/vulnerability/UBUNTU-CVE-1',
};

const NODE = {
  report: {
    items: [
      { id: 'system:tmux', kind: 'system', state: 'outdated' },
      {
        id: 'system:git',
        kind: 'system',
        state: 'current',
        advisories: [UNFIXED],
      },
      {
        id: 'agent:claude',
        kind: 'agent',
        state: 'current',
        advisories: [FIXED],
      },
      { id: 'vespiary', kind: 'vespiary', state: 'current' },
    ],
    advisories: { enabled: true, checkedAt: 1, error: null },
  },
};

describe('security advisories on the Updates page', () => {
  it('lists a component with an advisory a newer version fixes, even when current', () => {
    assert.deepEqual(
      listedItems(NODE).map(item => item.id),
      ['system:tmux', 'agent:claude']
    );
    assert.deepEqual(
      availableUpdates(NODE).map(item => item.id),
      ['system:tmux'],
      'the Nodes page counts updates only'
    );
    assert.equal(
      needsUpdate({ report: { items: [NODE.report.items[2]] } }),
      true
    );
    assert.equal(
      needsUpdate({ report: { items: [NODE.report.items[1]] } }),
      false,
      'an advisory with no fix is no update'
    );
  });

  it('offers release notes for every component the page can list', () => {
    const waiting = { id: 'agent:codex', kind: 'agent', state: 'waiting' };
    const missing = { id: 'system:git', kind: 'system', state: 'missing' };
    assert.deepEqual(
      [...NODE.report.items, waiting, missing].filter(hasReleaseNotes),
      [...NODE.report.items.slice(0, 3), waiting, missing]
    );
  });

  it('sorts components with advisories first, those with a fix before the rest', () => {
    assert.deepEqual(
      securityFirst(NODE.report.items).map(item => item.id),
      ['agent:claude', 'system:git', 'system:tmux', 'vespiary']
    );
    assert.deepEqual(
      securityItems(NODE).map(item => item.id),
      ['system:git', 'agent:claude']
    );
  });

  it('links only to where advisories are published', () => {
    assert.equal(advisoryLink(FIXED), FIXED.url);
    assert.equal(
      advisoryLink({ url: 'https://nodejs.org/en/blog/vulnerability/x' }),
      'https://nodejs.org/en/blog/vulnerability/x'
    );
    assert.equal(advisoryLink({ url: 'javascript:alert(1)' }), null);
    assert.equal(advisoryLink({ url: 'https://evil.example/osv.dev/' }), null);
    assert.equal(
      advisoryLink({
        url: 'https://github.com/nodejs/security-wg/../../attacker/phish',
      }),
      null
    );
    assert.equal(
      advisoryLink({
        url: 'https://github.com/nodejs/security-wg/%2e%2e/%2e%2e/evil/repo',
      }),
      null
    );
    assert.equal(
      advisoryLink({ url: 'https://osv.dev/vulnerability/GHSA-1/../../x' }),
      null
    );
  });

  it('says why a lookup failed only while it is on', () => {
    const failed = {
      enabled: true,
      checkedAt: null,
      error: 'api.osv.dev: 503',
    };

    assert.equal(
      advisoryError({ report: { advisories: failed } }),
      'api.osv.dev: 503'
    );
    assert.equal(
      advisoryError({ report: { advisories: { ...failed, enabled: false } } }),
      null
    );
    assert.equal(advisoryError({ report: null }), null);
  });

  it('tells nodes that checked from those that did not, and a partial lookup from a failed one', () => {
    assert.equal(advisoriesChecked(NODE), true);
    assert.equal(
      advisoriesChecked({
        report: { items: [], advisories: { enabled: false } },
      }),
      false
    );
    assert.equal(advisoriesChecked({ report: { items: [] } }), false);
    assert.equal(
      onlyDetailsMissing(
        'api.osv.dev: some advisory details could not be read'
      ),
      true
    );
    assert.equal(onlyDetailsMissing('api.osv.dev: 503'), false);
  });
});
