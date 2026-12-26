import assert from 'node:assert/strict';
import { it } from 'node:test';

import { memoryCommand } from '#api/routes/memories.mjs';
import { approveMemory } from '#test/memories.mjs';
import { createProject, createTestServices } from '#test/services.mjs';

/** @import {TestServices} from '#test/types.d.ts' */
/** @import { Job } from '../types.d.ts' */

const owner = /** @type {const} */ ({
  actor: 'cli',
  role: 'admin',
  via: 'socket',
});

/** What four jobs wrote about one fact, and what others wrote near it. */
const notes = {
  first: {
    title: 'Use #test/socket.mjs for Unix socket fixtures',
    body: "The gate keeps Node TMPDIR at its real path for ancestry checks and provides VESPIARY_SOCKET_TMPDIR as a short alias. Use socketPath(fixtureDir, 'socket') from #test/socket.mjs for listen paths under TMPDIR. Joining directly can fail with EINVAL in job scratch.",
    tags: ['gate'],
  },
  second: {
    title: 'Short paths for Unix sockets in test fixtures',
    body: "Gate workers can have a TMPDIR longer than a Unix socket address. Use socketPath(dir, 'socket') from #test/socket.mjs for sockets inside fixture directories. The gate sets VESPIARY_SOCKET_TMPDIR to a short alias for the same scratch directory.",
    tags: ['tests'],
  },
  near: {
    title: 'Tests: socket paths and cleanup',
    body: 'Unix socket paths are limited to about 100 characters: use short private paths for tmux and daemon sockets. A test must stop every daemon and child process and wait for exit before removing its temp tree, and use rm with retries, otherwise CI fails with ENOTEMPTY.',
  },
  other: {
    title: 'Writing commit messages',
    body: 'Start a commit message with a verb and say what changed for a reader of the log. Name the reason in the body, wrap it at 72 characters, and leave the list of files to Git.',
  },
};

/** @param {TestServices['services']} s - Services
 * @param {Parameters<typeof memoryCommand>[1]} caller - Author
 * @param {Record<string,unknown>} note - Text and place
 * @returns {Promise<string>}
 */
const add = async (s, caller, note) => {
  const made = await memoryCommand(s, caller, {
    action: 'create',
    scope: 'project',
    ...note,
  });
  assert.ok('ids' in made);
  return made.ids[0];
};

/** @param {TestServices['services']} s - Services
 * @param {Record<string,unknown>} [query] - Filters
 * @param {Parameters<typeof memoryCommand>[1]} [caller] - Reader
 * @returns {Promise<Extract<Awaited<ReturnType<typeof memoryCommand>>,
 * { total: number }>['items']>} */
const list = async (s, query = {}, caller = owner) => {
  const found = await memoryCommand(s, caller, { action: 'list', ...query });
  assert.ok('total' in found);
  return found.items;
};

/** @param {TestServices} t - Services
 * @param {string} name - Project of the job
 * @returns {Promise<{ projectId: string, job: Job,
 * worker: { actor: string, role: "agent", via: "token", scope: `job:${string}`, tokenId: string } }>} */
const setup = async (t, name) => {
  const { services: s } = t;
  const project = await createProject(s, name);
  const job = await s.queue.enqueue(
    { project: project.id, title: 'Build the gate', prompt: 'Build' },
    { by: 'cli' }
  );
  const token = await s.tokens.create({
    label: `job ${job.id}`,
    role: 'agent',
    scope: `job:${job.id}`,
  });
  const worker = /** @type {const} */ ({
    actor: `token:job ${job.id}`,
    role: 'agent',
    via: 'token',
    scope: `job:${job.id}`,
    tokenId: token.id,
  });
  return { projectId: project.id, job, worker };
};

