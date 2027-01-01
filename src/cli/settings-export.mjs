import { isBeyondRoles } from '#access/groups.mjs';
import { bootstrapFileSchema } from '#config/bootstrap-schema.mjs';
import { isPlainObject } from '#config/plain-object.mjs';
import { secretPaths, SETTINGS_SECTIONS } from '#config/settings.mjs';
import { invalid } from '#core/errors.mjs';
import { getAt, setAt } from '#core/value-path.mjs';
import { isLegacyCi } from '#services/merge-policy.mjs';
import { isFileProject } from '#services/projects.mjs';
import { isSecretRef } from '#services/secrets.mjs';

/** @import { Client, ExportOptions } from './types.d.ts' */

/**
 * An environment-variable placeholder for a secret that an export cannot
 * contain (e.g. `messaging.channels.telegram.secrets.botToken` becomes
 * `VESPIARY_MESSAGING_TELEGRAM_BOTTOKEN`), so the file can be imported
 * elsewhere with `env:`.
 *
 * @param {string[]} parts - The name's parts
 * @returns {string} The `env:` placeholder
 */
const envPlaceholder = parts => {
  const name = parts
    .join('_')
    .toUpperCase()
    .replaceAll(/[^A-Z0-9]+/g, '_')
    .replaceAll(/^_|_$/g, '');

  return `env:VESPIARY_${name}`;
};

/**
 * The placeholder name parts of a secret: list positions become the item's
 * id when it has one, and the `channels`/`secrets` keys are left out.
 *
 * @param {string} section - The settings section
 * @param {unknown} value - The section's value
 * @param {(string | number)[]} path - The secret's path in it
 * @returns {string[]} The parts
 */
const secretName = (section, value, path) => {
  const named = path.map((key, index) => {
    if (typeof key !== 'number') {
      return String(key);
    }

    const item = /** @type {any} */ (getAt(value, path.slice(0, index + 1)));

    return item?.id ? String(item.id) : String(key);
  });

  return [
    section,
    ...named.filter(part => part !== 'channels' && part !== 'secrets'),
  ];
};

/**
 * Every written settings section, with stored secrets replaced by `env:`
 * placeholders unless `withSecretRefs`. An unreadable section is left out:
 * its defaults, imported later, would delete what is stored.
 *
 * @param {Client} client - The daemon
 * @param {ExportOptions} options - Whether to keep secret refs, and who hears
 * of a section left out
 * @returns {Promise<Record<string, unknown>>} Section name → value
 */
const exportSettings = async (client, { withSecretRefs, warn }) => {
  const body = await client.get('/settings');
  /** @type {Record<string, unknown>} */
  const settings = {};

  for (const section of SETTINGS_SECTIONS) {
    const entry = body.sections?.[section];

    if (!entry || entry.version === 0) {
      continue;
    }

    if (entry.unreadable) {
      warn?.(
        `${section} settings left out: they come from a newer Vespiary. Update this node to export them`
      );
      continue;
    }

    const value = structuredClone(entry.value);

    for (const path of secretPaths(section, value)) {
      if (!withSecretRefs && isSecretRef(getAt(value, path))) {
        setAt(value, path, envPlaceholder(secretName(section, value, path)));
      }
    }

    settings[section] = value;
  }

  return settings;
};

/**
 * A project as a seed entry.
 *
 * @param {any} project - The project
 * @returns {Record<string, unknown>} The seed entry
 */
const projectSeed = project => {
  const { ci, ...otherOverrides } = project.providerOverrides ?? {};
  const legacy = isLegacyCi(ci);
  return {
    name: project.name,
    sourceKind: project.sourceKind,
    source: project.source,
    defaultBranch: project.defaultBranch,
    setupCommand: project.setupCommand,
    reviewInstall: project.reviewInstall,
    pushBranches: project.pushBranches,
    labels: project.labels,
    providerOverrides: legacy ? otherOverrides : project.providerOverrides,
    ...(legacy && { legacyCi: ci }),
    // Only "off" goes along: an import cannot turn it on.
    ...(project.orchestratorApproval?.own === false && {
      orchestratorApproves: false,
    }),
  };
};

