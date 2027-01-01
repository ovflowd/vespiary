/**
 * The accounts people proved to be theirs at a Git host. A link says who wrote
 * what the host shows under that account. It holds no credential, and the host's
 * number for the account is what it goes by: a login can change hands. That
 * number means something only on the server that gave it, so a link counts only
 * while its host is still reached at the same address.
 */

import { z } from 'zod';

import { ID_PREFIX } from '#core/constants.mjs';
import { conflict, notFound } from '#core/errors.mjs';
import { newId } from '#core/ids.mjs';
import { parseInput } from '#core/validation.mjs';
import { KNOWN_HOSTS } from '#git/constants.mjs';
import { apiBase, apiIdentity } from '#git/hosts.mjs';

import { changed, hostName, SHARED } from './git-records.mjs';
import { assertPerson, lockPeople } from './people-checks.mjs';

/** @import { Queryable, Row } from '#store/types.d.ts' */
/** @import { ServiceDeps } from './types.d.ts' */

/** @typedef {ServiceDeps & { personId: string }} PersonDeps */
/** @typedef {'github' | 'gitlab' | 'gitea'} LinkedHostType */
/** @typedef {{ id: string, host: string, hostType: LinkedHostType, accountId: string, login: string, linkedAt: number }} GitLink */

/** How many accounts a person can link. */
const LINKS_MAX = 20;

const linkInput = z.strictObject({
  host: hostName,
  hostType: z.enum(['github', 'gitlab', 'gitea']),
  accountId: z.string().regex(/^[1-9]\d{0,18}$/, 'the number of the account'),
  login: z.string().trim().min(1).max(255),
  server: z.string().min(1).max(500),
});

/**
 * @param {Row} row - A `git_links` row
 * @returns {GitLink} The link
 */
const toLink = row => ({
  id: String(row.id),
  host: String(row.host),
  hostType: /** @type {LinkedHostType} */ (row.host_type),
  accountId: String(row.host_account_id),
  login: String(row.login),
  linkedAt: Number(row.linked_at),
});

/**
 * Where each host's API answers now, as `ownHosts` has it: GitHub's and
 * GitLab's own, else what Vespiary's account of the host names, its default
 * first.
 *
 * @param {ServiceDeps} deps - The store
 * @returns {Promise<Map<string, string | null>>} The address of each host
 */
const serversOf = async ({ store }) => {
  const rows = await store.all(
    `SELECT host, host_type, api_url FROM git_accounts WHERE ${SHARED}
     ORDER BY is_default DESC, label`,
    ['']
  );
  /** @type {Map<string, string | null>} */
  const servers = new Map(
    Object.entries(KNOWN_HOSTS).map(([host, known]) => [host, known.apiUrl])
  );

  for (const row of rows) {
    const host = String(row.host);

    if (!servers.has(host)) {
      const server = apiBase({
        host,
        hostType: /** @type {any} */ (row.host_type),
        apiUrl: row.api_url ? String(row.api_url) : null,
      });
      servers.set(host, server);
    }
  }

  return servers;
};

/**
 * @param {Map<string, string | null>} servers - Where each host answers now
 * @param {Row} row - A `git_links` row
 * @returns {boolean} Whether the server that proved it is still the host's
 */
const counts = (servers, row) =>
  servers.get(String(row.host)) === String(row.server);

/**
 * The link of an account, while its server still counts.
 *
 * @param {ServiceDeps} deps - The store
 * @param {{ host: string, accountId: string | number }} account - The host and
 * the account's number there
 * @returns {Promise<Row | null>} The link of a person who is there
 */
const linkOf = async (deps, { host, accountId }) => {
  const row = await deps.store.get(
    `SELECT l.person_id, l.host, l.server FROM git_links l
     JOIN people p ON p.id = l.person_id
     WHERE l.host = ? AND l.host_account_id = ?`,
    [host.toLowerCase(), String(accountId)]
  );

  if (!row) {
    return null;
  }

  const servers = await serversOf(deps);

  return counts(servers, row) ? row : null;
};

