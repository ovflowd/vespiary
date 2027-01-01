/**
 * A restore onto an empty installation may keep the backup's credentials, when
 * somebody who sees where each of them can go says so. What they see is what
 * comes back, and nothing that would use one is switched on.
 */
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import { secretPaths } from '#config/settings.mjs';
import { fromJson, toJson } from '#store/columns.mjs';

import { CATALOG_NAMESPACE } from './constants.mjs';
import {
  channelAddresses,
  rowAddresses,
  serverAddress,
  settingsValue,
  voiceAddress,
} from './restore-addresses.mjs';
import { HOLDERS, isTaken, nameOf } from './restore-credentials.mjs';
import { readSettings } from './restore-settings.mjs';
import { isRecordMade, isSecretRef, refToId } from './secrets.mjs';

/** @import { SettingsSection } from '#config/types.d.ts' */
/** @import { Queryable, Row } from '#store/types.d.ts' */
/**
 * @import {
 *   CredentialOffer,
 *   Offered,
 *   PeopleAfter,
 *   RunningUse,
 * } from './restore-types.d.ts'
 */

/**
 * No job, no stored credential and nobody but the one asking. The server's
 * command asks as no person, so there the owner who set it up may exist.
 *
 * @param {(RunningUse & { hasJob: boolean, people: Row[] }) | null} current
 * - What is in use, or null where there is no database
 * @param {string | null | undefined} asker - Who asks on the dashboard
 * @returns {boolean} True when it is empty
 */
export const isEmptyInstallation = (current, asker) => {
  if (!current) {
    return true;
  }

  const { hasJob, secrets, people } = current;
  const [first] = people;
  const setUp =
    asker === undefined &&
    people.length === 1 &&
    fromJson(first?.roles, []).includes('owner');
  const others = setUp ? [] : people.filter(row => row.id !== asker);

  return !hasJob && secrets.length === 0 && others.length === 0;
};

/**
 * @param {Queryable} db - The restored database, before anything changes it
 * @param {string[]} unreadable - Rows that the master key does not open, such
 * as `secrets sec_1`
 * @returns {Promise<Offered>} What of the backup holds or names a credential
 */
export const readOffered = async (db, unreadable = []) => {
  /** @type {Offered['holders']} */
  const holders = {};

  for (const { table } of HOLDERS) {
    holders[table] = await db.all(`SELECT * FROM ${table}`);
  }

  const secrets = await db.all('SELECT id, kind, label FROM secrets');
  const people = await db.all('SELECT id, name FROM people');
  const settings = await readSettings(db);
  const row = await db.get(
    "SELECT value FROM kv WHERE namespace = ? AND key = 'catalog'",
    [CATALOG_NAMESPACE]
  );
  const lost = new Set(unreadable);

  return {
    holders,
    secrets: secrets.filter(secret => !lost.has(`secrets ${secret.id}`)),
    people,
    settings,
    catalog: fromJson(row?.value, null),
  };
};

/**
 * @typedef {CredentialOffer & { secrets: string[], table?: string, row?: Row,
 * channel?: any, voice?: any }} Candidate
 */

/**
 * @param {Offered} offered - The backup
 * @param {RunningUse | null} current - What is in use
 * @param {Map<string, Row>} settings - The settings that will apply
 * @returns {Candidate[]} The rows only the backup has that hold a credential
 */
const rowCandidates = (offered, current, settings) => {
  const known = new Set(offered.secrets.map(secret => secret.id));

  return HOLDERS.flatMap(holder => {
    const { table } = holder;
    const mine = current?.holders[table] ?? [];

    return (offered.holders[table] ?? []).flatMap(row => {
      const id = row.secret_ref
        ? refToId(String(row.secret_ref))
        : String(row.secret_id ?? '');

      // A gh or glab sign-in is in a folder of the old server, not in the
      // backup: it is for a person to sign in again.
      if (
        !known.has(id) ||
        row.method === 'cli' ||
        isTaken(holder, row, mine)
      ) {
        return [];
      }

      const owner = offered.people.find(person => person.id === row.person_id);
      const name = holder.named.map(key => row[key]).join('/');

      return [
        {
          key: `${table}/${row.id}`,
          what: holder.what,
          name: owner ? `${name} (of ${owner.name})` : name,
          to: rowAddresses(/** @type {any} */ (table), row, settings),
          secrets: [id],
          table,
          row,
        },
      ];
    });
  });
};

