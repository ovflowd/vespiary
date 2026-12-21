import { html } from '../../lib/html.mjs';
import {
  RelationBadge,
  StackPill,
  Stack,
  Relations,
  Lineage,
  RelationEvents,
  ChildList,
} from '../relations.mjs';

export default {
  title: 'Jobs/Relations',
  component: RelationBadge,
  subcomponents: {
    StackPill,
    Stack,
    Relations,
    Lineage,
    RelationEvents,
    ChildList,
  },
};
const root = {
  id: 'j_build',
  title: 'Save drafts',
  state: 'succeeded',
  provider: 'codex',
  createdBy: 'operator',
  createdAt: 1700000000000,
  actor: 'operator',
  reason: 'Test recovery',
  branch: 'main',
};
const types = [
  'parent',
  'followUpOf',
  'fixOf',
  'reviewOf',
  'retryOf',
  'rerunOf',
];
/** @param {number} count - Child count */
const parts = count =>
  Array.from({ length: count }, (_, i) => ({
    ...root,
    id: `j_part${i}`,
    title: `Check draft ${i + 1}`,
    state: i % 2 ? 'running' : 'failed',
    type: 'parent',
    relatedId: root.id,
  }));
const children = parts(7);
const parent = {
  ...root,
  relatedJobs: children,
  stack: [root, ...children],
  aggregate: { total: 7, done: 4, succeeded: 0, failed: 4 },
};
export const Badges = {
  render: () =>
    html`<div class="row">
      ${types.map(type => html`<${RelationBadge} edge=${{ ...root, type }} />`)}
    </div>`,
};
export const SevenParts = {
  render: () =>
    html`<${StackPill} job=${parent} /><${Relations}
        job=${parent}
        view=${() => {}}
      /><${RelationEvents} job=${parent} /> `,
};
export const Many = {
  render: () =>
    html`<${ChildList}
      job=${{ ...parent, relatedJobs: parts(43) }}
      reload=${() => {}}
    />`,
};
/** @param {number} index - Step */
function verdict(index) {
  return index === 8 ? 'Approved' : 'Changes requested';
}
const rounds = parts(9).map((part, i) => ({
  ...part,
  type: i % 2 ? 'fixOf' : 'reviewOf',
  state: 'succeeded',
  verdict: i % 2 ? '' : verdict(i),
  relatedId: i ? `j_part${i - 1}` : root.id,
}));
export const FiveRounds = {
  render: () => html`<${Stack} job=${{ ...root, stack: [root, ...rounds] }} />`,
};
export const FollowUp = {
  render: () =>
    html`<${Lineage}
      header
      job=${{ ...root, id: 'j_next', relations: [{ ...root, type: 'followUpOf' }] }}
    />`,
};
export const DeepChain = {
  render: () =>
    html`<${Lineage}
      header
      job=${{ ...rounds[8], stack: [root, ...rounds], relations: [rounds[7]] }}
    />`,
};
export const Single = {
  render: () =>
    html`<strong>${root.title}</strong
      ><${StackPill} job=${{ ...root, stack: [root] }} />`,
};
