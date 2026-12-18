import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  checksSummary,
  checkStatus,
  sortChecks,
  splitFix,
  worstStatus,
} from '../checks.mjs';

/** @import { CheckItem, CheckStatus } from '../../types.d.ts' */

/**
 * A check with a status, named after its place in the input.
 *
 * @param {CheckStatus} status - The status
 * @param {string} name - The name
 * @returns {CheckItem} The check
 */
const check = (status, name) => ({ key: name, status, name, message: '' });

describe('sortChecks', () => {
  it('puts failures first, then warnings, notes, skipped and passes', () => {
    const sorted = sortChecks([
      check('ok', 'a'),
      check('skip', 'b'),
      check('warn', 'c'),
      check('info', 'd'),
      check('fail', 'e'),
    ]);
    assert.deepEqual(
      sorted.map(item => item.status),
      ['fail', 'warn', 'info', 'skip', 'ok']
    );
  });

  it('keeps the order checks came in within a status', () => {
    const sorted = sortChecks([
      check('warn', 'first'),
      check('ok', 'pass'),
      check('warn', 'second'),
      check('fail', 'broken'),
      check('warn', 'third'),
    ]);
    assert.deepEqual(
      sorted.map(item => item.name),
      ['broken', 'first', 'second', 'third', 'pass']
    );
  });

  it('leaves the input as it was', () => {
    const input = [check('ok', 'a'), check('fail', 'b')];
    sortChecks(input);
    assert.deepEqual(
      input.map(item => item.name),
      ['a', 'b']
    );
  });

  it('ranks a status it does not know as a note', () => {
    const odd = /** @type {CheckItem} */ ({
      ...check('ok', 'odd'),
      status: /** @type {any} */ ('pending'),
    });
    const sorted = sortChecks([check('ok', 'a'), odd, check('warn', 'b')]);
    assert.deepEqual(
      sorted.map(item => item.name),
      ['b', 'odd', 'a']
    );
    assert.equal(checkStatus('pending'), 'info');
  });
});

describe('checksSummary', () => {
  it('counts problems first', () => {
    assert.equal(
      checksSummary([
        check('ok', 'a'),
        check('warn', 'b'),
        check('fail', 'c'),
        check('warn', 'd'),
        check('ok', 'e'),
      ]),
      '1 failure, 2 warnings, 2 passed'
    );
  });

  it('names notes and skipped checks', () => {
    assert.equal(
      checksSummary([check('info', 'a'), check('skip', 'b'), check('ok', 'c')]),
      '1 note, 1 skipped, 1 passed'
    );
  });

  it('says when every check passed', () => {
    assert.equal(
      checksSummary([check('ok', 'a'), check('ok', 'b')]),
      'All 2 checks passed'
    );
    assert.equal(checksSummary([check('ok', 'a')]), 'The check passed');
  });

  it('is empty without checks', () => {
    assert.equal(checksSummary([]), '');
  });
});

describe('worstStatus', () => {
  it('takes the worst status, a pass for no checks', () => {
    assert.equal(worstStatus([check('ok', 'a'), check('warn', 'b')]), 'warn');
    assert.equal(worstStatus([check('skip', 'a'), check('fail', 'b')]), 'fail');
    assert.equal(worstStatus([]), 'ok');
  });
});

describe('splitFix', () => {
  it('splits a command in brackets off the end of a message', () => {
    assert.deepEqual(
      splitFix('not tested yet (vespiary git accounts test work)'),
      {
        message: 'not tested yet',
        action: { command: 'vespiary git accounts test work' },
      }
    );
  });

  it('turns "run … as root" into the sudo command', () => {
    assert.deepEqual(
      splitFix('run vespiary install runners --kind github as root'),
      {
        message: 'run as root',
        action: { command: 'sudo vespiary install runners --kind github' },
      }
    );
  });

  it('leaves other messages alone', () => {
    assert.deepEqual(splitFix('installed'), { message: 'installed' });
    assert.deepEqual(splitFix('key not registered (set the profile account)'), {
      message: 'key not registered (set the profile account)',
    });
    assert.deepEqual(splitFix('(vespiary doctor)'), {
      message: '(vespiary doctor)',
    });
  });
});
