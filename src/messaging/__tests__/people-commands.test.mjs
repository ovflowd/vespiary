import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { createProject, createTestServices } from '#test/services.mjs';

import { dispatchChatCommand } from '../commands.mjs';
import { parseCommand } from '../intent.mjs';

/** @import { Person } from '#services/types.d.ts' */

/** @type {Awaited<ReturnType<typeof createTestServices>>} */
let t;
/** @type {Record<string, Person>} */
let people;

/**
 * Runs a chat line as a person on WhatsApp.
 *
 * @param {string} who - Key in `people`
 * @param {string} line - The message, with its slash
 * @returns {Promise<string>} The answer
 */
const run = async (who, line) => {
  const person = people[who];
  const command = parseCommand(line);
  assert.ok(person && command);
  const fresh = await t.services.people.get(person.id);
  const output = await dispatchChatCommand(
    {
      services: t.services,
      person: fresh,
      platform: 'whatsapp',
      channelId: 'wa',
      now: t.clock.now(),
    },
    command
  );

  return output ?? '';
};

describe('people chat commands', () => {
  beforeEach(async () => {
    t = await createTestServices();
    await createProject(t.services, 'web');
    const olga = await t.services.people.create({
      name: 'Olga',
      roles: ['owner'],
    });
    const mel = await t.services.people.create({
      name: 'Mel',
      roles: ['member'],
    });
    people = { olga, mel };
  });
  afterEach(() => t.cleanup());

  it('are for owners only', async () => {
    const refused = await run('mel', '/people');
    assert.match(refused, /needs the owner role/);
    const help = await run('mel', '/help');
    assert.doesNotMatch(help, /\/trust/);
    const ownerHelp = await run('olga', '/help');
    assert.match(ownerHelp, /\/trust/);
  });

  it('trusts a phone number as a new person, then links another to them', async () => {
    const added = await run('olga', '/trust +49 1511 bob');
    assert.match(added, /Usage|Unknown role/);
    const created = await run('olga', '/trust +491511 Bob');
    assert.match(created, /Added \*\*Bob\*\* on WhatsApp: member/);
    const bob = await t.services.people.findByIdentity('whatsapp', '491511');
    assert.equal(bob?.name, 'Bob');
    const linked = await run('olga', '/trust 491512 bob');
    assert.match(linked, /Linked \*\*Bob\*\*/);
    const taken = await run('olga', '/trust 491512 Mel');
    assert.match(taken, /Could not do that: .*already belongs to Bob/);
    const approver = await run('olga', '/trust 491513 Ann approver');
    assert.match(approver, /Ann\*\* on WhatsApp: approver/);
    const usage = await run('olga', '/trust 4915');
    assert.match(usage, /Usage/);
    const badRole = await run('olga', '/trust 4915 Cy emperor');
    assert.match(badRole, /Unknown role `emperor`/);
  });

  it('manages aliases and a description, and shows them without ids', async () => {
    await t.services.people.link(people.mel?.id ?? '', 'whatsapp', '4917');
    const aliased = await run('olga', '/alias Mel Melanie M');
    assert.match(aliased, /Mel\*\* is also Melanie, M/);
    const described = await run(
      'olga',
      '/describe melanie Runs QA.  May ask about releases.'
    );
    assert.match(described, /Description of \*\*Mel\*\* saved/);
    const shown = await run('olga', '/person M');
    assert.match(shown, /aka Melanie, M/);
    assert.match(shown, /Description: Runs QA. {2}May ask about releases./);
    assert.match(shown, /Linked on: WhatsApp/);
    assert.doesNotMatch(shown, /4917/);
    const unaliased = await run('olga', '/unalias Mel m');
    assert.match(unaliased, /aliases: Melanie/);
    const cleared = await run('olga', '/describe Mel -');
    assert.match(cleared, /cleared/);
    const listed = await run('olga', '/people');
    assert.match(listed, /\*\*People\*\* \(2\)/);
    assert.match(
      listed,
      /\*\*Mel\*\* \(aka Melanie\): member; may ask, request/
    );
    const missing = await run('olga', '/alias Mel');
    assert.match(missing, /Usage/);
    const nobody = await run('olga', '/person');
    assert.match(nobody, /Usage/);
  });

  it('sets and clears permissions', async () => {
    const set = await run(
      'olga',
      '/allow Mel ask,request projects=web chats=group'
    );
    assert.match(set, /Mel\*\* may ask, request; projects web; groups only/);
    const mel = await t.services.people.get('Mel');
    assert.deepEqual(mel.permissions, {
      actions: ['ask', 'request'],
      projects: ['web'],
      chats: ['group'],
      channels: null,
    });
    const none = await run('olga', '/allow Mel none channels=wa');
    assert.match(
      none,
      /may nothing; every project; DMs and groups; channels wa/
    );
    const reset = await run('olga', '/allow Mel default');
    assert.match(reset, /may ask, request; every project/);
    const owner = await run('olga', '/allow Olga none');
    assert.match(owner, /an owner may always do everything/);
    const badAction = await run('olga', '/allow Mel fly');
    assert.match(badAction, /Unknown permission `fly`/);
    const badOption = await run('olga', '/allow Mel ask colour=red');
    assert.match(badOption, /Unknown option/);
    const badProject = await run('olga', '/allow Mel ask projects=nope');
    assert.match(badProject, /unknown project nope/);
    const usage = await run('olga', '/allow Mel');
    assert.match(usage, /Usage/);
  });

  it('lets queue permissions follow a person, not only their role', async () => {
    const job = await t.services.queue.enqueue(
      { project: 'web', title: 'x', prompt: 'p' },
      { by: 'test' }
    );
    const refused = await run('mel', `/park ${job.id}`);
    assert.match(refused, /needs the queue permission/);
    await t.services.people.update('Mel', {
      permissions: { actions: ['queue'], projects: ['web'] },
    });
    const parked = await run('mel', `/park ${job.id}`);
    assert.match(parked, /Parked/);
    await createProject(t.services, 'api');
    const other = await t.services.queue.enqueue(
      { project: 'api', title: 'y', prompt: 'p' },
      { by: 'test' }
    );
    const outside = await run('mel', `/cancel ${other.id}`);
    assert.equal(outside, `No job \`${other.id}\`.`);
    const stored = await t.services.jobs.get(other.id);
    assert.equal(stored.state, 'queued');
  });
});
