/** @import { Preset } from '../default-model.mjs' */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  defaultModel,
  effortNote,
  emptyModel,
  jobDefaults,
  orchestratorDefaults,
  queueDefaults,
  swarmDefaults,
} from '../default-model.mjs';

const known = {
  efforts: [],
  models: [{ name: 'gpt-6.3-astra', label: 'GPT-6.3 Astra' }],
  defaults: {
    model: null,
    swarm: null,
    lastRuns: [
      { accountId: 'ac_work', model: 'claude-opus-5-6[1m]' },
      { accountId: null, model: 'claude-sonnet-5-5' },
      { accountId: 'ac_old', model: 'claude-haiku-5-5' },
    ],
  },
};

describe('the model nobody chose', () => {
  it('names what the CLI chose in its newest run, on the chosen account if any', () => {
    const none = { accountId: null };
    assert.deepEqual(defaultModel('claude', known), {
      label: 'Claude Code default (Claude Opus 5.6)',
      short: 'Default (Opus 5.6)',
      hint: 'As in its last run',
    });
    for (const [choice, name] of /** @type {const} */ ([
      [{ accountId: 'ac_old' }, 'Haiku 5.5'],
      [{ accountId: 'ac_new' }, 'Opus 5.6'],
      // Automatic is no choice, though runs on the CLI's own login have none.
      [none, 'Opus 5.6'],
      [{ session: none }, 'Sonnet 5.5'],
      [{ session: { accountId: 'ac_old' } }, 'Haiku 5.5'],
      [{ session: null }, 'Opus 5.6'],
    ])) {
      const { label } = defaultModel('claude', known, choice);
      assert.equal(
        label,
        `Claude Code default (Claude ${name})`,
        JSON.stringify(choice)
      );
    }
  });

  it('leaves the date of a release out', () => {
    for (const [provider, model, name] of /** @type {const} */ ([
      ['claude', 'claude-sonnet-4-5-20250929[1m]', 'Claude Sonnet 4.5'],
      ['codex', 'gpt-6.2-sol-2026-08-07', 'GPT-6.2 Sol'],
    ])) {
      const lastRuns = [{ accountId: null, model }];
      const dated = { ...known, defaults: { lastRuns } };
      const { label } = defaultModel(provider, dated);
      const cli = provider === 'claude' ? 'Claude Code' : 'OpenAI Codex';
      assert.equal(label, `${cli} default (${name})`);
    }
  });

  it('names the CLI that chooses, whosever the swarm is', () => {
    const { label } = defaultModel('claude', known, { inherited: true });
    assert.equal(label, 'Claude Code default (Claude Opus 5.6)');
  });

  it('only says who chooses while no run told', () => {
    const none = { efforts: [], models: [] };
    for (const models of [none, null, undefined]) {
      assert.deepEqual(defaultModel('claude', models), {
        label: 'Claude Code default',
        short: 'Claude Code default',
        hint: '',
      });
    }
  });

  it('names the level of the settings that gives the model', () => {
    const defaults = { model: { level: 'Swarm', value: 'gpt-6.3-astra' } };
    assert.deepEqual(defaultModel('codex', known, { defaults }), {
      label: 'Swarm default (GPT-6.3 Astra)',
      short: 'Default (6.3 Astra)',
      hint: '',
    });
    const preferred = {
      defaults: { model: { level: 'Provider', value: 'opus' } },
    };
    assert.equal(
      defaultModel('claude', known, { ...preferred, inherited: true }).label,
      'Swarm default (Claude Opus)'
    );
  });
});

describe('the settings behind an empty choice', () => {
  const settings = {
    ...known,
    preferredModels: ['first'],
    defaults: { model: 'own', swarm: { model: 'shared', effort: 'high' } },
  };

  it('are the ones each kind of agent takes', () => {
    assert.equal(orchestratorDefaults(settings).model?.value, 'first');
    assert.equal(swarmDefaults(settings).model?.value, 'first');
    assert.equal(queueDefaults(settings).model?.value, 'first');
    const plain = { ...settings, preferredModels: [] };
    assert.equal(swarmDefaults(plain).model?.value, 'own');
    assert.deepEqual(queueDefaults(plain), {
      model: { level: 'Swarm', value: 'shared' },
      effort: { level: 'Swarm', value: 'high' },
    });
    assert.equal(queueDefaults(known).model, null);
  });

  it('follow the project, the node and the swarm of a new job as the queue does', () => {
    const swarm = {
      provider: 'codex',
      effort: 'high',
      model: 'shared',
      nodeModels: [{ nodeId: 'n1', provider: 'codex', effort: 'low' }],
    };
    /**
     * @param {Record<string, string>} job
     * @param {any} [overrides]
     * @param {any} [section]
     * @returns {Preset | null | undefined} The model preset, including its configured effort when available.
     */
    const effort = (job, overrides = {}, section = swarm) =>
      jobDefaults(job, section, overrides)(null).effort;
    assert.deepEqual(effort({}), { level: 'Node' }, 'n1 differs');
    assert.equal(effort({ nodeAffinity: 'n2' })?.value, 'high');
    const alike = {
      ...swarm,
      nodeModels: [{ nodeId: 'n1', provider: 'codex' }],
    };
    assert.equal(effort({}, {}, alike)?.value, 'high');
    assert.equal(effort({ provider: 'claude' }), null);
    assert.equal(effort({ nodeAffinity: 'n1' })?.value, 'low');
    const project = { codex: { effort: 'max' }, claude: 'opus' };
    assert.deepEqual(effort({ nodeAffinity: 'n1' }, project), {
      level: 'Project',
      value: 'max',
    });
    assert.equal(effort({ provider: 'claude' }, project), null);
    const mid = { codex: { effort: 'medium' } };
    assert.equal(effort({ model: 'gpt-5.5' }, mid)?.value, 'medium');
    assert.deepEqual(jobDefaults({}, undefined, project)(known), {});

    const { model } = jobDefaults({ provider: 'claude' }, swarm, project)(null);
    assert.deepEqual(model, { level: 'Project', value: 'opus' });
    assert.deepEqual(jobDefaults({}, swarm, {})(null).model, {
      level: 'Swarm',
      value: 'shared',
    });
    assert.equal(
      defaultModel('codex', null, { defaults: { model: { level: 'Node' } } })
        .hint,
      'Depends on the node that runs it'
    );
  });
});

