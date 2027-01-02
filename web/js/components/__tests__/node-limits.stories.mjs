import { expect, spyOn, userEvent, waitFor, within } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { NodeDialog } from '../../pages/nodes.mjs';
import { NodeLimits } from '../../pages/nodes/limits.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const GIB = 1024 ** 3;

const node = {
  id: 'n_sat',
  name: 'node-2',
  role: 'satellite',
  health: 'ok',
  capabilities: ['agents'],
  pool: { enforcedMax: 12 * GIB },
  stats: {},
};

const OWN = {
  jobs: 3,
  maxTotal: '75%',
  reserveForHost: '10%',
  loadPerCpu: 1.5,
  memoryMax: null,
  cores: null,
  tasksMax: 2048,
};

/**
 * @param {Record<string, unknown>} values - What the dashboard set
 * @param {Record<string, unknown>} [fields] - What differs in the report
 * @returns {any} The answer of `GET /nodes/:id/limits`
 */
const answer = (values, fields = {}) => ({
  nodeId: node.id,
  values,
  report: {
    own: OWN,
    applied: values,
    inForce: { ...OWN, ...values },
    above: [],
    isolated: true,
    unit: { memoryMax: 8 * GIB, cpuQuota: null, tasksMax: 2048 },
    problem: null,
    ...fields,
  },
});

/**
 * @param {any} data - What the node's settings read as
 * @returns {() => () => void} A story setup that answers with it
 */
const answering = data => () => {
  const get = spyOn(api, 'get').mockResolvedValue(data);
  const put = spyOn(api, 'put').mockResolvedValue(data);

  return () => {
    get.mockRestore();
    put.mockRestore();
  };
};

/** @returns {Promise<ReturnType<typeof within>>} The open dialog */
const opened = async () => {
  const element = await within(document.body).findByRole('dialog');

  return within(element);
};

/** @type {Meta<typeof NodeLimits>} */
export default {
  title: 'Pages/NodeSettings',
  component: NodeLimits,
  parameters: { layout: 'fullscreen' },
  render: (_args, { parameters }) =>
    html`<${NodeDialog}
      dialog=${{ kind: 'limits', node: parameters.node ?? node }}
      selfId="n_primary"
      onClose=${() => {}}
      reload=${async () => {}}
    />`,
};

const SET = { jobs: 4, loadPerCpu: 2.5, memoryMax: '12G' };

/**
 * Set values, one of them above what the installed unit allows.
 *
 * @type {StoryObj<typeof NodeLimits>}
 */
export const SetValues = {
  name: 'Set',
  beforeEach: answering(
    answer(SET, {
      inForce: { ...OWN, ...SET, memoryMax: String(8 * GIB) },
      above: ['memoryMax'],
    })
  ),
  play: async () => {
    const dialog = await opened();
    const jobs = await dialog.findByLabelText('Jobs at once');
    await expect(jobs).toHaveValue(4);
    await expect(jobs).toHaveAttribute('placeholder', '4');
    await expect(dialog.getByLabelText('Memory per job')).toHaveAttribute(
      'placeholder',
      '8.0 GiB'
    );
    await expect(
      dialog.getByText(/Memory per job is set above/)
    ).toHaveTextContent('8.0 GiB applies');
    await expect(dialog.queryByLabelText('Processes per job')).toBeNull();
    const save = dialog.getByRole('button', { name: 'Save' });
    await expect(save).toBeDisabled();
    const footnote = dialog.getByText(/The installed service allows/);
    await expect(
      footnote.compareDocumentPosition(save) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
    await userEvent.click(
      dialog.getByRole('button', { name: /Agent jobs and CI/ })
    );
    const tip = await dialog.findByRole('tooltip');
    await expect(tip).toHaveTextContent("Now 4, the node's own 3.");
    await userEvent.keyboard('{Escape}');

    await userEvent.clear(jobs);
    await userEvent.type(dialog.getByLabelText('Memory for all jobs'), '8g');
    await userEvent.click(save);
    await waitFor(() =>
      expect(api.put).toHaveBeenCalledWith('/nodes/n_sat/limits', {
        loadPerCpu: 2.5,
        memoryMax: '12G',
        maxTotal: '8G',
      })
    );
  },
};

/** @type {StoryObj<typeof NodeLimits>} */
export const Clear = {
  beforeEach: answering(answer({ jobs: 4 })),
  play: async () => {
    const dialog = await opened();
    const clear = await dialog.findByRole('button', {
      name: "Use the node's own",
    });
    await userEvent.click(clear);
    await waitFor(() =>
      expect(api.put).toHaveBeenCalledWith('/nodes/n_sat/limits', {})
    );
  },
};

/**
 * A process count set before the node had an agent user, which it would now
 * refuse along with every other change.
 *
 * @type {StoryObj<typeof NodeLimits>}
 */
export const LeftOverTaskLimit = {
  beforeEach: answering(answer({ jobs: 4, tasksMax: 4096 })),
  play: async () => {
    const dialog = await opened();
    const jobs = await dialog.findByLabelText('Jobs at once');
    await userEvent.clear(jobs);
    await userEvent.type(jobs, '5');
    await userEvent.click(dialog.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(api.put).toHaveBeenCalledWith('/nodes/n_sat/limits', { jobs: 5 })
    );
  },
};

/** @type {StoryObj<typeof NodeLimits>} */
export const Offline = {
  parameters: { node: { ...node, health: 'stale', pool: null } },
  beforeEach: answering(answer({ jobs: 4 }, { applied: {}, inForce: OWN })),
  play: async () => {
    const dialog = await opened();
    const status = await dialog.findByText(/node-2 is offline/);
    await expect(status).toHaveTextContent(
      'node-2 is offline. It takes these when it is back.'
    );
  },
};

/** @type {StoryObj<typeof NodeLimits>} */
export const OlderNode = {
  beforeEach: answering({ nodeId: node.id, values: {}, report: null }),
  play: async () => {
    const dialog = await opened();
    const notice = await dialog.findByText(
      /Update node-2 to change these here/
    );
    await expect(notice).toBeVisible();
    await expect(dialog.queryByRole('button', { name: 'Save' })).toBeNull();
  },
};

/** @type {StoryObj<typeof NodeLimits>} */
export const NodeDefaults = {
  beforeEach: answering(answer({}, { isolated: false, unit: null })),
  play: async () => {
    const dialog = await opened();
    await dialog.findByRole('group', { name: 'Jobs' });
    await expect(dialog.getByRole('group', { name: 'Memory' })).toBeVisible();
    const processor = dialog.getByRole('group', { name: 'Processor' });
    await expect(
      within(processor).getByLabelText('Processes per job')
    ).toHaveAttribute('placeholder', '2048');
    await expect(
      dialog.getByLabelText('Jobs at once')
    ).toHaveAccessibleDescription(
      /Agent jobs and CI share slots.*8 CPU threads/
    );
  },
};
