import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { promptMissing } from '../prompts.mjs';

/** @import { CommandContext, InitInput } from '../../types.d.ts' */

/**
 * A prompter that answers each question from a list of `[pattern, answer]`
 * pairs, in order, and records every message it was asked.
 *
 * @param {Array<[RegExp, unknown]>} script - The expected questions and
 * their answers
 * @returns
 * {{ prompt: any, asked: string[], validated: Array<string | undefined> }} The
 * prompter, the questions and the validation results of text answers
 */
const scripted = script => {
  /** @type {string[]} */
  const asked = [];
  /** @type {Array<string | undefined>} */
  const validated = [];
  const queue = [...script];

  /**
   * Answers the next question.
   *
   * @param
   * {{ message: string, validate?: (value: string) => string | undefined }}
   * question - The question
   * @returns {Promise<any>} The scripted answer
   */
  const answer = async question => {
    asked.push(question.message);

    const next = queue.shift();

    assert.ok(next, `unexpected question: ${question.message}`);
    assert.match(question.message, next[0]);

    if (question.validate && typeof next[1] === 'string') {
      validated.push(question.validate(next[1]));
    }

    return next[1];
  };

  const prompt = {
    intro: () => {},
    text: answer,
    password: answer,
    select: answer,
    confirm: answer,
    multiselect: answer,
  };

  return { prompt, asked, validated };
};

/**
 * An init input with nothing chosen yet.
 *
 * @param {Partial<InitInput>} [overrides] - Fields the flags set
 * @returns {InitInput} The input
 */
const emptyInput = overrides => ({
  projects: [],
  people: [],
  accounts: [],
  channels: [],
  ...overrides,
});

/**
 * A command context around a prompter, with an empty PATH (unless given) so
 * no agent CLI or systemctl is found.
 *
 * @param {any} prompt - The prompter
 * @param {string} cwd - The working directory
 * @param {string} [path] - The PATH the prompts search
 * @returns {CommandContext} The context
 */
const contextFor = (prompt, cwd, path = '') =>
  /** @type {CommandContext} */ (
    /** @type {unknown} */ ({ prompt, io: { env: { PATH: path }, cwd } })
  );

