import { Client } from 'pg';

import { isLoopbackAddress } from '#core/net.mjs';

/** @import { BootstrapConfig } from '#config/types.d.ts' */

/** Says on purpose that nobody checks the server, in the URL or PGSSLMODE. */
const ON_PURPOSE = /(?:^|[?&]sslmode=)(?:disable|no-verify)(?:&|$)/;

/**
 * Whether others on the way could read what goes to the database, or answer in
 * its place. The driver decides, since it also reads PGSSLMODE and `?host=`,
 * and without `sslmode` it uses no TLS at all.
 *
 * @param {BootstrapConfig['store']} store - The store's driver and URL
 * @returns {string | null} What is wrong and what to do, or null when the
 * server is on this machine, is checked, or somebody said it need not be
 */
export const storeExposure = ({ driver, url }) => {
  if (
    driver !== 'postgres' ||
    ON_PURPOSE.test(url) ||
    ON_PURPOSE.test(process.env.PGSSLMODE ?? '')
  ) {
    return null;
  }

  let client;

  try {
    client = new Client({ connectionString: url });
  } catch {
    // Connecting says why.
    return null;
  }

  const { host } = client;
  const ssl = /** @type {any} */ (client.ssl);
  const checked =
    Boolean(ssl) &&
    ssl.rejectUnauthorized !== false &&
    !ssl.checkServerIdentity &&
    process.env.NODE_TLS_REJECT_UNAUTHORIZED !== '0';

  if (
    checked ||
    host.startsWith('/') ||
    host === 'localhost' ||
    isLoopbackAddress(host)
  ) {
    return null;
  }

  return `the connection to the database on ${host} ${
    ssl
      ? 'does not check whose server it is, so another could answer in its place'
      : 'is not encrypted, so others on the way can read its password and data'
  }. Add sslmode=verify-full to store.url, and sslrootcert=/path/ca.pem when the database has an authority of its own. If you trust the network between them, say so with sslmode=${ssl ? 'no-verify' : 'disable'}`;
};

/**
 * Whether the password of the database is the one an example shows.
 *
 * @param {BootstrapConfig['store']} store - The store's driver and URL
 * @returns {string | null} What is wrong and what to do, or null
 */
export const placeholderPassword = ({ driver, url }) => {
  if (driver !== 'postgres') {
    return null;
  }

  try {
    return new Client({ connectionString: url }).password === 'change-me'
      ? 'the password of the database is "change-me", from an example: give its role one of its own (ALTER ROLE ... PASSWORD) and put that in store.url, or with Compose in POSTGRES_PASSWORD and VESPIARY_STORE_URL in .env (docs/deployment/docker.md#upgrades)'
      : null;
  } catch {
    // Connecting says why.
    return null;
  }
};