/**
 * @param {Offered} offered - The backup
 * @param {Map<string, Row>} mine - The settings in use
 * @returns {Candidate[]} Its chat channels and voice service that name a
 * credential, where none is in use; `secrets` holds those the backup has
 */
const settingsCandidates = (offered, mine) => {
  const theirs = settingsValue(offered.settings, 'messaging');
  const own = settingsValue(mine, 'messaging');
  const taken = new Set(own.channels.map((/** @type {any} */ c) => c.id));
  const known = new Set(offered.secrets.map(secret => secret.id));
  /**
   * @param {unknown[]} refs - What a setting names
   * @returns {string[]} The secrets of the backup among them
   */
  const held = refs =>
    refs.flatMap(ref =>
      isSecretRef(ref) && known.has(refToId(String(ref)))
        ? [refToId(String(ref))]
        : []
    );
  /** @type {Candidate[]} */
  const found = theirs.channels.flatMap((/** @type {any} */ channel) => {
    const secrets = held(Object.values(channel.secrets ?? {}));

    return Object.keys(channel.secrets ?? {}).length === 0 ||
      taken.has(channel.id)
      ? []
      : [
          {
            key: `channel/${channel.id}`,
            what: `${channel.platform} chat channel`,
            name: channel.label || channel.id,
            to: channelAddresses(channel),
            secrets,
            channel,
          },
        ];
  });
  const voice = theirs.voice.openai;
  const secrets = held([voice.apiKey]);

  if (voice.apiKey && !own.voice.openai.apiKey) {
    found.push({
      key: 'voice',
      what: 'voice transcription',
      name: voice.model,
      to: [voiceAddress(voice)],
      secrets,
      voice,
    });
  }

  return found;
};

/**
 * @param {Offered} offered - The backup
 * @param {any} mine - The catalog in use
 * @returns {Candidate[]} Its MCP servers with credentials
 */
const serverCandidates = (offered, mine) =>
  Object.entries(offered.catalog?.servers ?? {}).flatMap(([name, entry]) => {
    const server = /** @type {any} */ (entry).server;
    const secrets = Object.values(server?.env ?? {})
      .filter(isSecretRef)
      .map(ref => refToId(String(ref)))
      .filter(id => offered.secrets.some(secret => secret.id === id));

    return secrets.length === 0 || Object.hasOwn(mine?.servers ?? {}, name)
      ? []
      : [
          {
            key: `mcp/${name}`,
            what: 'MCP server',
            name,
            to: [serverAddress(server)],
            secrets,
          },
        ];
  });

/**
 * @param {Offered} offered - The backup
 * @returns {Set<string>} The secrets that something of it names
 */
const namedSecrets = offered => {
  const messaging = settingsValue(offered.settings, 'messaging');
  const refs = [
    ...Object.values(offered.holders).flatMap(rows =>
      rows.flatMap(row => [row.secret_ref, row.secret_id])
    ),
    ...secretPaths('messaging', messaging).map(path =>
      path.reduce((found, key) => found?.[key], messaging)
    ),
    ...Object.values(offered.catalog?.servers ?? {}).flatMap(entry =>
      Object.values(/** @type {any} */ (entry).server?.env ?? {})
    ),
  ];

  return new Set(
    refs.flatMap(ref =>
      ref ? [isSecretRef(ref) ? refToId(String(ref)) : String(ref)] : []
    )
  );
};

/**
 * @param {Offered} offered - The backup
 * @param {RunningUse | null} current - What is in use
 * @returns {Candidate[]} Every credential that can be kept, in a fixed order
 */
