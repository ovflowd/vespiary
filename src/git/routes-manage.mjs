import {
  addAccount,
  listAccounts,
  removeAccount,
  testAccountRoute,
  updateAccount,
} from './account-routes.mjs';
import {
  cancelDevice,
  deviceQr,
  pollDevice,
  startDevice,
} from './device-routes.mjs';
import { listMappings, removeMapping, setMapping } from './mapping-routes.mjs';
import {
  addProfile,
  checkProfileRoute,
  listProfiles,
  removeProfile,
  updateProfile,
} from './profile-routes.mjs';
import {
  removeProjectToken,
  setProjectsAccount,
  setProjectToken,
  testProjectToken,
} from './project-accounts.mjs';
import { GIT_ACTIONS } from './sensitive-actions.mjs';

/** @import { RouteSpec } from '#api/types.d.ts' */
/** @import { GitRouteContext } from './routes.mjs' */

/**
 * The account, device sign-in, profile and mapping routes.
 *
 * @param {{ admin: RouteSpec<GitRouteContext>['preHandler'], read: RouteSpec<GitRouteContext>['preHandler'], whole: RouteSpec<GitRouteContext>['preHandler'] }}
 * guards - The admin and read preHandlers, and the read one that keeps out
 * a person limited to some projects, for reads that name every project
 * @returns {RouteSpec<GitRouteContext>[]} The routes
 */
export const manageRoutes = ({ admin, read, whole }) =>
  /** @type {const} */ ([
    ['GET', '/git/accounts', whole, listAccounts],
    ['POST', '/git/accounts', admin, addAccount],
    ['PATCH', '/git/accounts/:id', admin, updateAccount],
    ['DELETE', '/git/accounts/:id', admin, removeAccount],
    ['POST', '/git/accounts/:id/test', admin, testAccountRoute],
    ['POST', '/git/device', admin, startDevice],
    ['POST', '/git/device/:id/poll', admin, pollDevice],
    ['GET', '/git/device/:id/qr', admin, deviceQr],
    ['DELETE', '/git/device/:id', admin, cancelDevice],
    ['GET', '/git/profiles', read, listProfiles],
    ['POST', '/git/profiles', admin, addProfile],
    ['PATCH', '/git/profiles/:id', admin, updateProfile],
    ['DELETE', '/git/profiles/:id', admin, removeProfile],
    ['POST', '/git/profiles/:id/check', admin, checkProfileRoute],
    ['GET', '/git/mappings', whole, listMappings],
    ['PUT', '/git/mappings/:project', admin, setMapping],
    ['DELETE', '/git/mappings/:project', admin, removeMapping],
    ['PUT', '/git/mappings/:project/tokens/:use', admin, setProjectToken],
    ['DELETE', '/git/mappings/:project/tokens/:use', admin, removeProjectToken],
    [
      'POST',
      '/git/mappings/:project/tokens/:use/test',
      admin,
      testProjectToken,
    ],
    [
      'PUT',
      '/git/mappings/:project/projects-account',
      admin,
      setProjectsAccount,
    ],
  ]).map(([method, url, preHandler, handler]) => ({
    method,
    url,
    preHandler,
    sensitive: GIT_ACTIONS[`${method} ${url}`],
    handler,
  }));
