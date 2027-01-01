import { expect, fn, spyOn, userEvent, waitFor } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { authState } from '../../lib/session.mjs';
import { CheckChoiceList, CheckChoices, Wrongs } from '../check-choices.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */
/** @import { CheckChoices as Choices } from '../../check-types.d.ts' */

/** @type {Meta<typeof CheckChoices>} */
export default {
  title: 'Components/CheckChoices',
  component: CheckChoices,
  subcomponents: { CheckChoiceList, Wrongs },
};

/** @param {string} name - Of a check
 * @param {Partial<Choices['steps'][number]>} [set] - What differs
 * @returns {Choices['steps'][number]} It */
const step = (name, set) => ({
  id: name,
  name,
  command: name,
  run: 'always',
  alone: false,
  skipped: 0,
  wrong: 0,
  ...set,
});

/** @type {Choices} */
const untouched = {
  mode: 'everything',
  chosen: false,
  unreadable: false,
  queue: true,
  reviewer: true,
  stopped: false,
  record: { held: 0, tried: 0 },
  steps: [step('npm run lint'), step('npm test')],
};

/** @type {Choices} */
const leaving = {
  ...untouched,
  mode: 'needed',
  chosen: true,
  record: { held: 11, tried: 12 },
  steps: [
    step('lint', { command: 'npm run lint' }),
    step('e2e', {
      command: `npm run test:e2e -- --project=${'chromium-'.repeat(12)}`,
      run: 'when-it-matters',
      skipped: 7,
      wrong: 1,
    }),
  ],
};

const onChange = fn();

/** @param {Choices} choices - What the API gives
 * @param {RegExp[]} says - What is shown
 * @param {{locked?:boolean}} [as] - Who looks
 * @returns {StoryObj} Story */
const shows = (choices, says, { locked } = {}) => ({
  render: () =>
    html`<${CheckChoiceList}
      choices=${choices}
      locked=${locked}
      onChange=${onChange}
    />`,
  play: async ({ canvas, canvasElement }) => {
    for (const text of says) {
      await expect(canvas.getByText(text)).toBeVisible();
    }
    // Fits a phone, however long a command is.
    await expect(canvasElement.scrollWidth).toBeLessThanOrEqual(
      canvasElement.clientWidth
    );
  },
});

/** An upgraded project says that nothing changed for it. */
export const Upgraded = shows(untouched, [/as before/]);

export const LeavesOut = shows(leaving, [
  /1 of 2 checks can be left out when the reviewer judges/,
  /does not know which files a check covers/,
  /Left out of 7 landings · Failed 1 time/,
  /11 of 12 earlier choices/,
]);

export const Stopped = shows({ ...leaving, stopped: true }, [
  /every check runs for now/,
]);

export const NobodyAsked = shows({ ...leaving, reviewer: false, queue: true }, [
  /No reviewer is asked/,
]);

export const NoQueue = shows({ ...leaving, queue: false }, [
  /does not use the merge queue/,
]);

export const NoChecks = shows({ ...untouched, steps: [] }, [/has no checks/]);

export const Unreadable = shows({ ...untouched, unreadable: true }, [
  /cannot be read/,
]);

export const NotAnOwner = {
  ...shows(leaving, [/Only an owner/], { locked: true }),
  /** @type {NonNullable<StoryObj['play']>} */
  play: async ({ canvas }) => {
    for (const select of canvas.getAllByRole('combobox')) {
      await expect(select).toBeDisabled();
    }
  },
};

/** Failures of left-out checks are one closed line, and fit a phone.
 * @type {StoryObj} */
export const FailedWhileLeftOut = {
  render: () =>
    html`<${CheckChoiceList}
      choices=${{
        ...leaving,
        wrongs: [
          {
            check: 'end to end '.repeat(8),
            at: 0,
            entry: 'j_1',
            commit: 'abc1234def',
            landed: true,
            repair: 'running',
          },
          { check: 'lint', at: 0, commit: '9999999aaa', landed: false },
        ],
      }}
      onChange=${onChange}
    />`,
  play: async ({ canvas, canvasElement }) => {
    await userEvent.click(canvas.getByText('Failed although left out (2)'));
    await expect(canvas.getByRole('link', { name: 'abc1234' })).toBeVisible();
    await expect(canvas.getByText(/caught before landing/)).toBeVisible();
    await expect(canvasElement.scrollWidth).toBeLessThanOrEqual(
      canvasElement.clientWidth
    );
  },
};

