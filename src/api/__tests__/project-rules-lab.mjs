// A daemon with the people the tests of a project's own landing rule ask as.
import { openStore } from '#store/index.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { routeModules } from '#test/route-modules.mjs';
import { createTestSchema, PG_URL } from '#test/stores.mjs';

import { testSession } from '../auth/__tests__/session-case.mjs';

/** @import { TestDaemon } from '#test/types.d.ts' */
/** @typedef {Record<string, string>} Headers */
/** @typedef {{ status: number, body: any }} Answer */
/** @typedef {{ d: TestDaemon, url?: string, site: string, other: string, max: string, nina: string, dev: string, pia: string, vic: string }} Lab */

const ORIGIN = 'https://hive.example';
export const SOURCE = 'https://git.example.test/a/site.git';
export const DEFAULTS = {
  minApprovals: 1,
  countOwnApprovals: false,
  orchestratorApproves: false,
};

let sessions = 0;
let host = 0;

/** @param {Lab} lab - The daemon
 * @param {Headers} headers - Who asks
 * @param {{ method?: 'PATCH'|'PUT'|'POST'|'DELETE', url: string, body?: unknown }} request - What
 * @returns {Promise<Answer>} The answer */
export const send = async ({ d }, headers, { method = 'PATCH', url, body }) => {
  const response = await d.daemon.server.app.inject({
    method,
    url,
    remoteAddress: `198.51.100.${++host % 250}`,
    ...(body === undefined
      ? { headers }
      : {
          headers: { ...headers, 'content-type': 'application/json' },
          payload: JSON.stringify(body),
        }),
  });

  return {
    status: response.statusCode,
    body: response.body ? JSON.parse(response.body) : undefined,
  };
};

/** @param {Lab} lab - The daemon
 * @param {string} person - Who
 * @returns {Promise<Headers>} Them, just signed in */
export const signIn = async ({ d }, person) => {
  const { headers } = await testSession(d.services, {
    credentialId: `cred-${++sessions}`,
    personId: person,
    userLabel: 'Laptop',
  });

  return { ...headers, origin: ORIGIN };
};

/** @param {Lab} lab - The daemon
 * @param {Headers} headers - Who asks
 * @param {Record<string, unknown> | undefined} rules - The project's own rule,
 * none to remove it
 * @param {string} [project] - Which, `site` by default
 * @returns {Promise<Answer>} The answer */
export const setRules = (lab, headers, rules, project = lab.site) =>
  send(lab, headers, {
    url: `/api/v1/projects/${project}`,
    body: { providerOverrides: { rules } },
  });

/** @param {Lab} lab - The daemon
 * @param {Headers} headers - Who asks
 * @param {boolean | null} on - The project's own value
 * @param {string} [project] - Which, `site` by default
 * @returns {Promise<Answer>} The answer */
export const setSwitch = (lab, headers, on, project = lab.site) =>
  send(lab, headers, {
    method: 'PUT',
    url: `/api/v1/projects/${project}/orchestrator-approval`,
    body: { on },
  });

/** @param {Lab} lab - The daemon
 * @returns {Promise<{ rules: unknown, source: string }>} What `site` holds */
export const stored = async ({ d, site }) => {
  const found = await d.services.projects.get(site);
  const { rules } = /** @type {any} */ (found.providerOverrides);

  return { rules, source: found.source };
};

/** @param {Lab} lab - Whose sessions lose their fresh confirmation */
export const age = async ({ d, url }) => {
  const store = url
    ? openStore({ driver: 'postgres', url })
    : openStore({ driver: 'sqlite', path: d.daemon.ctx.paths.db });
  try {
    await store.run('UPDATE web_sessions SET created_at = ?', [
      Date.now() - 11 * 60_000,
    ]);
  } finally {
    await store.close();
  }
};

/** An owner; an owner, an admin and a developer of `site`; an admin of every
 * project and a reader of it.
 * @param {TestDaemon} d - A new daemon
 * @returns {Promise<Lab>} It with them */
const staff = async d => {
  const { people, projects, settings } = d.services;
  await settings.update('dashboard', { origins: [ORIGIN] });
  await settings.update('landing', DEFAULTS);
  /** @param {string} name - A git project
   * @param {string} source - Its repository
   * @returns {Promise<string>} Its id */
  const add = async (name, source) => {
    const { id } = await projects.create({ name, sourceKind: 'git', source });
    return id;
  };
  const site = await add('site', SOURCE);
  const other = await add('other', 'https://git.example.test/a/other.git');
  /** @param {string} name - Who joins
   * @param {object} rights - Their roles or groups
   * @returns {Promise<string>} Who joined */
  const join = async (name, rights) => {
    const { id } = await people.create({ name, ...rights });
    await testSession(d.services, {
      credentialId: `cred-${++sessions}`,
      personId: id,
      userLabel: name,
    });
    return id;
  };
  await join('Olga', { roles: ['owner'] });
  // Sees the other project, and may approve there, without managing it.
  const max = await join('Max', {
    groups: [
      { group: 'admin', projects: [site] },
      { group: 'developer', projects: [other] },
    ],
  });
  const pia = await join('Pia', {
    groups: [{ group: 'owner', projects: [site] }],
  });
  const vic = await join('Vic', {
    groups: [{ group: 'read', projects: null }],
  });
  const nina = await join('Nina', {
    groups: [{ group: 'admin', projects: null }],
  });
  const dev = await join('Dev', {
    groups: [{ group: 'developer', projects: [site] }],
  });

  return { d, site, other, max, nina, dev, pia, vic };
};

/** @param {string} driver - `sqlite` or `postgres`
 * @param {AsyncDisposableStack} resources - Takes what to clean up
 * @returns {Promise<Lab>} A daemon with its people */
export const start = async (driver, resources) => {
  /** @type {Record<string, string>} */
  const env = {};
  if (driver === 'postgres') {
    const schema = await createTestSchema(String(PG_URL));
    resources.use(schema);
    env.VESPIARY_STORE_URL = schema.url;
  }
  const d = await startTestDaemon({ modules: routeModules(), env });
  resources.use(d);
  const lab = await staff(d);

  return { ...lab, url: env.VESPIARY_STORE_URL };
};
