/**
 * Every address a credential can be sent to, for somebody who is asked whether
 * to keep it: those of its row, and those that settings add.
 */
import { shownAddress, shownText } from '#core/url.mjs';
import { apiBase, installationBase } from '#git/hosts.mjs';
import { VOICE_OPENAI_BASE } from '#messaging/constants.mjs';
import { telegramApiRoot } from '#messaging/telegram-api.mjs';
import { GITHUB_API } from '#runners/github/constants.mjs';
import { fromJson } from '#store/columns.mjs';

import { toAccount } from './git-records.mjs';
import { STORED_SCHEMAS } from './settings-guard.mjs';
import { protectedChannelOptions } from './settings-owners.mjs';

/** @import { SettingsSection } from '#config/types.d.ts' */
/** @import { Row } from '#store/types.d.ts' */

/** An environment variable or a chat option that may say where to connect. */
const ADDRESS =
  /url|uri|host|server|endpoint|proxy|base|api|port|gateway|region|domain|socket|:\/\//i;

const FILE_PORTS = { sftp: 22, scp: 22, smb: 445 };

/**
 * @param {Map<string, Row>} rows - Settings rows
 * @param {SettingsSection} section - One of them
 * @returns {any} What the daemon reads from it
 */
export const settingsValue = (rows, section) => {
  const schema = STORED_SCHEMAS[section];
  const row = rows.get(section);
  const parsed = schema.safeParse(
    row ? fromJson(row.value, undefined) : undefined
  );

  return parsed.success ? parsed.data : schema.parse(undefined);
};

/** A name whose value is a credential, such as `--api-key` or `API_TOKEN`. */
const CREDENTIAL =
  /(?:token|secret|key|password|passwd|credential|authorization|header|cookie)s?$/i;

/**
 * @param {string} name - Of a variable or an option
 * @param {unknown} value - Its value
 * @returns {string} Both, without the value of a credential
 */
const assigned = (name, value) => {
  const text =
    typeof value === 'string'
      ? shownText(value)
      : JSON.stringify(value, (_key, item) =>
          typeof item === 'string' ? shownText(item) : item
        );

  return CREDENTIAL.test(name) && !text.includes('://')
    ? `${name} (set)`
    : `${name}=${text}`;
};

/**
 * @param {string[]} args - Arguments of a program
 * @returns {string} Them in one line, without the value of a credential
 */
const shownArgs = args =>
  args
    .map((arg, index) => {
      const [, flag, value = ''] = /^(-[^=\s]*)=(.*)$/s.exec(arg) ?? [];

      if (flag) {
        return assigned(flag, value);
      }

      const before = args[index - 1] ?? '';
      const hidden =
        before.startsWith('-') &&
        CREDENTIAL.test(before) &&
        !arg.startsWith('-') &&
        !arg.includes('://');

      return hidden ? '(set)' : shownText(arg);
    })
    .join(' ');

/**
 * @param {string} name - Of a variable or an option
 * @param {unknown} value - Its value
 * @returns {boolean} Whether it may say where to connect
 */
const isAddress = (name, value) =>
  ADDRESS.test(name) || ADDRESS.test(String(value));

/**
 * Where a provider account's credential goes: to the provider, and wherever
 * the settings of the provider send it.
 *
 * @param {Row} row - The account
 * @param {Map<string, Row>} settings - The settings that will apply
 * @returns {string[]} The addresses, and what else runs with it
 */
const account = ({ provider }, settings) => {
  const id = String(provider);
  const set = settingsValue(settings, 'providers')[id] ?? {};
  const usual = /** @type {any} */ (STORED_SCHEMAS.providers.parse(undefined));
  const env = Object.entries(set.env ?? {}).map(([name, value]) =>
    isAddress(name, value) ? assigned(name, value) : `${name} (set)`
  );
  const command =
    set.command && set.command !== usual[id]?.command
      ? [assigned('command', set.command)]
      : [];
  const args = set.extraArgs?.length
    ? [`extraArgs=${shownArgs(set.extraArgs)}`]
    : [];

  return [`the ${id} service`, ...env.toSorted(), ...command, ...args];
};

/**
 * @param {Row} row - A Git account
 * @returns {string[]} Its API, its installation and its host
 */
const gitAccount = row => {
  const host = String(row.host);

  if (row.method === 'ssh') {
    return [host];
  }

  const held = toAccount(row);
  const urls = [apiBase(held), installationBase(held)];

  const shown = urls.flatMap(url =>
    url ? [shownAddress(url).replace(/\/$/, '')] : []
  );

  return [...new Set([...shown, host])];
};

/**
 * @param {Row} row - A file remote
 * @returns {string[]} Its host and port
 */
const fileRemote = ({ kind, host, port }) => [
  `${kind}://${host}:${port ?? FILE_PORTS[/** @type {keyof typeof FILE_PORTS} */ (kind)]}`,
];

/**
 * @param {Row} row - A runner pool
 * @returns {string[]} The service its runners register with
 */
const runnerPool = ({ kind, options }) => {
  if (kind !== 'github') {
    return [`the ${kind} service`];
  }

  const { scope } = fromJson(options, {});

  return [scope ? `${GITHUB_API} (${scope})` : GITHUB_API];
};

/** @returns {string[]} None: a signing key stays on this server */
const gitProfile = () => [];

/** By table. */
const ROWS = {
  accounts: account,
  git_accounts: gitAccount,
  git_profiles: gitProfile,
  file_remotes: fileRemote,
  runner_pools: runnerPool,
};

/**
 * @param {keyof typeof ROWS} table - Where the row is
 * @param {Row} row - A row that holds a credential
 * @param {Map<string, Row>} settings - The settings that will apply
 * @returns {string[]} Where the credential can go
 */
export const rowAddresses = (table, row, settings) =>
  ROWS[table](row, settings);

/**
 * @param {any} channel - A chat channel
 * @returns {string[]} The servers it talks to
 */
export const channelAddresses = channel => [
  channel.platform === 'telegram'
    ? shownAddress(telegramApiRoot(channel.options))
    : `the ${channel.platform} service`,
  ...protectedChannelOptions(undefined, channel)
    .filter(name => isAddress(name, channel.options[name]))
    .map(name => assigned(name, channel.options[name]))
    .toSorted(),
];

/**
 * @param {{ baseUrl: string | null }} voice - The voice service
 * @returns {string} Its address
 */
export const voiceAddress = ({ baseUrl }) =>
  shownAddress(baseUrl ?? VOICE_OPENAI_BASE);

/**
 * @param {any} server - An MCP server
 * @returns {string} Its URL, or the command that gets the credential
 */
export const serverAddress = ({ url, command, args }) =>
  url ? shownAddress(url) : shownArgs([command, ...args].map(String));
