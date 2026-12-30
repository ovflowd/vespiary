import assert from 'node:assert/strict';

import { addOwner } from '#test/services.mjs';

import { control } from '../control.mjs';
import { processProject } from '../processor.mjs';
import { entriesOf, lab, submitAll } from './queue-lab.mjs';

/** @import { TestServices } from '#test/types.d.ts' */
/** @import { Entry } from '../merge.mjs' */
/** @import { Job, Project } from '../../../services/models.d.ts' */
/** @import { ModuleContext } from '../../../types.d.ts' */
/** @import { QueueHooks } from './types.d.ts' */
/** @import { JobsService, QueueService, WebAuthnCredential } from '../../../services/types.d.ts' */
/** @import { SettingsEntry } from '../../../services/settings-types.d.ts' */

export const ADA = 'person:ada';

export const BEA = 'person:bea';

/** @param {TestServices} t - Services
 * @param {string} id - Owner
 * @param {string} [key] - Passkey
 * @returns {Promise<WebAuthnCredential>} The stored passkey.
 */
export const passkey = (t, id, key = `key-${id}`) =>
  t.services.webSessions.addCredential({
    id: key,
    userLabel: 'Laptop',
    personId: id,
    publicKey: Buffer.from('key'),
  });

/** Change the rule as the dashboard does once an owner confirmed.
 * @param {TestServices} t - Services
 * @param {object} rules - New values
 * @returns {Promise<SettingsEntry>} The saved setting.
 */
export const set = (t, rules) =>
  t.services.settings.update('landing', rules, {
    confirmLoosening: async () => {},
  });

/** Tested work that two owners with a passkey can approve.
 * @param {TestServices} t - Services
 * @param {object} [options] - The rule, queue settings and entries
 * @param {object} [options.rules] - Landing approval rule
 * @param {object} [options.policy] - Queue settings
 * @param {string[]} [options.names] - One entry each
 * @param {(grant:()=>Promise<unknown>)=>Promise<unknown>} [options.first] - What happens before the work is reviewed
 * @returns {Promise<{ t: TestServices; p: Project; ctx: ModuleContext; run: (...args: string[]) => Promise<string>; work: (...args: string[]) => Promise<string>; commit: (name: string, files: Record<string, string>) => Promise<string>; submit: (baseCommit: string, parentId?: string) => Promise<{ id: string; head: string; }>; review: ({ id, head }: { id: string; head: string; }, verdict?: string) => Promise<void>; publish: (name: string) => Promise<string>; drain: (id: string, replies?: { answers?: string[][]; verdict?: string; authorize?: () => Promise<void>; }) => Promise<{ entry: Entry; reviews: number; }>; serve: (reply?: (job: Job) => Promise<string | undefined>, hold?: (job: Job) => boolean) => Promise<void>; release: () => Promise<void>; hooks: QueueHooks; queue: QueueService; source: string; root: string; history: () => Promise<string>; jobs: JobsService; ids: Record<string, string>; passes: (count?: number) => Promise<void>; entry: (name?: string) => Promise<Entry>; approve: (actor: string, name?: string, key?: string) => Promise<void>; grant: () => Promise<void | { tip: string; outcome: string; explanation: string; }>; held: () => Promise<void>; }>} The services, project, queue context and runner.
 */
export const tested = async (
  t,
  { rules = { minApprovals: 2 }, policy = {}, names = ['one'], first } = {}
) => {
  const repo = await lab(t, { approvalMode: 'per-entry', ...policy });
  // The lab gives a standing approval of its own.
  await control(repo.ctx, { action: 'revoke', id: repo.p.id }, ADA, true);
  for (const id of ['ada', 'bea']) {
    await addOwner(t, id);
    await passkey(t, id);
  }
  await set(t, rules);
  const grant = () =>
    control(
      repo.ctx,
      { action: 'grant', id: repo.p.id, passkey: 'key-ada' },
      ADA,
      true
    );
  await first?.(grant);
  const ids = await submitAll(repo, names);

  /** @param {number} [count] - Leader passes and their workers */
  const passes = async (count = 8) => {
    for (let i = 0; i < count; i++) {
      await processProject(repo.ctx, repo.p);
      await repo.serve();
    }
  };
  /** @param {string} [name] - Which entry
   * @returns {Promise<Entry>} It */
  const entry = async (name = 'one') => {
    const entries = await entriesOf(repo);
    return /** @type {Entry} */ (entries.get(ids[name]));
  };
  /** @param {string} actor - Who presses the button
   * @param {string} [name] - Which entry
   * @param {string} [key] - With which passkey */
  const approve = async (actor, name = 'one', key = undefined) => {
    const { id, base: expected, candidate } = await entry(name);
    const input = /** @type {const} */ ({ action: 'approve', id });
    await control(
      repo.ctx,
      {
        ...input,
        expected,
        candidate,
        passkey: key ?? `key-${actor.slice(7)}`,
      },
      actor,
      true
    );
  };
  const main = () => repo.run('rev-parse', 'main');
  const base = await main();
  /** Nothing has landed. */
  const held = async () => {
    const tip = await main();
    assert.equal(tip, base, 'nothing landed');
  };
  await passes();

  return { ...repo, ids, passes, entry, approve, grant, held };
};
