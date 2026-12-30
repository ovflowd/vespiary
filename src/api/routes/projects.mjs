import { z } from 'zod';

import { grantsOf } from '#access/groups.mjs';
import { assertConfirmed } from '#access/sensitive.mjs';
import { conflict, forbidden, notFound } from '#core/errors.mjs';
import { installCommand } from '#git/install-command.mjs';
import { commitRoot } from '#git/queue/policy.mjs';
import { repositoryOf } from '#git/remote.mjs';
import { startProof } from '#git/rule-proof.mjs';
import { decision } from '#services/check-shadow.mjs';
import { withCi } from '#services/ci.mjs';
import { splitLegacyCheckSelection } from '#services/merge-policy.mjs';
import { createSchema } from '#services/projects.mjs';
import {
  ownerNewProjectFields,
  ownerProjectFields,
} from '#services/settings-owners.mjs';

import { audit } from '../audit.mjs';
import { authOf } from '../auth/caller.mjs';
import {
  requireAction,
  requireEverywhere,
  requireRead,
} from '../auth/guard.mjs';
import { assertMayIn, holdsEverywhere, principalOf } from '../auth/rights.mjs';
import { readScope, visibleProject } from '../auth/scope/visibility.mjs';
import { mountRoutes } from '../mount-routes.mjs';
import { checkProjectFolder, registerProject } from '../project-folders.mjs';
import { queryFlag } from '../query-schemas.mjs';
import { expectedVersion } from '../revision.mjs';
import { projectAction } from '../sensitive-words.mjs';
import { idParams, validate } from '../validation.mjs';
import { followupScope } from './followups.mjs';
import { confirmLoosening, ownerLoosening } from './landing-confirm.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify' */
/** @import { SensitiveAction } from '#access/sensitive.mjs' */
/** @import { Project } from '#services/types.d.ts' */
/** @import { Auth, RouteContext, RouteSpec } from '../types.d.ts' */

export const listQuery = z.object({ includeLegacyCi: queryFlag });
export const writeQuery = z.object({ restoreLegacyCheckSelection: queryFlag });

/** @param {FastifyRequest} request - Project write
 * @returns {boolean} Whether this is an authorized seed restore */
function restoreLegacy(request) {
  const { restoreLegacyCheckSelection } = validate(
    writeQuery,
    request.query,
    'query'
  );
  if (restoreLegacyCheckSelection && authOf(request).role !== 'admin') {
    throw forbidden(
      'Only a server admin may restore legacy check selection data'
    );
  }
  return restoreLegacyCheckSelection;
}

/**
 * Every project, for readers; the caller's, when it is limited to some.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<{ projects: unknown[] }>} The projects
 */
const listProjects = async (ctx, request) => {
  const { includeLegacyCi } = validate(listQuery, request.query, 'query');
  const auth = authOf(request);
  const projects = await ctx.services.projects.list({
    includeLegacyCi: includeLegacyCi && auth.role === 'admin',
  });
  const scope = await readScope(ctx.services, auth);

  const mains = await ctx.services.ci.mains();
  const checks = await ctx.services.followups.checks(
    followupScope(auth, scope)
  );
  return {
    projects: (scope
      ? projects.filter(project => scope.includes(project.id))
      : projects
    ).map(p => ({ ...withCi(p, mains), knownChecks: checks.get(p.id) })),
  };
};

/**
 * A project by id or name, with where its commits are on its Git host.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The project
 */
const getProject = async (ctx, request) => {
  const { id } = validate(idParams, request.params, 'params');

  const project = await visibleProject(ctx.services, authOf(request), id);
  const mains = await ctx.services.ci.mains(project.id);
  const install = await installCommand(ctx, project);
  const shown = withCi(project, mains);
  const red = await ctx.services.ci.red([project.id]);
  const repairsWait = await ctx.services.ci.repairsWait();
  return {
    ...shown,
    ...('ci' in shown && { ci: { ...shown.ci, red, repairsWait } }),
    commitRoot:
      project.sourceKind === 'git' ? commitRoot(project.source) : null,
    installCommand: install,
  };
};

/**
 * Refuses fields only an owner of the server sets.
 *
 * @param {string[]} fields - The ones the caller sets
 * @returns {void}
 */
const refuseOwnerFields = fields => {
  if (fields.length > 0) {
    throw forbidden(`only an owner may set ${fields.join(', ')}`);
  }
};

/**
 * Refuses a new project that a caller who is no owner of the server may not
 * add. A second project on a repository pushes to the same branches, so that
 * is for owners too.
 *
 * @param {RouteContext} ctx - The route context
 * @param {Auth} auth - The caller
 * @param {ReturnType<typeof createSchema.parse>} project - The project
 * @returns {Promise<void>}
 */
