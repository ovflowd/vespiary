import { useState } from 'preact/hooks';

import { TextField } from '../../components/fields/text-field.mjs';
import { Card } from '../../components/ui/card.mjs';
import { html } from '../../lib/html.mjs';
import { readPreference, writePreference } from '../../lib/storage.mjs';

/** @import { Markup } from '../../types.d.ts' */

const KEY = 'vespiary.activityLimit';
const MIN = 10;
const MAX = 100;

/**
 * Check both stored preferences and edits before applying them.
 * @param {number} limit - Event count
 * @returns {boolean} Whether the count fits the feed
 */
const valid = limit => Number.isInteger(limit) && limit >= MIN && limit <= MAX;

/** Read this browser's activity limit, ignoring stale or invalid values.
 * @returns {number} The saved activity row limit or its default
 */
export const activityLimit = () => {
  const count = Number(readPreference(KEY));
  return valid(count) ? count : 25;
};

/** Browser preferences stay separate from the daemon's settings editor.
 * @returns {Markup} The field for changing the live activity row limit
 */
export const DashboardSettings = () => {
  const [value, setValue] = useState(() => String(activityLimit()));

  /** @param {string} next - Draft count */
  const edit = next => {
    setValue(next);
    if (valid(Number(next))) {
      writePreference(KEY, String(Number(next)));
    }
  };

  return html`<${Card} title="Dashboard">
    <${TextField}
      label="Live activity events"
      type="number"
      min=${MIN}
      max=${MAX}
      value=${value}
      onInput=${edit}
      error=${valid(Number(value)) ? null : 'Enter a whole number from 10 to 100.'}
      hint="Keep 10–100 recent events for Overview. Older events can supply missing titles."
    />
  <//>`;
};