/**
 * Who a Git host account belongs to here.
 *
 * @param {ServiceDeps} deps - The store
 * @param {{ host: string, accountId: string | number }} account - The host, as
 * Git accounts name it, and the account's number there
 * @returns {Promise<string | null>} The person's id, if one linked it
 */
export const personOfHostAccount = async (deps, account) => {
  const row = await linkOf(deps, account);

  return row ? String(row.person_id) : null;
};

/**
 * Who wrote a text that a host shows under an account. Ask with the number the
 * host gives the author, never with a login.
 *
 * @param {ServiceDeps} deps - The store
 * @param {{ host: string, endpoint: string | undefined, accountId: string }} account
 * - The host, the identity of the API that gave the number, and the number
 * @returns {Promise<string | null>} The person, if they linked it on that very
 * server
 */
export const writerOfHostAccount = async (deps, account) => {
  const row = await linkOf(deps, account);

  return row && apiIdentity(String(row.server)) === account.endpoint
    ? String(row.person_id)
    : null;
};

/**
 * @param {ServiceDeps} deps - The store
 * @param {string} host - A Git host
 * @returns {Promise<boolean>} Whether any link there could count for a text.
 * Without one the host need not be asked who wrote it.
 */
export const hasWriterLinks = async ({ store }, host) => {
  const row = await store.get(
    'SELECT 1 AS found FROM git_links WHERE host = ? LIMIT 1',
    [host.toLowerCase()]
  );

  return Boolean(row);
};

/**
 * @param {PersonDeps} deps - Whose
 * @returns {Promise<GitLink[]>} Their linked accounts that count, by host
 */
export const gitLinks = async deps => {
  const rows = await deps.store.all(
    'SELECT * FROM git_links WHERE person_id = ? ORDER BY host, login, id',
    [deps.personId]
  );
  const servers = await serversOf(deps);

  return rows.filter(row => counts(servers, row)).map(toLink);
};

/**
 * Everyone's linked accounts at once, for the list of people.
 *
 * @param {ServiceDeps} deps - The store
 * @returns {Promise<Map<string, GitLink[]>>} Those of each person who has any
 */
export const gitLinksByPerson = async deps => {
  const rows = await deps.store.all(
    'SELECT * FROM git_links ORDER BY host, login, id'
  );
  const servers = await serversOf(deps);
  /** @type {Map<string, GitLink[]>} */
  const links = new Map();

  for (const row of rows.filter(item => counts(servers, item))) {
    const personId = String(row.person_id);
    links.set(personId, [...(links.get(personId) ?? []), toLink(row)]);
  }

  return links;
};

/**
 * Announces a changed account, inside its transaction. After one of Vespiary's
 * it removes the links whose host is no longer reached at the address that
 * proved them: another server of the same name gives the same small numbers to
 * other people.
 *
 * @param {ServiceDeps & { personId?: string }} deps - The store, and whose
 * account it was
 * @param {string} id - The account
 * @returns {Promise<void>}
 */
export const accountChanged = async (deps, id) => {
  await changed(deps, 'account', id);

  if (deps.personId) {
    return;
  }

  const rows = await deps.store.all('SELECT id, host, server FROM git_links');
  const servers = await serversOf(deps);

  for (const row of rows.filter(item => !counts(servers, item))) {
    await deps.store.run('DELETE FROM git_links WHERE id = ?', [row.id]);
    await changed(deps, 'link', String(row.id));
  }
};

/**
 * @param {string} server - An API address
 * @returns {string} It as a URL reads it: the case of its host name and a default
 * port make no other address
 */
const sameAs = server => URL.parse(server)?.href ?? server;

/**
 * An account is one person's, also where two host names have one API address.
 *
 * @param {PersonDeps} deps - Who wants it
 * @param {{ host: string, server: string, accountId: string }} account - The
 * account they signed in to
 * @returns {Promise<boolean>} Whether somebody else's link of it counts
 */
const linkedByAnother = async (deps, { host, server, accountId }) => {
  const rows = await deps.store.all(
    `SELECT l.host, l.server FROM git_links l
     JOIN people p ON p.id = l.person_id
     WHERE l.host_account_id = ? AND l.person_id <> ?`,
    [accountId, deps.personId]
  );
  const address = sameAs(server);
  const theirs = rows.filter(
    row => row.host === host || sameAs(String(row.server)) === address
  );

  if (theirs.length === 0) {
    return false;
  }

  const servers = await serversOf(deps);

  return theirs.some(row => counts(servers, row));
};