it('marks a suggestion that nearly repeats a note, and merges it in one step', async () => {
  await using t = await createTestServices();
  const { services: s, clock } = t;
  const { projectId, job, worker } = await setup(t, 'demo');
  const elsewhere = await setup(t, 'elsewhere');
  await add(s, owner, { ...notes.near, projectId });
  await add(s, owner, { ...notes.other, projectId });
  await add(s, owner, { ...notes.second, projectId: elsewhere.projectId });
  clock.advance(1);
  const id = await add(s, owner, { ...notes.first, projectId });
  clock.advance(1);
  const suggestion = await add(s, worker, notes.second);

  const mine = await list(s, {}, worker);
  assert.ok(mine.every(item => !item.repeats));
  const items = await list(s);
  assert.deepEqual(
    items.filter(item => item.repeats).map(item => item.id),
    [suggestion]
  );
  const [item] = await list(s, { status: 'pending' });
  const { repeats } = item;
  assert.ok(repeats);
  assert.equal(repeats.id, id);
  assert.equal(repeats.title, notes.first.title);
  assert.equal(item.author, `token:job ${job.id}`);
  assert.equal(item.sourceJobTitle, 'Build the gate');

  const command = {
    action: 'merge',
    id: suggestion,
    revision: item.revision,
    into: { id, revision: repeats.revision },
  };
  await assert.rejects(memoryCommand(s, worker, command), /Only people/);
  await assert.rejects(
    memoryCommand(s, owner, { ...command, revision: undefined }),
    { code: 'E_INVALID' }
  );
  await assert.rejects(
    memoryCommand(s, owner, { ...command, into: { id, revision: 'older' } }),
    { code: 'E_CONFLICT' }
  );
  await memoryCommand(s, owner, command);

  const merged = await list(s, { projectId, status: 'active' });
  assert.equal(merged.length, 3);
  const kept = merged.find(entry => entry.id === id);
  assert.equal(kept?.status, 'active');
  assert.equal(kept?.title, notes.first.title);
  assert.equal(
    kept?.body,
    [notes.first.body, notes.second.title, notes.second.body].join('\n\n')
  );
  assert.deepEqual(kept?.tags, ['gate', 'tests']);
  const history = await memoryCommand(s, owner, { action: 'history', id });
  assert.ok('versions' in history);
  assert.equal(history.versions[0].body, notes.first.body);

  // A merge that turns out wrong can be undone.
  const [archived] = await list(s, { status: 'archived' });
  assert.equal(archived.id, suggestion);
  await memoryCommand(s, owner, { action: 'restore', id: suggestion });
  const [restored] = await list(s, { id: suggestion });
  assert.equal(restored.status, 'active');
  assert.equal(restored.body, notes.second.body);
});

it('merges accepted notes too, and archives the one that repeats', async () => {
  await using t = await createTestServices();
  const { services: s, clock } = t;
  const { projectId, worker } = await setup(t, 'demo');
  const id = await add(s, owner, { ...notes.first, projectId });
  clock.advance(1);
  const copy = await add(s, worker, notes.second);
  await approveMemory(s, owner, copy, { pinned: true });
  const items = await list(s);
  const item = items.find(entry => entry.repeats);
  assert.ok(item?.repeats);
  assert.equal(item.id, copy);
  await memoryCommand(s, owner, {
    action: 'merge',
    id: copy,
    revision: item.revision,
    into: { id, revision: item.repeats.revision },
  });
  const active = await list(s, { status: 'active' });
  assert.deepEqual(
    active.map(entry => [entry.id, entry.pinned]),
    [[id, true]]
  );
  const archived = await list(s, { status: 'archived' });
  assert.deepEqual(
    archived.map(entry => [entry.id, entry.body, entry.pinned]),
    [[copy, notes.second.body, false]]
  );
  const { entries } = await s.logs.list({ includeAudit: true });
  assert.ok(entries.some(entry => entry.type === 'memory.merge'));
});