/**
 * A person as a seed entry, their projects by name and without deleted ones:
 * an import refuses a project the instance does not have.
 *
 * @param {any} person - The person
 * @param {any[]} projects - Every project
 * @returns {Record<string, unknown>} The seed entry
 */
const personSeed = (person, projects) => ({
  name: person.name,
  roles: person.roles,
  aliases: person.aliases,
  description: person.description,
  permissions: person.permissions?.projects
    ? {
        ...person.permissions,
        projects: person.permissions.projects.flatMap(
          (/** @type {string} */ idOrName) =>
            projects.find(({ id }) => id === idOrName)?.name ??
            projects.find(({ name }) => name === idOrName)?.name ??
            []
        ),
      }
    : person.permissions,
  identities: person.identities,
  preferDm: person.preferDm,
});

/**
 * Says whose groups the document leaves out, and what an import makes of
 * them: it has room for one role and one list of actions.
 *
 * @param {any[]} people - The people
 * @param {ExportOptions['warn']} [warn] - Who hears of it
 * @returns {void}
 */
const warnOfGroups = (people, warn) => {
  for (const { name, groups } of people) {
    if (groups && isBeyondRoles(groups)) {
      warn?.(
        groups.length > 0
          ? `${name} is in groups, which are left out: imported elsewhere, they may do only what holds in all their projects`
          : `${name} is in no group, which the file cannot say: imported elsewhere, they may read what belongs to no project`
      );
    }
  }
};

/**
 * An account as a seed entry, its secret an `env:` placeholder.
 *
 * @param {any} account - The account
 * @returns {Record<string, unknown>} The seed entry
 */
const accountSeed = account => ({
  provider: account.provider,
  label: account.label,
  authKind: account.authKind,
  enabled: account.enabled,
  weight: account.weight,
  limits: account.limits,
  ...(account.authKind === 'cli_login'
    ? {}
    : {
        secret: envPlaceholder(['account', account.provider, account.label]),
      }),
});

/**
 * A seed document (the `seed:` shape of config.yaml) describing this
 * instance: written settings sections, projects, people and accounts.
 * Secrets are never exported: they become `env:` placeholders, or stay
 * `secret:<id>` refs (only meaningful on the same instance) with
 * `withSecretRefs`. Projects with a file remote are left out: an import
 * would stop at one, since its remote exists on this instance only. People
 * limited to one keep its name, and an import stops at a name it does not
 * know, so the warning says to add those projects first.
 *
 * @param {Client} client - The daemon
 * @param {ExportOptions} options - Whether to keep secret refs, and who hears
 * of what is left out
 * @returns {Promise<Record<string, unknown>>} The seed document
 */
export const exportSeed = async (client, options) => {
  const settings = await exportSettings(client, options);
  const projects = await client.get('/projects', { includeLegacyCi: true });
  const people = await client.get('/people');
  const accounts = await client.get('/accounts');
  const files = projects.projects.filter(isFileProject);

  if (files.length > 0) {
    const names = files.map((/** @type {any} */ project) => project.name);

    options.warn?.(
      `projects with a file remote left out: ${names.join(', ')}. An import cannot create them: add the remote and these projects on the other instance before you import`
    );
  }

  warnOfGroups(people.people, options.warn);

  return {
    settings,
    projects: projects.projects
      .filter((/** @type {any} */ project) => !isFileProject(project))
      .map(projectSeed),
    people: people.people.map((/** @type {any} */ person) =>
      personSeed(person, projects.projects)
    ),
    accounts: accounts.accounts.map(accountSeed),
  };
};

/**
 * Accepts a seed document or a whole bootstrap config with a `seed:` key.
 *
 * @param {unknown} document - The parsed file
 * @returns {any} The validated seed
 */
export const parseSeedDocument = document => {
  if (!isPlainObject(document)) {
    throw invalid('the import file must be a YAML/JSON mapping');
  }

  const seed = Object.hasOwn(document, 'seed') ? document.seed : document;
  const result = bootstrapFileSchema.shape.seed.safeParse(seed);

  if (!result.success) {
    throw invalid(`invalid seed document: ${result.error.message}`);
  }

  return result.data;
};
