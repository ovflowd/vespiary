import { useState } from 'preact/hooks';
import { expect, fn, spyOn, userEvent, waitFor } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { LIVE_RELOAD_DEBOUNCE_MS } from '../../lib/constants.mjs';
import { html } from '../../lib/html.mjs';
import { connectLive, disconnectLive } from '../../lib/live.mjs';
import {
  CheckHistory,
  CheckList,
  CheckNotes,
  JobCheckNotes,
  JobCheckRuns,
  Repair,
} from '../check-history.mjs';
import { KeyValues } from '../key-values.mjs';
import {
  breaks,
  few,
  flaky,
  hangsOnOne,
  healthy,
  longName,
  oneFailed,
  onlyStopped,
  silent,
  slow,
  unclear,
} from './check-fixtures.mjs';
import { expectTableFits } from './table-fits.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */
/** @import { CheckOverview } from '../../check-types.d.ts' */

/** @type {Meta<typeof CheckHistory>} */
export default {
  title: 'Components/CheckHistory',
  component: CheckHistory,
  subcomponents: {
    CheckList,
    CheckNotes,
    JobCheckNotes,
    JobCheckRuns,
    Repair,
  },
};

/** One check, open.
 * @param {CheckOverview} check - What the API gives
 * @param {(string|RegExp)[]} says - What the row shows
 * @param {(string|RegExp)[]} [inside] - What it shows once it is open
 * @returns {StoryObj} Story */
const opened = (check, says, inside = []) => ({
  render: () => html`<${CheckList} checks=${[check]} />`,
  play: async ({ canvas, canvasElement }) => {
    for (const text of says) {
      await expect(canvas.getAllByText(text)[0]).toBeVisible();
    }
    const summary = canvasElement.querySelector('summary');
    await userEvent.click(/** @type {HTMLElement} */ (summary));
    for (const text of inside) {
      await waitFor(() => expect(canvas.getAllByText(text)[0]).toBeVisible());
    }
    if (check.runs.length) {
      await expectTableFits(canvasElement);
    }
  },
});

/** @type {StoryObj} */
export const Nothing = {
  render: () => html`<${CheckList} checks=${[]} />`,
  play: async ({ canvas }) => {
    await expect(canvas.getByText(/^Results appear here once/)).toBeVisible();
  },
};
/** What needs a look comes first, and every row reads as one line.
 * @type {StoryObj} */
export const Everything = {
  beforeEach: () => {
    const checks = [
      longName,
      flaky,
      breaks,
      slow,
      silent,
      hangsOnOne,
      healthy,
      unclear,
      few,
      oneFailed,
      onlyStopped,
    ];
    const get = spyOn(api, 'get').mockResolvedValue({ checks });
    return () => get.mockRestore();
  },
  render: () => html`<${CheckHistory} project=${{ id: 'p demo' }} />`,
  play: async ({ canvas }) => {
    const row = await canvas.findByText(
      'Passed 21 of the last 24, usually 4 min. Stopped 3 changes.'
    );
    await expect(row).toBeVisible();
    await expect(api.get).toHaveBeenCalledWith(
      '/projects/p%20demo/checks',
      expect.anything()
    );
    await expect(canvas.queryByRole('checkbox')).toBeNull();
    for (const badge of canvas.getAllByText('Known flaky')) {
      await expect(badge.getBoundingClientRect().height).toBeLessThan(24);
    }
  },
};
/** Too few results to judge: no share and no label. */
export const FewRuns = opened(few, ['3 runs so far.'], ['Failed']);
export const Healthy = opened(
  healthy,
  ['Passed 24 of the last 24, usually 38 s.'],
  ['Passed']
);
export const Flaky = opened(
  flaky,
  ['Known flaky'],
  [
    'This check passed and failed on the same commit, on 2 commits.',
    'Passed on retry',
    'src/cart/__tests__ · passed and failed on the same commit, on 2 commits',
    // Beside the badge of the test.
    '3 days ago',
    'Stopped 3 changes',
    /some of it may have done nothing wrong/,
    /shows the total after a discount/,
  ]
);
export const Slow = opened(
  slow,
  ['Slow', 'Passed 24 of the last 24, usually 12 min.'],
  ['This check usually takes 12 min.', 'GitHub']
);
export const BreaksOften = opened(breaks, ['Breaks often'], ['Failed']);
/** Each link says which run it opens.
 * @type {StoryObj} */
