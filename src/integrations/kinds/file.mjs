import { HOST_KEY_ALERT, SSH_KINDS } from '#sources/constants.mjs';
import { browseRemote } from '#sources/manager.mjs';

import {
  currentTest,
  integration,
  joinDetail,
  stampOf,
  testedStatus,
} from '../shared.mjs';

/** @import { TestDeps } from '../types.d.ts' */
/** @import { Services } from '#services/types.d.ts' */
/** @import { FileRemote } from '#sources/types.d.ts' */
/**
 * @import {
 *   IntegrationAdapter,
 *   IntegrationStatus,
 *   IntegrationUser,
 *   LastTest,
 *   ListContext,
 *   ListedIntegration,
 * } from '../types.d.ts'
 */

/**
 * Where a remote points: `user@host:port`, the Samba share, and the root
 * unless it is the login folder.
 *
 * @param {FileRemote} remote - The remote
 * @returns {string} The address
 */
const addressOf = remote => {
  const port = remote.port === null ? '' : `:${remote.port}`;
  const share = remote.share ? `/${remote.share}` : '';

  const root = remote.root === '.' ? '' : ` ${remote.root}`;

  return `${remote.user}@${remote.host}${port}${share}${root}`;
};

/**
 * The host key alert a pull or push raised for a remote since its pin and its
 * last test, if any: the remote answered with another key, so nothing works
 * until someone finds out why and pins it again.
 *
 * @param {Services} services - The events log
 * @param {FileRemote} remote - The remote
 * @param {LastTest | undefined} last - Its last test
 * @returns {Promise<string | null>} The alert's text, or null
 */
const hostKeyAlert = async (services, remote, last) => {
  if (!SSH_KINDS.includes(remote.kind)) {
    return null;
  }

  const alert = await services.eventsLog.latest('alert', {
    subjectId: remote.id,
  });

  if (
    alert?.data.kind !== HOST_KEY_ALERT ||
    alert.at < remote.updatedAt ||
    alert.at < (last?.at ?? 0)
  ) {
    return null;
  }

  return typeof alert.data.text === 'string'
    ? alert.data.text
    : 'its host key no longer matches the pin';
};

/**
 * Whether a remote works: an SSH remote cannot connect until its host key is
 * pinned, a step left to do, and fails once its server showed another key
 * since; else the last test says.
 *
 * @param {FileRemote} remote - The remote
 * @param {LastTest | undefined} last - Its last test
 * @param {string | null} alert - A host key alert since the pin and the test
 * @returns {{ status: IntegrationStatus, detail: string | null }} The status
 */
const remoteStatus = (remote, last, alert) => {
  if (SSH_KINDS.includes(remote.kind) && !remote.hostKey) {
    return {
      status: 'needs_setup',
      detail: `host key not pinned yet: \`vespiary integrations pin file:${remote.name}\``,
    };
  }

  if (alert) {
    return { status: 'failing', detail: alert };
  }

  return testedStatus(last) ?? { status: 'untested', detail: null };
};

/**
 * Lists the SFTP servers, SCP servers and Samba shares, with the file
 * projects importing from each. A project needs its remote, so it is never
 * detached: it must be removed first.
 *
 * @param {Services} services - File remotes and projects
 * @param {ListContext} context - The last tests
 * @returns {ReturnType<IntegrationAdapter['list']>} The integrations
 */
const list = async (services, { tests }) => {
  const remotes = await services.fileRemotes.list();
  const projects = await services.projects.list();
  /** @type {ListedIntegration[]} */
  const found = [];

  for (const remote of remotes) {
    // A pin, a new credential or a new address all move updatedAt.
    const stamp = stampOf([remote.updatedAt]);
    const last = currentTest(tests, `file:${remote.id}`, stamp);
    const alert = await hostKeyAlert(services, remote, last);
    const { status, detail } = remoteStatus(remote, last, alert);
    /** @type {IntegrationUser[]} */
    const users = projects
      .filter(project => project.remoteId === remote.id)
      .map(project => ({
        kind: 'project',
        id: project.id,
        name: project.name,
        detachable: false,
      }));

    found.push(
      integration({
        group: 'file',
        ref: remote.id,
        kind: remote.kind,
        name: remote.name,
        status,
        detail: joinDetail([
          addressOf(remote),
          remote.kind === 'smb' &&
            remote.protection === 'sign' &&
            'signed only',
          detail,
        ]),
        users,
        checkedAt: last?.at ?? null,
        stamp,
      })
    );
  }

  return found;
};

/** @type {IntegrationAdapter} */
export const fileIntegrations = {
  group: 'file',
  removeAction: 'source.remote.delete',
  list,

  /**
   * Lists the remote's root with its stored credential, as `projects
   * sources test` does.
   *
   * @param {TestDeps} deps - The sources' tools
   * @param {string} ref - The remote id
   * @returns {ReturnType<IntegrationAdapter['test']>} The outcome
   */
  async test(deps, ref) {
    const entries = await browseRemote(deps.sources(), ref, '');

    return { ok: true, detail: `${entries.length} entries in its root` };
  },

  /**
   * Nothing to detach: file projects cannot live without their remote.
   *
   * @returns {Promise<void>}
   */
  async detach() {},

  /**
   * Deletes a remote and its credential; the service refuses while a
   * project uses it.
   *
   * @param {Services} services - File remotes
   * @param {string} ref - The remote id
   * @returns {Promise<void>}
   */
  async remove(services, ref) {
    await services.fileRemotes.remove(ref);
  },
};
