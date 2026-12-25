import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { homeEntriesCheck } from '../doctor/home-entries.mjs';

/**
 * @param {string[] | null | undefined} foreignEntries - What the daemon says
 * @returns {any} What the daemon runs with
 */
const environment = foreignEntries => ({ user: 'vespiary', foreignEntries });

describe('the check of programs and settings of another user', () => {
  it('passes with one short line when nothing belongs to another user', () => {
    const check = homeEntriesCheck(environment([]));
    assert.equal(check.status, 'ok');
    assert.equal(check.detail, 'none belongs to another user');
  });

  it('names the path and what to do about one, as a warning', () => {
    const path = '/home/vespiary/.config/git/ignore';
    const check = homeEntriesCheck(environment([path]));
    assert.equal(check.status, 'warn');
    assert.ok(check.detail.includes(path));
    assert.match(
      check.detail,
      /Among the programs and settings of vespiary, these belong to another user, who can change them: /
    );
    assert.match(
      check.detail,
      /must give each one that is theirs to vespiary, and remove each one that nobody knows, as root\. Then restart Vespiary\.$/
    );
    assert.deepEqual(check.data, { paths: [path] });
  });

  it('names several, and counts the ones it does not show', () => {
    const paths = Array.from({ length: 12 }, (_, i) => `/home/v/.a${i}`);
    const { detail } = homeEntriesCheck(environment(paths));
    assert.ok(detail.includes('/home/v/.a0, /home/v/.a1'));
    assert.ok(detail.includes('/home/v/.a9, 2 more'));
    assert.ok(!detail.includes('/home/v/.a10'));
  });

  it('does not look without an agent user or without a daemon here', () => {
    const none = homeEntriesCheck(environment(null));
    assert.equal(none.status, 'skip');
    assert.match(none.detail, /agent user/);
    const older = homeEntriesCheck(environment(undefined));
    assert.equal(older.status, 'skip');
    const away = homeEntriesCheck(null);
    assert.equal(away.status, 'skip');
    assert.match(away.detail, /needs the daemon/);
  });

  it('says that nothing was checked when the daemon has no result yet', () => {
    const check = homeEntriesCheck({
      ...environment(null),
      executor: { agentUser: 'agents', agentSocket: '' },
    });
    assert.equal(check.status, 'warn');
    assert.match(check.detail, /has not finished .* or could not: see its log/);
    assert.doesNotMatch(check.detail, /agent user/);
  });

  it('asks for a restart when the daemon is older and does not say', () => {
    const check = homeEntriesCheck({
      ...environment(undefined),
      executor: { agentUser: 'agents', agentSocket: '' },
    });
    assert.equal(check.status, 'warn');
    assert.match(check.detail, /older than this CLI\?\): restart Vespiary$/);
    assert.doesNotMatch(check.detail, /log/);
  });

  it('shows paths and no content', () => {
    const check = homeEntriesCheck(environment(['/home/vespiary/.netrc']));
    assert.deepEqual(Object.keys(check).toSorted(), [
      'data',
      'detail',
      'id',
      'label',
      'status',
    ]);
    assert.doesNotMatch(JSON.stringify(check), /password|token|secret/i);
  });
});