const candidates = (offered, current) => {
  // Guarded settings stay where something is in use, so they say where it goes.
  const settings = current?.inUse ? current.settings : offered.settings;
  const named = namedSecrets(offered);
  const unused = offered.secrets
    .filter(
      secret =>
        !named.has(String(secret.id)) &&
        !isRecordMade(/** @type {any} */ (secret))
    )
    .map(secret => ({
      key: `secret/${secret.id}`,
      what: 'stored secret',
      name: `${secret.label || secret.id} (${secret.kind})`,
      to: [],
      secrets: [String(secret.id)],
    }));

  return [
    ...rowCandidates(offered, current, settings),
    ...settingsCandidates(
      offered,
      current?.inUse ? current.settings : new Map()
    ),
    ...serverCandidates(offered, current?.catalog),
    ...unused,
  ].toSorted((a, b) => a.key.localeCompare(b.key));
};

/**
 * @param {Candidate} candidate - One that can be kept
 * @returns {CredentialOffer} What a person is shown of it
 */
const shown = ({ key, what, name, to }) => ({ key, what, name, to });

/**
 * @param {Offered} offered - The backup
 * @param {RunningUse | null} current - What is in use
 * @returns {CredentialOffer[]} What a person is asked about
 */
export const listCredentials = (offered, current) =>
  candidates(offered, current)
    .filter(item => item.secrets.length > 0)
    .map(shown);

/**
 * @param {CredentialOffer[]} list - What a person was shown
 * @returns {string} Its digest, which their answer names
 */
export const listDigest = list =>
  createHash('sha256').update(JSON.stringify(list)).digest('hex');

/**
 * Somebody who comes back can use what is kept, so the question names them.
 *
 * @param {Queryable} db - The restored database, with its final people
 * @param {Row[]} owners - Who is here now: an empty installation has no other
 * @returns {Promise<PeopleAfter>} Who comes with the backup, and who goes
 */
const peopleAfter = async (db, owners) => {
  const after = await db.all(
    'SELECT id, name, roles FROM people ORDER BY name'
  );
  const here = new Set(owners.map(owner => owner.id));
  const there = new Set(after.map(person => person.id));

  return {
    back: after
      .filter(person => !here.has(person.id))
      .map(({ name, roles }) => ({
        name: String(name),
        roles: fromJson(roles, []),
      })),
    gone: owners
      .filter(owner => !there.has(owner.id))
      .map(owner => String(owner.name)),
  };
};

/**
 * @param {Queryable} db - The restored database
 * @param {SettingsSection} section - A section
 * @param {(value: any) => void} change - Changes it in place
 * @returns {Promise<void>}
 */
const changeSettings = async (db, section, change) => {
  const rows = await readSettings(db);
  const value = settingsValue(rows, section);
  change(value);
  const row = rows.get(section);
  await db.run(
    `INSERT INTO settings (key, value, version, updated_at) VALUES (?, ?, 1, ?)
     ON CONFLICT (key) DO UPDATE SET value = excluded.value, version = settings.version + 1`,
    [section, toJson(value), row?.updated_at ?? Date.now()]
  );
};

/**
 * @param {Queryable} db - The restored database
 * @param {Candidate} kept - A row that keeps its credential
 * @returns {Promise<string>} The row as the report names it
 */
const putRow = async (db, { table, row }) => {
  const holder = /** @type {(typeof HOLDERS)[number]} */ (
    HOLDERS.find(item => item.table === table)
  );
  const held = /** @type {Row} */ (row);
  await db.run(
    `UPDATE ${holder.table} SET ${holder.back.map(column => `${column} = ?`).join(', ')} WHERE id = ?`,
    [...holder.back.map(column => asText(held[column])), held.id]
  );

  // No project uses it before somebody chooses it: what watches a project
  // would send it by itself.
  if (holder.table === 'git_accounts') {
    for (const column of ['account_id', 'projects_account_id']) {
      await db.run(
        `UPDATE git_mappings SET ${column} = NULL WHERE ${column} = ?`,
        [held.id]
      );
    }
  }

  return nameOf(holder, held);
};

