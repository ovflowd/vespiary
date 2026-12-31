import { useState } from 'preact/hooks';

import { Disclosure } from '../../components/disclosure.mjs';
import { FieldRow } from '../../components/field-row.mjs';
import { TextField } from '../../components/fields/text-field.mjs';
import { Badge } from '../../components/ui/badge.mjs';
import { Card } from '../../components/ui/card.mjs';
import { DataTable } from '../../components/ui/data-table.mjs';
import { Empty } from '../../components/ui/empty.mjs';
import { ErrorNotice } from '../../components/ui/error-notice.mjs';
import { Loaded } from '../../components/ui/loaded.mjs';
import { Time } from '../../components/ui/time.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { href } from '../../lib/router.mjs';
import { toastError } from '../../lib/toast.mjs';
import { useResource } from '../../lib/use-resource.mjs';
import { actorId, scopeId, Reference, useNames } from './names.mjs';

/** @import { Markup, Tone } from '../../types.d.ts' */

/** @type {Record<string, Tone>} */
const DECISION_TONES = {
  allow: 'ok',
  ask: 'warn',
  deny: 'danger',
  error: 'danger',
};

/**
 * Asks the gate which rules a shell command matches.
 *
 * @returns {Markup} The card
 */
const TryCommand = () => {
  const [command, setCommand] = useState('');
  const [verdict, setVerdict] = useState(
    /** @type {{ decision: string | null, why: string | null } | null} */ (null)
  );

  /** @param {SubmitEvent} event - The form's submit */
  const check = async event => {
    event.preventDefault();

    try {
      const result = await api.post('/security/gate/check', {
        tool: 'Bash',
        command: command.trim(),
      });
      setVerdict(result);
    } catch (error) {
      toastError(error);
    }
  };

  const decision = verdict?.decision ?? 'allow';

  return html`<${Card} title="Try a command">
    <p class="muted small">
      Enter a shell command to see which rules it matches: the built-in ones and
      <a href=${href('/settings/security')}>your own patterns</a>. The gate
      still denies an ask if an approver could not read the whole command.
    </p>
    <form onSubmit=${check}>
      <${FieldRow}>
        <${TextField}
          label="Command"
          value=${command}
          onInput=${setCommand}
          mono=${true}
          placeholder="git push --force origin main"
        />
        <button type="submit" disabled=${!command.trim()}>Check</button>
      <//>
    </form>
    ${
      verdict
        ? html`<p role="status">
            <${Badge} tone=${DECISION_TONES[decision] ?? 'neutral'}
              >${decision}<//
            >
            ${verdict.why || 'no rule matches'}
          </p>`
        : null
    }
  <//>`;
};

/**
 * One gated tool call.
 *
 * @param {{ entry: any, names: Map<string,string> }} props - An entry of the gate's audit log
 * @returns {Markup} The table row
 */
const DecisionRow = ({ entry, names }) =>
  html`<tr>
    <td data-label="When" class="small nowrap">
      <${Time} at=${Date.parse(entry.t)} />
    </td>
    <td data-label="Scope" class="small">
      <${Reference}
        id=${scopeId(entry.scope)}
        value=${entry.scope}
        names=${names}
      />
    </td>
    <td data-label="Decision">
      <${Badge} tone=${DECISION_TONES[entry.decision] ?? 'neutral'}
        >${entry.decision}<//
      >
      ${entry.approval ? html`<div class="muted small">${entry.approval}${entry.by ? html` by <${Reference} actor id=${actorId(entry.by)} value=${entry.by} names=${names} />` : null}</div>` : null}
    </td>
    <td data-label="Call" class="small">
      <pre
        class="call-block"
        tabindex="0"
        aria-label="Command"
      ><code>${entry.cmd}</code></pre>
    </td>
    <td data-label="Why" class="small">${entry.why}</td>
  </tr>`;

/**
 * The gate's latest decisions, newest first.
 *
 * @returns {Markup} The card
 */
export const RecentDecisions = () => {
  const audit = useResource(
    signal => api.get('/security/gate/audit?tail=200', { signal }),
    [],
    { intervalMs: 60_000 }
  );
  /** @type {any[]} */
  const entries = (audit.data?.entries ?? []).toReversed();
  const names = useNames(
    entries.flatMap(entry => [scopeId(entry.scope), actorId(entry.by)])
  );

  return html`<${Card} title="Recent decisions" flush=${true}>
    <${ErrorNotice} error=${audit.error} retry=${audit.reload} />
    <${Loaded}
      empty=${!audit.loading && entries.length === 0}
      fallback=${html`<${Empty} title="No gated tool calls yet" />`}
    >
      <${DataTable}
        busy=${audit.loading}
        class="table-wrap security-table gate-table"
        caption="Command gate decisions"
        columns=${['When', 'Scope', 'Decision', 'Call', 'Why']}
      >
        ${entries.map(entry => html`<${DecisionRow} entry=${entry} names=${names} />`)}
      <//>
    <//>
  <//>`;
};

/**
 * The built-in deny and ask rules, folded.
 *
 * @param
 * {{ rules: { deny: { why: string }[], ask: { why: string }[] } | undefined }}
 * props - The rules from GET /security/gate
 * @returns {Markup} The details element, or nothing before they loaded
 */
const BuiltInRules = ({ rules }) => {
  if (!rules) {
    return null;
  }

  return html`<${Disclosure}
    card
    label=${`Built-in rules (${rules.deny.length} refused, ${rules.ask.length} need approval)`}
  >
    <h3>Always refused</h3>
    <ul class="small">
      ${rules.deny.map(rule => html`<li>${rule.why}</li>`)}
    </ul>
    <h3>Need an approval</h3>
    <ul class="small">
      ${rules.ask.map(rule => html`<li>${rule.why}</li>`)}
    </ul>
  <//>`;
};

/**
 * The command gate: try a command, recent decisions and the built-in rules.
 *
 * @returns {Markup} The panel
 */
export const GatePanel = () => {
  const gate = useResource(
    signal => api.get('/security/gate', { signal }),
    [],
    { events: ['settings.changed'], intervalMs: 60_000 }
  );

  return html`<div class="stack">
    <${TryCommand} />
    <${RecentDecisions} />
    <${BuiltInRules} rules=${gate.data?.rules} />
  </div>`;
};
