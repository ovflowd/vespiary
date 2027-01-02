import assert from 'node:assert/strict';
import { it, mock } from 'node:test';

const calls = { asked: 0, patched: 0 };
let answer = false;
let goal = { stage: 'open', tasks: [{ stage: 'open', needs: ['t1'] }] };

mock.module('../../components/dialog.mjs', {
  namedExports: {
    confirmAction: async () => {
      calls.asked += 1;

      return answer;
    },
    Modal: () => null,
  },
});
mock.module('../api.mjs', {
  namedExports: {
    ApiError: Error,
    api: {
      get: async () => ({ goal }),
      patch: async () => {
        calls.patched += 1;

        return { task: { stage: 'done', revision: 2 } };
      },
    },
  },
});
mock.module('../../pages/tasks/start.mjs', {
  namedExports: { startShown: async () => {} },
});

const { updateStage } = await import('../../pages/tasks/planned-actions.mjs');
const done = () =>
  updateStage({ id: 't1', goalId: 'g1', revision: 1 }, 'done', () => {}, {
    steer: false,
  });

it('asks before a done task starts the ones waiting for it', async () => {
  const changed = await done();

  assert.equal(changed, false);
  assert.deepEqual(calls, { asked: 1, patched: 0 });
  answer = true;
  await done();

  assert.deepEqual(calls, { asked: 2, patched: 1 });
});

it('asks nothing when no task of a running goal waits for it', async () => {
  goal = { stage: 'paused', tasks: goal.tasks };
  await done();

  assert.deepEqual(calls, { asked: 2, patched: 2 });
});