const assertMayAdd = async (ctx, auth, project) => {
  if (auth.role === 'admin') {
    return;
  }

  refuseOwnerFields(ownerNewProjectFields(project));

  const known = await ctx.services.projects.list();
  const repository = repositoryOf(project.source);
  const taken = known.some(
    other =>
      other.sourceKind === 'git' && repositoryOf(other.source) === repository
  );

  if (taken) {
    throw conflict(
      'a project is on this repository already: only an owner may add another'
    );
  }
};

/**
 * Adding a folder of this server as a project, or one with rules of its own.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<SensitiveAction | null>} The action
 */
const addsFolder = async (ctx, request) => {
  const seed = splitLegacyCheckSelection(request.body, restoreLegacy(request));
  const project = validate(createSchema, seed.input, 'project');

  // Before any passkey is asked for.
  await assertMayAdd(ctx, authOf(request), project);

  return projectAction(null, project);
};

/**
 * Creates a project; the service validates the body.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<unknown>} The project (201)
 */
const createProject = async (ctx, request, reply) => {
  const body = /** @type {any} */ (request.body ?? {});
  const auth = authOf(request);
  const restore = restoreLegacy(request);

  if (auth.role !== 'admin') {
    await assertMayAdd(ctx, auth, validate(createSchema, body, 'project'));
  }

  const project = await registerProject(ctx, body, {
    restoreLegacyCheckSelection: restore,
    confirmLoosening: ownerLoosening(ctx, auth),
  });

  await audit(ctx.services, request, {
    action: 'project.create',
    target: project.id,
    data: splitLegacyCheckSelection(body, restore).input,
  });

  reply.status(201);

  return project;
};

/**
 * Refuses a change of a project that a caller who is no owner of the server
 * may not make.
 *
 * @param {Auth} auth - The caller
 * @param {Project} before - The project as it is
 * @param {Record<string, unknown>} changes - The fields to change
 * @returns {void}
 */
const assertMayChange = (auth, before, changes) => {
  if (auth.role !== 'admin') {
    const everywhere = holdsEverywhere(auth, 'manage');

    refuseOwnerFields(
      ownerProjectFields(/** @type {any} */ (before), changes, everywhere)
    );
  }
};

/**
 * The check inside a change of a project: what is for owners needs a fresh
 * passkey, compared with the project as it is then.
 *
 * @param {ModuleContext} ctx - The route context
 * @param {Auth} auth - The caller
 * @returns {(before: Project, changes: Record<string, unknown>) => Promise<void>}
 * The check
 */
export const confirmedChange = (ctx, auth) => async (before, changes) => {
  assertMayChange(auth, before, changes);
  await assertConfirmed(ctx, auth, projectAction(before, changes));
};

/**
 * Updates a project; the service validates the body.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The project
 */
const updateProject = async (ctx, request) => {
  const { id } = validate(idParams, request.params, 'params');
  const body = /** @type {any} */ (request.body ?? {});
  const auth = authOf(request);
  const current = await visibleProject(ctx.services, auth, id);

  assertMayIn(auth, 'manage', current);
  const restore = restoreLegacy(request);

  // What the folder check below says of this server is for who may set it.
  if (auth.role !== 'admin' && body.source !== undefined) {
    assertMayChange(auth, current, { source: body.source });
  }

  // A project that already has this folder keeps it.
  if (
    current.sourceKind === 'path' &&
    typeof body.source === 'string' &&
    body.source !== current.source
  ) {
    await checkProjectFolder(ctx.config, body.source);
  }

  const { rules } = /** @type {any} */ (current.providerOverrides);
  const project = await ctx.services.projects.update(current.id, body, {
    restoreLegacyCheckSelection: restore,
    revision: expectedVersion(request),
    check: confirmedChange(ctx, auth),
    confirmLoosening: ownerLoosening(ctx, auth),
  });

  await audit(ctx.services, request, {
    action: 'project.update',
    target: project.id,
    data: {
      .../** @type {Record<string, unknown>} */ (
        splitLegacyCheckSelection(body, restore).input
      ),
      ...(rules && { rulesBefore: rules }),
    },
  });

  return project;
};

/**
 * Deletes a project, which only its owners may, and audits it under its name.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - The reply
 * @returns {Promise<void>}
 */
