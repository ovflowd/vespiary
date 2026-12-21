import { html } from '../../lib/html.mjs';
import { SelectionBar } from '../selection-bar.mjs';

export default {
  title: 'Lists/SelectionBar',
  component: SelectionBar,
};

export const Selected = {
  render: () =>
    html`<${SelectionBar} count=${3} clear=${() => {}}
      ><button type="button">Dismiss</button><//
    >`,
};