export const RunLinks = {
  render: () => html`<${CheckList} checks=${[few, slow]} />`,
  play: async ({ canvas, canvasElement }) => {
    for (const summary of canvasElement.querySelectorAll('summary')) {
      await userEvent.click(summary);
    }
    const jobs = await canvas.findAllByRole('link', {
      name: /^Job, on main, /,
    });
    await expect(jobs).toHaveLength(3);
    const [first, second] = jobs;
    await expect(first).not.toHaveAccessibleName(
      String(second.getAttribute('aria-label'))
    );
    const [run] = await canvas.findAllByRole('link', {
      name: /^GitHub, on main, /,
    });
    await expect(run).toHaveAttribute('target', '_blank');
  },
};
/** A run without a result is no pass, and one that only a satellite saw says so. */
export const Unclear = opened(
  unclear,
  ['Passed 9 of the last 9, usually 4 min. 2 without a result.'],
  ['No result', 'A satellite reported all of them.']
);
/** One of several nodes. */
export const SomeOnSatellite = opened(
  {
    ...few,
    runs: few.runs.map((run, i) => ({ ...run, satellite: i === 1 })),
  },
  ['3 runs so far.'],
  ['On a satellite']
);
/** Its last results say nothing about today, so that comes first. */
export const Silent = opened(
  silent,
  [
    'The last 5 runs ended without a result. Passed 19 of the last 19, usually 4 min. 1 more without a result.',
  ],
  ['No result']
);
export const SilentOnOneBranch = opened(
  hangsOnOne,
  [
    'The last 10 runs on main ended without a result. Passed 10 of the last 10, usually 4 min.',
  ],
  ['No result', 'next']
);
export const OneFailed = opened(oneFailed, ['1 run so far, it failed.']);
/** The most useful check may never have failed on a branch. */
export const OnlyStopped = {
  ...opened(
    onlyStopped,
    ['Stopped 1 change.'],
    [/^Work that failed this check before it landed\.$/]
  ),
};
export const LongName = opened(longName, ['Known flaky', 'Breaks often']);
/** Names come from a repository: they are text.
 * @type {StoryObj} */
export const NameIsText = {
  render: () =>
    html`<${CheckList}
      checks=${[{ ...healthy, name: '<img src=x> [click](https://example.com)' }]}
    />`,
  play: async ({ canvas, canvasElement }) => {
    await expect(
      canvas.getByText('<img src=x> [click](https://example.com)')
    ).toBeVisible();
    await expect(canvasElement.querySelector('img')).toBeNull();
    await expect(canvas.queryByRole('link', { name: 'click' })).toBeNull();
  },
};

const failure = { index: 0, durationMs: 4000, code: 1, reason: 'exit' };
/** @param {string} commandId - Check that failed
 * @param {string[]} tests - Tests that failed in it
 * @returns {any} Job of the merge queue */
const job = (commandId, tests = []) => ({
  id: 'j_1',
  projectId: 'demo',
  metadata: {
    checkRuns: [
      { ...failure, command: `["${commandId}"]`, commandId, state: 'target' },
      {
        ...failure,
        command: `["${commandId}"]`,
        commandId,
        tests: tests.map(id => ({ id, status: 'failed' })),
      },
    ],
  },
});
const byTest = { ...flaky, labels: [] };
/** @param {number} ms - Time for what must not happen
 * @returns {Promise<void>} */
const pause = ms =>
  new Promise(resolve => {
    setTimeout(resolve, ms);
  });
/** Tells the page that something landed. */
let land = () => {};

/** Beside a failure: the label of the check, or of the test that failed.
 * @type {StoryObj} */
export const BesideFailures = {
  beforeEach: () => {
    const get = spyOn(api, 'get').mockImplementation(async path => ({
      checks: path.includes('by-test') ? [byTest] : [flaky, breaks, slow],
      failures: [],
    }));
    return () => get.mockRestore();
  },
  render: () =>
    html`<${KeyValues}>
      <${JobCheckRuns} job=${job(flaky.name)} />
      <${JobCheckRuns} job=${job(breaks.name)} />
      <${JobCheckRuns} job=${job(slow.name)} />
      <${JobCheckRuns} job=${job('npm run other')} />
      <${JobCheckRuns}
        job=${{ ...job(byTest.name, ['test-cart']), projectId: 'by-test' }}
      />
    <//>`,
  play: async ({ canvas }) => {
    await canvas.findByText('This check also failed by chance on 2 commits.');
    await expect(
      canvas.getByText(
        'The test “cart / shows the total after a discount” also failed by chance on 2 commits.'
      )
    ).toBeVisible();
    await expect(canvas.getAllByText('Known flaky')).toHaveLength(2);
    await expect(canvas.getAllByText('Breaks often')).toHaveLength(1);
    await expect(canvas.queryByText('Slow')).toBeNull();
    // Only what failed is asked for, and once.
    await expect(api.get).toHaveBeenCalledTimes(5);
    await expect(api.get).toHaveBeenCalledWith(
      '/projects/demo/checks?failed=j_1',
      expect.anything()
    );
  },
};