describe('the level nobody chose', () => {
  const listed = {
    efforts: ['low', 'medium', 'high', 'xhigh'],
    models: [
      { name: 'claude-opus-5-5', efforts: ['low', 'medium', 'high', 'xhigh'] },
      { name: 'claude-opus-4-6', efforts: ['low', 'medium', 'high'] },
    ],
  };

  it('takes the swarm’s level before the provider’s saved one', () => {
    const settings = {
      ...listed,
      preferredModels: ['claude-opus-5-5'],
      defaults: { effort: 'xhigh', swarm: { effort: 'low' } },
    };
    assert.deepEqual(queueDefaults(settings).effort, {
      level: 'Swarm',
      value: 'low',
    });
    assert.equal(orchestratorDefaults(settings).effort?.value, 'xhigh');
  });

  it('checks a set level against the model the picker has', () => {
    const settings = {
      ...listed,
      preferredModels: ['claude-opus-4-6'],
      defaults: { effort: 'xhigh' },
    };
    const newer = 'claude-opus-5-5';
    assert.equal(queueDefaults(settings).effort, null);
    assert.equal(queueDefaults(settings, newer).effort?.value, 'xhigh');
    assert.equal(orchestratorDefaults(settings, newer).effort?.value, 'xhigh');
    const chosen = jobDefaults(
      { model: newer },
      { provider: 'claude' },
      {}
    )(settings);
    assert.equal(chosen.effort?.value, 'xhigh');
    const swarm = { provider: 'claude', effort: 'xhigh' };
    const older = jobDefaults(
      { model: 'claude-opus-4-6' },
      swarm,
      {}
    )({ ...settings, defaults: { effort: 'high' } });
    assert.deepEqual(older.effort, { level: 'Provider', value: 'high' });
  });

  it('says where a saved model was set, and which model it is', () => {
    const settings = { ...listed, preferredModels: ['claude-opus-5-5'] };
    const given = queueDefaults(settings);
    assert.equal(
      defaultModel('claude', settings, { defaults: given }).hint,
      'Set in Settings'
    );
    assert.equal(emptyModel(settings, { defaults: given }), 'claude-opus-5-5');
    assert.equal(emptyModel(known), 'claude-opus-5-6[1m]');
    assert.equal(emptyModel(null), '');
  });

  it('names the level and who decides it', () => {
    const base = { provider: 'claude', known: listed, model: '' };
    assert.deepEqual(effortNote({ ...base, set: null, level: '' }), {
      chip: 'Claude Code default',
      hint: 'Claude Code chooses the level. The default level is unknown.',
    });
    assert.deepEqual(
      effortNote({
        ...base,
        set: null,
        level: 'medium',
        model: 'claude-opus-5-5',
      }),
      {
        chip: 'Claude Code default (medium)',
        hint: 'The standard for Opus 5.5, unless the login sets another',
      }
    );
    const saved = { level: 'Provider', value: 'high' };
    assert.deepEqual(effortNote({ ...base, set: saved, level: 'high' }), {
      chip: 'Provider default (high)',
      hint: 'Set in Settings',
    });
    const swarm = { level: 'Swarm', value: 'low' };
    assert.deepEqual(effortNote({ ...base, set: swarm, level: 'low' }), {
      chip: 'Swarm default (low)',
      hint: '',
    });
    assert.equal(
      effortNote({ ...base, set: { level: 'Node' }, level: '' }).hint,
      'Depends on the node that runs it'
    );
    assert.equal(
      effortNote({ ...base, set: saved, level: 'high', overridden: true }).hint,
      'The provider’s environment or arguments set the level'
    );
  });
});

it('prefers a current CLI resolution over history and saved defaults over both', () => {
  const list = {
    ...known,
    provider: 'claude',
    defaults: { ...known.defaults, cliModel: 'claude-sonnet-5' },
    models: [{ name: 'opus', resolvedModel: 'claude-opus-5-5' }],
  };
  assert.equal(
    defaultModel('claude', list).label,
    'Claude Code default (Claude Sonnet 5)'
  );
  assert.equal(defaultModel('claude', list).hint, '');
  const defaults = { model: { level: 'Provider', value: 'opus' } };
  assert.equal(
    defaultModel('claude', list, { defaults }).label,
    'Provider default (Claude Opus 5.5)'
  );
});
