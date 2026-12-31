import assert from 'node:assert/strict';
import { it } from 'node:test';

import { storeReason } from '../errors.mjs';
import { storeExposure } from '../postgres-exposure.mjs';

/**
 * What is said of a database.
 *
 * @param {string} rest - What follows the login in its URL
 * @returns {string | null} The problem
 */
const exposure = rest =>
  storeExposure({ driver: 'postgres', url: `postgres://u:hush@${rest}` });

it('names a connection that others on the way can read', () => {
  for (const rest of [
    'db.example.com/v',
    'db.example.com/v?sslmode=',
    'db.example.com/v?SSLMODE=verify-full',
    '10.0.0.1/v',
    'localhost/v?host=db.example.com',
  ]) {
    assert.match(
      String(exposure(rest)),
      /not encrypted.*sslmode=verify-full.*sslmode=disable$/,
      rest
    );
  }

  assert.doesNotMatch(String(exposure('db.example.com/v')), /hush/);
});

it('names a connection to a server that nobody checks', t => {
  for (const rest of [
    'db.example.com/v?ssl=no-verify',
    'db.example.com/v?uselibpqcompat=true&sslmode=require',
    // Any file will do: its authority is checked, but not the server's name.
    `db.example.com/v?uselibpqcompat=true&sslmode=verify-ca&sslrootcert=${import.meta.filename}`,
  ]) {
    assert.match(
      String(exposure(rest)),
      /does not check whose server.*sslmode=no-verify$/,
      rest
    );
  }

  const checked = 'db.example.com/v?sslmode=verify-full';
  assert.equal(exposure(checked), null);
  t.after(() => delete process.env.NODE_TLS_REJECT_UNAUTHORIZED);
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
  assert.match(String(exposure(checked)), /does not check/);
});

it('has nothing to say of one that is checked, near or meant to be open', t => {
  for (const rest of [
    'db.example.com/v?sslmode=verify-full',
    'db.example.com/v?sslmode=disable',
    'db.example.com/v?application_name=x&sslmode=no-verify',
    'localhost/v',
    '127.0.0.1:5433/v',
    '[::1]/v',
    'localhost/v?host=/run/postgresql',
  ]) {
    assert.equal(exposure(rest), null, rest);
  }

  // For a URL from a Secret that another program writes.
  t.after(() => delete process.env.PGSSLMODE);
  process.env.PGSSLMODE = 'disable';
  assert.equal(exposure('db.example.com/v'), null);
  assert.equal(storeExposure({ driver: 'sqlite', url: '/srv/v.db' }), null);
});

it('says what to do about a certificate that is not trusted', () => {
  const error = Object.assign(
    new Error('self-signed certificate in certificate chain'),
    { code: 'SELF_SIGNED_CERT_IN_CHAIN' }
  );

  assert.match(storeReason(error), /self-signed.*sslrootcert=/);
});