const deleteProject = async (ctx, request, reply) => {
  const { id } = validate(idParams, request.params, 'params');
  const auth = authOf(request);
  const found = await visibleProject(ctx.services, auth, id);

  // By id alone, as ever: a name may be another project's by now.
  if (found.id !== id) {
    throw notFound(`project ${id} not found`);
  }

  assertMayIn(auth, 'own', found);

  // Who also manages every project could add it again under a looser rule.
  const canAddAgain = auth.role !== 'admin' && holdsEverywhere(auth, 'manage');
  const project = await ctx.services.projects.remove(id, {
    confirmLoosening: canAddAgain ? undefined : confirmLoosening(ctx, auth),
  });
  await audit(ctx.services, request, {
    action: 'project.delete',
    target: project.id,
    data: { name: project.name },
  });

  reply.status(204);
};

/**
 * @param {Auth} auth - Request identity
 * @param {Project} project - Visible project
 * @returns {boolean} A person with the built-in project role */
function canDecideCheck(auth, project) {
  return (
    auth.via === 'web' &&
    (auth.role === 'admin' ||
      grantsOf(principalOf(auth)).some(
        g =>
          (g.group === 'owner' || g.group === 'admin') &&
          (!g.projects ||
            g.projects.includes(project.id) ||
            g.projects.includes(project.name))
      ))
  );
}

/** @param {RouteContext} ctx - Daemon
 * @param {FastifyRequest} request - Scoped read
 * @returns {Promise<unknown>} Last observed rules and proof */
async function listRules(ctx, request) {
  const { id } = validate(idParams, request.params, 'params');
  const auth = authOf(request);
  const project = await visibleProject(ctx.services, auth, id);
  const rules = await ctx.services.projects.checkRules(project.id);
  return { rules, canDecide: canDecideCheck(auth, project) };
}

/** @param {RouteContext} ctx - Daemon
 * @param {FastifyRequest} request - Confirmed decision
 * @returns {Promise<unknown>} Updated rules */
async function decideRule(ctx, request) {
  const auth = authOf(request);
  if (auth.via !== 'web') {
    throw forbidden('A project admin must confirm with a passkey');
  }
  const { id } = validate(idParams, request.params, 'params');
  const change = validate(decision, request.body, 'decision');
  const project = await visibleProject(ctx.services, auth, id);
  /** @param {Project} current - Locked project */
  const confirm = async current => {
    assertMayIn(auth, 'manage', current);
    if (!canDecideCheck(auth, current)) {
      throw forbidden('A project admin must confirm with a passkey');
    }
    await assertConfirmed(ctx, auth, {
      line: 'landing',
      sessionOnly: true,
      sentence: `Confirm ${change.action} for a check rule in ${current.name}`,
    });
  };
  if (change.action === 'probe') {
    await startProof(ctx, project, change.digest, confirm);
  } else {
    await ctx.services.projects.decideCheck(project.id, change, confirm);
  }
  await audit(ctx.services, request, {
    action: 'project.check-rule',
    target: project.id,
    data: change,
  });
  return listRules(ctx, request);
}

/** @type {RouteSpec[]} */
const ROUTES = [
  {
    method: 'GET',
    url: '/projects/:id/check-rules',
    preHandler: requireRead(),
    handler: listRules,
  },
  {
    method: 'POST',
    url: '/projects/:id/check-rules',
    preHandler: requireAction('manage'),
    sensitive: { lines: ['landing'] },
    handler: decideRule,
  },
  {
    method: 'GET',
    url: '/projects',
    preHandler: requireRead(),
    handler: listProjects,
  },
  {
    method: 'GET',
    url: '/projects/:id',
    preHandler: requireRead(),
    handler: getProject,
  },
  {
    method: 'POST',
    url: '/projects',
    preHandler: requireEverywhere('manage'),
    sensitive: { lines: ['commands', 'landing'], action: addsFolder },
    handler: createProject,
  },
  {
    method: 'PATCH',
    url: '/projects/:id',
    preHandler: requireAction('manage'),
    // Compared with the project as it is, inside the write.
    sensitive: { lines: ['commands', 'landing'] },
    handler: updateProject,
  },
  {
    method: 'DELETE',
    url: '/projects/:id',
    preHandler: requireAction('own'),
    // Only for a project with a landing approval rule of its own.
    sensitive: { lines: ['landing'] },
    handler: deleteProject,
  },
];

/**
 * Projects: the repositories and folders jobs run in.
 *
 * @param {FastifyInstance} app - The /api/v1 scope
 * @param {RouteContext} ctx - The route context
 * @returns {Promise<void>}
 */
export const registerProjectRoutes = async (app, ctx) => {
  mountRoutes(app, ctx, ROUTES);
};