/**
 * @param {unknown} value - A column as another database returned it
 * @returns {any} It for this one
 */
const asText = value =>
  value && typeof value === 'object' ? toJson(value) : value;

/**
 * Switches off everything that would use a credential that stays.
 *
 * @param {Queryable} db - The restored database
 * @returns {Promise<void>}
 */
const switchOff = async db => {
  await changeSettings(db, 'orchestrator', value => {
    value.enabled = false;

    for (const instance of value.instances) {
      instance.enabled = false;
    }
  });
  await changeSettings(db, 'providers', value => {
    for (const provider of Object.values(value)) {
      /** @type {any} */ (provider).enabled = false;
    }
  });
  // A pool that is only stopped still asks GitHub for its runners.
  await db.run('UPDATE runner_pools SET status = ?', [toJson({ held: true })]);
};

/**
 * Gives chat channels and the voice service of the backup what was accepted,
 * switched off, and leaves the others without their credential.
 *
 * @param {Queryable} db - The restored database, with its final settings
 * @param {Candidate[]} all - What could be kept
 * @param {Set<string>} accepted - The keys that are
 * @returns {Promise<void>}
 */
const putChannels = async (db, all, accepted) => {
  const channels = all.filter(item => item.channel);
  const voice = all.find(item => item.voice);

  if (channels.length === 0 && !voice) {
    return;
  }

  await changeSettings(db, 'messaging', value => {
    for (const { key, channel } of channels) {
      const at = value.channels.findIndex(
        (/** @type {any} */ item) => item.id === channel.id
      );

      if (accepted.has(key)) {
        const off = { ...channel, enabled: false };

        if (at === -1) {
          value.channels.push(off);
        } else {
          value.channels[at] = off;
        }
      } else if (at !== -1) {
        value.channels[at] = {
          ...value.channels[at],
          secrets: {},
          enabled: false,
        };
      }
    }

    if (voice && accepted.has('voice')) {
      value.voice.openai = voice.voice;
      value.voice.transcriber = 'none';
    } else if (voice) {
      value.voice.openai.apiKey = null;
    }
  });
};

/**
 * Asks which credentials of the backup stay, and puts those back.
 *
 * @param {Queryable} db - The restored database, with its final settings
 * @param {Offered} offered - The backup as it was
 * @param {{ current: RunningUse | null, ask: (list: CredentialOffer[],
 * people: PeopleAfter) => Promise<CredentialOffer[]> }} restore - What is in
 * use, and who says yes: anything they return that is not on the list they are
 * given now is not kept
 * @returns {Promise<{ kept: CredentialOffer[], secrets: string[],
 * names: string[], settings: string[] }>} What stays, its secrets, the rows
 * as the report names them, and the guarded settings that are the backup's now
 */
export const keepOffered = async (db, offered, { current, ask }) => {
  const all = candidates(offered, current);
  const list = listCredentials(offered, current);
  /** @type {CredentialOffer[]} */
  let answer = [];

  if (list.length > 0) {
    const people = await peopleAfter(db, current?.owners ?? []);
    answer = await ask(list, people);
  }
  const kept = all.filter(
    item =>
      item.secrets.length > 0 &&
      answer.some(accepted => isDeepStrictEqual(accepted, shown(item)))
  );
  const names = [];

  for (const item of kept.filter(found => found.row)) {
    const name = await putRow(db, item);
    names.push(name);
  }

  await putChannels(db, all, new Set(kept.map(item => item.key)));

  if (kept.length > 0) {
    await switchOff(db);
  }

  const settings = [
    ...(kept.some(item => item.channel) ? ['messaging.channels'] : []),
    ...(kept.some(item => item.voice) ? ['messaging.voice.openai'] : []),
  ];

  return {
    kept: kept.map(shown),
    secrets: kept.flatMap(item => item.secrets),
    names,
    settings,
  };
};
