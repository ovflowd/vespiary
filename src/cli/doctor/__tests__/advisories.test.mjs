import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { advisoriesCheck, advisoriesFromNodes } from '../doctor/advisories.mjs';

const ADVISORY = {
  id: 'GHSA-1',
  aliases: [],
  severity: 'high',
  score: null,
  cvss: null,
  summary: null,
  fixed: '2.1.251',
  url: 'https://osv.dev/vulnerability/GHSA-1',
};

/**
 * A row of `GET /updates`.
 *
 * @param {any[]} advisories - Claude Code's advisories
 * @param {any} [status] - How the lookup went
 * @returns {any} The node
 */
const node = (
  advisories,
  status = { enabled: true, checkedAt: 1, error: null }
) => ({
  name: 'build-1',
  report: {
    items: [
      {
        id: 'agent:claude',
        label: 'Claude Code',
        installed: '2.1.0',
        advisories,
      },
    ],
    advisories: status,
  },
});

describe('doctor: security advisories', () => {
  it('warns about advisories a newer version fixes', () => {
    const check = advisoriesFromNodes([
      node([ADVISORY, { ...ADVISORY, id: 'UBUNTU-CVE-1', fixed: null }]),
    ]);

    assert.equal(check.status, 'warn');
    assert.equal(
      check.detail,
      'fixed in a newer version: Claude Code 2.1.0 on build-1 (1, fixed in 2.1.251); update them (vespiary updates ls --security); 1 without a fix yet'
    );
  });

  it('is fine with none, and says what could not be checked', () => {
    assert.equal(advisoriesFromNodes([node([])]).status, 'ok');

    const failed = advisoriesFromNodes([
      node([], { enabled: true, checkedAt: null, error: 'api.osv.dev: 503' }),
    ]);

    assert.equal(failed.status, 'info');
    assert.match(failed.detail, /could not check build-1: api\.osv\.dev: 503/);
  });

  it('skips when the lookup is off or has not run', async () => {
    const off = advisoriesFromNodes([
      node([], { enabled: false, checkedAt: null, error: null }),
    ]);

    assert.equal(off.detail, 'off (updates.advisories)');
    assert.equal(
      advisoriesFromNodes([{ name: 'x', report: null }]).status,
      'skip'
    );

    const down = await advisoriesCheck(
      async () => {
        throw new Error('no');
      },
      { up: false }
    );

    assert.equal(down.detail, 'needs the daemon');
  });
});
