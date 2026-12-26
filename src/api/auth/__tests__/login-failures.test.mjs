import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';

import {
  addressKey,
  FAILED_LOGIN_WINDOW_MS,
  MAX_FAILED_LOGINS,
  recordFailedLogin,
  resetFailedLogins,
} from '../login-failures.mjs';

/** @import { FastifyRequest } from 'fastify' */
/** @import { ModuleContext } from '#src/types.d.ts' */

/** @typedef {{ data: { unlogged?: number } }} FailureAuditRow */

/**
 * A context whose audit log keeps what it is given, on a clock the test sets.
 * @returns {{ ctx: Pick<ModuleContext, 'services' | 'clock'>, rows: FailureAuditRow[], clock: { at: number, now: () => number } }}
 */
const fakeContext = () => {
  /** @type {FailureAuditRow[]} */
  const rows = [];
  const clock = { at: 1_000_000, now: () => clock.at };
  const ctx = /** @type {any} */ ({
    clock,
    services: {
      audit: {
        /** @param {FailureAuditRow} row */
        record: async row => {
          rows.push(row);
        },
      },
    },
  });

  return { ctx, rows, clock };
};

/**
 * A sign-in request from an address.
 *
 * @param {string} ip
 * @returns {FastifyRequest}
 */
const from = ip => /** @type {any} */ ({ ip, log: { warn: () => {} } });

describe('failed sign-ins', () => {
  beforeEach(resetFailedLogins);

  it('keys an IPv6 address by its /64 and anything else as is', () => {
    assert.equal(addressKey('2001:db8:1:2:3:4:5:6'), '2001:db8:1:2::/64');
    assert.equal(addressKey('2001:db8:1:2::9'), '2001:db8:1:2::/64');
    assert.equal(addressKey('2001:db8::1'), '2001:db8:0:0::/64');
    assert.equal(addressKey('::1'), '0:0:0:0::/64');
    assert.equal(addressKey('::ffff:10.0.0.1'), '::ffff:10.0.0.1');
    assert.equal(addressKey('10.0.0.1'), '10.0.0.1');
  });

  it('logs one a minute per /64', async () => {
    const { ctx, rows, clock } = fakeContext();

    await recordFailedLogin(ctx, from('2001:db8:1:2::1'), { reason: 'x' });
    await recordFailedLogin(ctx, from('2001:db8:1:2::2'), { reason: 'x' });
    assert.equal(rows.length, 1);

    clock.at += FAILED_LOGIN_WINDOW_MS;
    await recordFailedLogin(ctx, from('2001:db8:1:2::3'), { reason: 'x' });
    assert.equal(rows.length, 2);
    assert.equal(rows[1]?.data.unlogged, 1);
  });

  it('logs at most MAX_FAILED_LOGINS a minute from every address', async () => {
    const { ctx, rows, clock } = fakeContext();

    for (let index = 0; index < MAX_FAILED_LOGINS + 5; index++) {
      await recordFailedLogin(ctx, from(`10.0.0.${index}`), { reason: 'x' });
    }

    assert.equal(rows.length, MAX_FAILED_LOGINS);

    clock.at += FAILED_LOGIN_WINDOW_MS;
    await recordFailedLogin(ctx, from('10.0.1.1'), { reason: 'x' });
    assert.equal(rows.at(-1)?.data.unlogged, 5);
  });
});