describe('promptMissing', () => {
  /** @type {string} */
  let dir;

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'vsp-init-prompts-'));
  });

  after(() => rm(dir, { recursive: true, force: true }));

  it('asks a standalone setup through with the defaults', async () => {
    const home = join(dir, 'standalone');
    const { prompt, asked, validated } = scripted([
      [/^Data directory/, home],
      [/^How does this node run/, 'standalone'],
      [/^Listen address/, '127.0.0.1:7700'],
      [/^Where should Vespiary keep its data/, 'sqlite'],
      [/^Public dashboard URL/, ''],
      [/^Orchestrator agent/, 'claude'],
      [/^Orchestrator model/, ''],
      [/^Swarm \(worker\) agent/, 'codex'],
      [/^Swarm model/, 'gpt-5'],
      [/^Concurrent jobs/, '3'],
      [/^Your name/, 'Alice'],
      [/^Add a project/, `web=${dir}`],
      [/^Add a project/, ''],
      [/^claude credentials/, 'cli_login'],
      [/^codex credentials/, 'api_key'],
      [/^codex API key/, 'sk-test'],
      [/^Chat platforms/, []],
      [/^Install agent CLIs/, ['codex']],
    ]);
    const input = emptyInput();

    await promptMissing(contextFor(prompt, dir), input);

    assert.equal(asked.length, 18);
    assert.deepEqual(
      validated.filter(result => result !== undefined),
      []
    );
    assert.equal(input.home, home);
    assert.equal(input.cluster, 'standalone');
    assert.deepEqual(input.listen, { host: '127.0.0.1', port: 7700 });
    assert.equal(input.publicUrl, undefined);
    assert.deepEqual(input.orchestrator, { provider: 'claude', model: null });
    assert.deepEqual(input.swarm, { provider: 'codex', model: 'gpt-5' });
    assert.equal(input.maxJobs, 3);
    assert.deepEqual(input.people, [{ name: 'Alice', roles: ['owner'] }]);
    assert.equal(input.projects.length, 1);
    assert.deepEqual(input.accounts, [
      { provider: 'claude', label: 'default', authKind: 'cli_login' },
      {
        provider: 'codex',
        label: 'default',
        authKind: 'api_key',
        secret: 'sk-test',
      },
    ]);
    assert.deepEqual(input.channels, []);
    assert.deepEqual(
      input.installAgents?.map(agent => agent.name ?? agent),
      ['codex']
    );
  });

  it('stops after joining for a satellite', async () => {
    const { prompt, asked } = scripted([
      [/^Data directory/, join(dir, 'satellite')],
      [/^How does this node run/, 'satellite'],
      [/^Primary URL/, 'https://vespiary.example.com'],
      [/^Node token/, 'vsp_token'],
      [/^Listen address/, '127.0.0.1:7701'],
      [/^What does this node do/, ['files']],
    ]);
    const input = emptyInput();

    await promptMissing(contextFor(prompt, dir), input);

    // Without agents it is not offered agent CLIs either.
    assert.equal(asked.length, 6);
    assert.deepEqual(input.capabilities, ['files']);
    assert.deepEqual(input.join, {
      url: 'https://vespiary.example.com',
      token: 'vsp_token',
      insecure: false,
    });
  });

  it('asks only what the flags left open', async () => {
    const { prompt, asked } = scripted([
      [/^Chat platforms/, ['telegram']],
      [/./, 'bot-token'],
      [/^Install agent CLIs/, []],
    ]);
    const input = emptyInput({
      home: join(dir, 'flags'),
      force: true,
      cluster: 'member',
      store: { driver: 'postgres', url: 'env:VESPIARY_STORE_URL' },
      listen: { host: '127.0.0.1', port: 7700 },
      publicUrl: 'https://vespiary.example.com',
      orchestrator: { provider: 'claude', model: null },
      swarm: { provider: 'codex', model: null },
      maxJobs: 2,
      people: [{ name: 'Alice', roles: ['owner'] }],
      projects: [{ name: 'web' }],
      accounts: [{ provider: 'claude' }],
    });

    await promptMissing(contextFor(prompt, dir), input);

    assert.equal(asked.length, 3);
    assert.equal(input.channels[0]?.platform, 'telegram');
    assert.deepEqual(input.installAgents, []);
  });

  it('takes an explicit none from the flags as an answer, and asks only when nothing was given', async () => {
    const bin = join(dir, 'bin');
    await mkdir(bin, { recursive: true });
    await writeFile(join(bin, 'systemctl'), '#!/bin/sh\n');
    await chmod(join(bin, 'systemctl'), 0o755);
    const answered = {
      home: join(dir, 'explicit'),
      cluster: /** @type {const} */ ('standalone'),
      store: { driver: /** @type {const} */ ('sqlite'), url: null },
      listen: { host: '127.0.0.1', port: 7700 },
      publicUrl: '',
      orchestrator: { provider: 'claude', model: null },
      swarm: { provider: 'codex', model: null },
      maxJobs: 1,
      people: [{ name: 'Alice', roles: ['owner'] }],
      projects: [{ name: 'web' }],
      accounts: [{ provider: 'claude' }],
      channels: [
        {
          id: 'x',
          platform: /** @type {const} */ ('telegram'),
          secrets: {},
          group: null,
        },
      ],
    };
    const explicit = scripted([]);
    const none = emptyInput({
      ...answered,
      installAgents: [],
      service: 'none',
    });

    await promptMissing(contextFor(explicit.prompt, dir, bin), none);

    assert.deepEqual(explicit.asked, []);
    assert.equal(none.service, 'none');

    const open = scripted([
      [/^Install agent CLIs/, []],
      [/^Run Vespiary as a service/, 'systemd-user'],
    ]);
    const unset = emptyInput(answered);

    await promptMissing(contextFor(open.prompt, dir, bin), unset);

    assert.equal(open.asked.length, 2);
    assert.equal(unset.service, 'systemd-user');
  });

  it('validates paths, URLs and addresses', async () => {
    const { prompt, validated } = scripted([
      [/^Data directory/, 'relative/path'],
      [/^How does this node run/, 'member'],
      [/^PostgreSQL URL/, 'mysql://nope'],
      [/^Listen address/, '127.0.0.1:7700'],
    ]);
    const input = emptyInput({
      publicUrl: 'https://vespiary.example.com',
      orchestrator: { provider: 'claude', model: null },
      swarm: { provider: 'codex', model: null },
      maxJobs: 1,
      people: [{ name: 'Alice', roles: ['owner'] }],
      projects: [{ name: 'web' }],
      accounts: [{ provider: 'claude' }],
      channels: [{ id: 'x', platform: 'telegram', secrets: {}, group: null }],
      installAgents: [/** @type {any} */ ('codex')],
    });

    await promptMissing(contextFor(prompt, dir), input);

    assert.equal(typeof validated[0], 'string', 'a relative data directory');
    assert.equal(typeof validated[1], 'string', 'a non-postgres store URL');
    assert.equal(validated[2], undefined, 'a host:port listen address');
  });
});