/**
 * Stores what a sign-in at a host proved. Only the person's own sign-in may
 * come here, after their passkeys were compared. An account is one person's:
 * somebody else's stays theirs until it is removed.
 *
 * @param {PersonDeps} deps - Whose
 * @param {z.input<typeof linkInput>} input - The host, and who it said signed in
 * @returns {Promise<GitLink>} The link
 */
export const addGitLink = (deps, input) => {
  const data = parseInput(linkInput, input, 'linked Git account');
  const { store, personId } = deps;

  return deps.tx.run(async () => {
    const now = deps.clock.now();
    await lockPeople(deps);
    await assertPerson(deps, personId);
    const key = [data.host, data.accountId];
    const held = await store.get(
      'SELECT id FROM git_links WHERE host = ? AND host_account_id = ?',
      key
    );
    const owner = await personOfHostAccount(deps, data);
    const taken = await linkedByAnother(deps, data);

    if (taken) {
      throw conflict(
        `${data.login} on ${data.host} is linked to somebody else here: an owner has to remove it there first`
      );
    }

    const again = owner === personId;
    const id = again ? String(held?.id) : newId(ID_PREFIX.gitLink);

    if (!again) {
      const count = await store.get(
        'SELECT COUNT(*) AS n FROM git_links WHERE person_id = ?',
        [personId]
      );

      if (Number(count?.n) >= LINKS_MAX) {
        throw conflict(
          `you can link at most ${LINKS_MAX} Git accounts: remove one first`
        );
      }
    }

    // A person who is gone may still hold it: a cluster member of an older
    // version removes people without their links.
    await store.run(
      'DELETE FROM git_links WHERE host = ? AND host_account_id = ?',
      key
    );
    await store.run(
      `INSERT INTO git_links (id, person_id, host, host_type, host_account_id, server, login, linked_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        personId,
        data.host,
        data.hostType,
        data.accountId,
        data.server,
        data.login,
        now,
      ]
    );
    await changed(deps, 'link', id);
    const { server: _server, ...link } = data;

    return { id, ...link, linkedAt: now };
  });
};

/**
 * Removes one of a person's links, for them or for an owner.
 *
 * @param {PersonDeps} deps - Whose
 * @param {string} id - The link
 * @returns {Promise<GitLink>} What was removed
 */
export const removeGitLink = (deps, id) =>
  deps.tx.run(async () => {
    await lockPeople(deps);
    const row = await deps.store.get(
      'DELETE FROM git_links WHERE id = ? AND person_id = ? RETURNING *',
      [id, deps.personId]
    );

    if (!row) {
      throw notFound(`linked Git account ${id} not found`);
    }

    await changed(deps, 'link', id);

    return toLink(row);
  });

/**
 * Removes every link of a person, inside the caller's transaction.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string} personId - Whose
 * @returns {Promise<number>} How many went
 */
export const forgetGitLinksOf = async ({ store }, personId) => {
  const deleted = await store.run('DELETE FROM git_links WHERE person_id = ?', [
    personId,
  ]);

  return Number(deleted.changes);
};

/**
 * Takes every link as the database in use holds it, over a restore: what a host
 * shows under a linked account counts as its person's, so one removed since the
 * backup stays removed.
 *
 * @param {Queryable} db - The restored database
 * @param {Row[]} now - The links before the restore
 * @param {Row[]} people - The restored people
 * @returns {Promise<void>}
 */
export const keepGitLinks = async (db, now, people) => {
  const known = new Set(people.map(row => row.id));
  await db.run('DELETE FROM git_links');

  for (const link of now.filter(row => known.has(row.person_id))) {
    await db.run(
      `INSERT INTO git_links (id, person_id, host, host_type, host_account_id, server, login, linked_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        link.id,
        link.person_id,
        link.host,
        link.host_type,
        link.host_account_id,
        link.server,
        link.login,
        link.linked_at,
      ]
    );
  }
};
