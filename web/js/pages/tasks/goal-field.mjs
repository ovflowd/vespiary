/** The goal a board is narrowed to. */

import { SelectField } from '../../components/fields/select-field.mjs';
import { html } from '../../lib/html.mjs';
import { useGoals } from './use-goals.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * @param {{ value: string, onChange: (value: string) => void }} props - The goal
 * a board is narrowed to
 * @returns {Markup | false} The select, once a goal was made
 */
export const GoalField = ({ value, onChange }) => {
  const { data } = useGoals(true, '');
  const options = new Map([['', 'Any goal']]);

  for (const { id, title } of data?.goals ?? []) {
    options.set(id, title);
  }

  if (value && !options.has(value)) {
    options.set(value, 'A goal');
  }

  return (
    options.size > 1 &&
    html`<${SelectField}
      label="Goal"
      value=${value}
      onChange=${onChange}
      options=${[...options].map(([id, label]) => ({ value: id, label }))}
    />`
  );
};