/** Many checks come a page at a time.
 * @type {StoryObj} */
export const ManyChecks = {
  render: () =>
    html`<${CheckChoiceList}
      choices=${{ ...untouched, steps: Array.from({ length: 40 }, (_, i) => step(`check ${i + 1}`)) }}
      onChange=${onChange}
    />`,
  play: async ({ canvas }) => {
    await expect(canvas.getByText('check 10')).toBeVisible();
    await expect(canvas.queryByText('check 11')).toBeNull();
    await userEvent.click(canvas.getByRole('button', { name: 'Show more' }));
    await waitFor(() => expect(canvas.getByText('check 11')).toBeVisible());
  },
};

/** A check with another time can be allowed to be left out unseen, and taken
 * back. One that runs before every landing is not offered it.
 * @type {StoryObj} */
export const WithoutYou = {
  render: () =>
    html`<${CheckChoiceList} choices=${leaving} onChange=${onChange} />`,
  play: async ({ canvas }) => {
    const box = canvas.getByRole('checkbox', {
      name: 'Also leave out when work lands without you: e2e',
    });
    await expect(canvas.getAllByRole('checkbox')).toHaveLength(1);
    await expect(box).not.toBeChecked();
    onChange.mockClear();
    await userEvent.click(box);
    await expect(onChange).toHaveBeenCalledWith({ alone: { e2e: true } });
  },
};

/** An allowed check shows it, and unticking takes it back.
 * @type {StoryObj} */
export const TakesItBack = {
  render: () =>
    html`<${CheckChoiceList}
      choices=${{ ...leaving, steps: [step('e2e', { run: 'after-landing', alone: true })] }}
      onChange=${onChange}
    />`,
  play: async ({ canvas }) => {
    const box = canvas.getByRole('checkbox');
    await expect(box).toBeChecked();
    onChange.mockClear();
    await userEvent.click(box);
    await expect(onChange).toHaveBeenCalledWith({ alone: { e2e: false } });
  },
};

/** Choosing a level saves it at once.
 * @type {StoryObj} */
export const Saves = {
  beforeEach: () => {
    const auth = authState.peek();
    authState.value = /** @type {any} */ ({
      user: { rights: { admin: true, actions: [], projects: null } },
    });
    const get = spyOn(api, 'get').mockResolvedValue(untouched);
    const put = spyOn(api, 'put').mockResolvedValue(leaving);
    return () => {
      authState.value = auth;
      get.mockRestore();
      put.mockRestore();
    };
  },
  render: () => html`<${CheckChoices} project=${{ id: 'p1' }} />`,
  play: async ({ canvas }) => {
    const level = await canvas.findByRole('combobox', {
      name: 'How much to check',
    });
    await userEvent.selectOptions(level, 'needed');
    await waitFor(() =>
      expect(api.put).toHaveBeenCalledWith('/projects/p1/check-steps', {
        mode: 'needed',
      })
    );
  },
};

const onAnswer = fn();

/** A check that the trials never needed is asked about, above the rest.
 * @type {StoryObj} */
export const Asks = {
  render: () =>
    html`<${CheckChoiceList}
      choices=${{ ...untouched, suggested: [{ id: 'e2e', name: 'npm run e2e', minutes: 11, held: 14 }] }}
      onChange=${onChange}
      onAnswer=${onAnswer}
    />`,
  play: async ({ canvas, canvasElement }) => {
    await expect(
      canvas.getByText(/npm run e2e takes about 11 min\. In 14 of 14/)
    ).toBeVisible();
    onAnswer.mockClear();
    await userEvent.click(
      canvas.getByRole('button', { name: 'Skip it when it cannot matter' })
    );
    await expect(onAnswer).toHaveBeenCalledWith('e2e', true);
    await userEvent.click(
      canvas.getByRole('button', { name: 'Keep running it' })
    );
    await expect(onAnswer).toHaveBeenCalledWith('e2e', false);
    await expect(canvasElement.scrollWidth).toBeLessThanOrEqual(
      canvasElement.clientWidth
    );
  },
};