/** One swapped word, and two of the stored notes about one fact. */
const pairs = [
  [
    'Enable the build cache before running the package build in the gate.',
    'Disable the build cache before running the package build in the gate.',
  ],
  [
    'Install packages with npm in web and with pnpm in api before the first build.',
    'Install packages with pnpm in web and with npm in api before the first build.',
  ],
  [
    'Deploy with the AWS profile alpha from the folder deploy/staging in the release job.',
    'Deploy with the AWS profile beta from the folder deploy/production in the release job.',
  ],
  [
    notes.second.body,
    'Job TMPDIR can already exceed the Unix socket address length on Linux. For tests binding Unix sockets, use socketRoot from #test/socket.mjs with a short unique name. The gate exposes VESPIARY_SOCKET_TMPDIR for this purpose while regular files stay under TMPDIR.',
  ],
];

it('keeps every sentence of both notes', async () => {
  await using t = await createTestServices();
  const { services: s, clock } = t;
  for (const [index, [first, second]] of pairs.entries()) {
    const { projectId, worker } = await setup(t, `demo-${index}`);
    const title = 'Unix sockets and builds in the gate';
    const id = await add(s, owner, { title, body: first, projectId });
    clock.advance(1);
    const copy = await add(s, worker, { title, body: second });
    const [item] = await list(s, { id: copy });
    assert.equal(item.repeats?.id, id, second);
    await memoryCommand(s, owner, {
      action: 'merge',
      id: copy,
      revision: item.revision,
      into: { id, revision: item.repeats.revision },
    });
    const [kept] = await list(s, { id });
    assert.equal(kept.body, `${first}\n\n${second}`);
  }
});

it('lets a merged note last as long as the longer of the two', async () => {
  await using t = await createTestServices();
  const { services: s, clock } = t;
  const soon = clock.now() + 60_000;
  const later = soon + 60_000;
  for (const [index, [first, second, merged]] of [
    [soon, null, null],
    [null, soon, null],
    [soon, later, later],
    [later, soon, later],
  ].entries()) {
    const { projectId } = await setup(t, `demo-${index}`);
    const id = await add(s, owner, {
      ...notes.first,
      projectId,
      expiresAt: first,
    });
    clock.advance(1);
    const copy = await add(s, owner, {
      ...notes.second,
      projectId,
      expiresAt: second,
    });
    const [item] = await list(s, { id: copy });
    assert.ok(item.repeats);
    await memoryCommand(s, owner, {
      action: 'merge',
      id: copy,
      revision: item.revision,
      into: { id, revision: item.repeats.revision },
    });
    const [kept] = await list(s, { id });
    assert.equal(kept.expiresAt, merged);
  }
});

it('names the token behind an earlier text by its label', async () => {
  await using t = await createTestServices();
  const { services: s } = t;
  const token = await s.tokens.create({ label: 'ops', role: 'admin' });
  const caller = /** @type {const} */ ({
    actor: 'token:ops',
    role: 'admin',
    via: 'token',
    tokenId: token.id,
  });
  const id = await add(s, caller, { ...notes.other, scope: 'shared' });
  await memoryCommand(s, caller, { action: 'update', id, body: 'Shorter.' });
  const [item] = await list(s, { id });
  assert.equal(item.author, 'token:ops');
  const found = await memoryCommand(s, owner, { action: 'history', id });
  assert.ok('versions' in found);
  assert.equal(found.versions[0].actor, 'token:ops');
});

it('names the source job only for someone who can open it', async () => {
  await using t = await createTestServices();
  const { services: s } = t;
  const { worker } = await setup(t, 'hidden');
  const open = await createProject(s, 'open');
  const id = await add(s, worker, { ...notes.other, scope: 'shared' });
  await approveMemory(s, owner, id);
  const person = await s.people.create({ name: 'Sam' });
  const limited = await s.memories.execute(
    {
      actor: `person:${person.id}`,
      via: 'web',
      admin: false,
      projects: [open.id],
      person: person.id,
    },
    { action: 'list' }
  );
  assert.ok('total' in limited);
  assert.equal(limited.items[0].id, id);
  assert.equal(limited.items[0].sourceJobTitle, null);
});