/** What was known about one project says nothing about the next.
 * @type {StoryObj} */
export const OtherProject = {
  beforeEach: () => {
    const get = spyOn(api, 'get').mockImplementation(path =>
      path.includes('/first/')
        ? Promise.resolve({ checks: [breaks], failures: [] })
        : new Promise(() => {})
    );
    return () => get.mockRestore();
  },
  render: () => {
    const [projectId, open] = useState('first');
    return html`<button onClick=${() => open('second')}>Next</button>
      <${JobCheckNotes} job=${{ ...job(breaks.name), projectId }} />`;
  },
  play: async ({ canvas }) => {
    await canvas.findByText('Breaks often');
    await userEvent.click(canvas.getByRole('button', { name: 'Next' }));
    await waitFor(() => expect(canvas.queryByText('Breaks often')).toBeNull());
  },
};

/** The error of the job explains the failure already.
 * @type {StoryObj} */
export const ExplainedByTheError = {
  beforeEach: () => {
    const get = spyOn(api, 'get').mockResolvedValue({
      checks: [breaks],
      failures: [],
    });
    return () => get.mockRestore();
  },
  render: () => {
    const ended = { ...job(breaks.name), error: 'Check failed' };
    return html`<${JobCheckNotes} job=${ended} />
      <${KeyValues}><${JobCheckRuns} job=${ended} /><//>`;
  },
  play: async ({ canvas }) => {
    await canvas.findByText('Breaks often');
    await pause(100);
    await expect(canvas.getAllByText('Breaks often')).toHaveLength(1);
    await expect(api.get).toHaveBeenCalledTimes(1);
  },
};

/** An open list follows what happens. The notes beside a failure do not: what
 * failed is stored when the job ends.
 * @type {StoryObj} */
export const Live = {
  beforeEach: () => {
    const { get, stream } = api;
    const events = Object.assign(new EventTarget(), { close: fn() });
    api.stream = () => /** @type {any} */ (events);
    let reads = 0;
    api.get = fn(async path => {
      if (path.includes('failed=')) {
        return { checks: [breaks], failures: [] };
      }
      reads += 1;
      return { checks: reads === 1 ? [few] : [few, healthy] };
    });
    connectLive();
    land = () =>
      events.dispatchEvent(
        new MessageEvent('merge.updated', {
          data: JSON.stringify({ type: 'merge.updated', data: {} }),
        })
      );
    return () => {
      disconnectLive();
      Object.assign(api, { get, stream });
    };
  },
  render: () =>
    html`<${CheckHistory} project=${{ id: 'live' }} />
      <${JobCheckNotes} job=${{ ...job(breaks.name), projectId: 'live' }} />`,
  play: async ({ canvas }) => {
    await canvas.findByText(few.name);
    await canvas.findByText('Breaks often');
    await expect(canvas.queryByText(healthy.name)).toBeNull();
    land();
    const landed = await canvas.findByText(healthy.name);
    await expect(landed).toBeVisible();
    // Longer than a live update waits.
    await pause(LIVE_RELOAD_DEBOUNCE_MS + 100);
    const { calls } = /** @type {any} */ (api.get).mock;
    const paths = calls
      .map((/** @type {[string]} */ [path]) => path)
      .filter((/** @type {string} */ path) => path.includes('/live/'));
    // The page of the story before is still there.
    await expect(paths).toEqual([
      '/projects/live/checks',
      '/projects/live/checks?failed=j_1',
      '/projects/live/checks',
    ]);
  },
};

/** @type {StoryObj} */
export const Unreadable = {
  beforeEach: () => {
    const get = spyOn(api, 'get')
      .mockRejectedValueOnce(new Error('The server did not answer'))
      .mockResolvedValue({ checks: [healthy] });
    return () => get.mockRestore();
  },
  render: () => html`<${CheckHistory} project=${{ id: 'demo' }} />`,
  play: async ({ canvas }) => {
    await canvas.findByText('The server did not answer');
    await userEvent.click(canvas.getByRole('button', { name: 'Try again' }));
    const read = await canvas.findByText(healthy.name);
    await expect(read).toBeVisible();
  },
};

/** @type {StoryObj} */
export const Repairs = {
  render: () =>
    html`<ul>
      <li><${Repair} repair=${{ state: 'running', jobId: 'j_1' }} /></li>
      <li>
        <${Repair} repair=${{ state: 'watching', at: 1_798_675_200_000 }} />
      </li>
      <li><${Repair} repair=${{ state: 'stuck' }} /></li>
    </ul>`,
  play: async ({ canvas }) => {
    await expect(
      canvas.getByRole('link', { name: 'Repair job' })
    ).toBeVisible();
    await expect(canvas.getByText('Two repairs did not help')).toBeVisible();
  },
};
