import { useState } from 'preact/hooks';

import { IconButton } from '../../components/buttons/icon-button.mjs';
import { SubmitButton } from '../../components/buttons/submit-button.mjs';
import { FormActions } from '../../components/fields/form-actions.mjs';
import { TextField } from '../../components/fields/text-field.mjs';
import { MarkdownField } from '../../components/markdown-field.mjs';
import { SkeletonCard } from '../../components/skeleton.mjs';
import { Card } from '../../components/ui/card.mjs';
import { ErrorNotice } from '../../components/ui/error-notice.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { mayEverywhere } from '../../lib/rights.mjs';
import { patchSection } from '../../lib/settings.mjs';
import { toast } from '../../lib/toast.mjs';
import { useResource } from '../../lib/use-resource.mjs';

/** @import { Resource, SettingsEntry, Markup } from '../../types.d.ts' */

/** @typedef {{question:string,answer:string}} Rule */

const section = 'requests';

/**
 * Load versioned standing answers and save changes without discarding failed edits.
 * @returns {{
 * busy: boolean;
 * rules: Rule[];
 * save: (next: Rule[]) => Promise<boolean>;
 * settings: Resource<SettingsEntry> & {replace: (value: SettingsEntry) =>
 * void
 * }}} Standing answers, save state, and the settings resource
 */
const useAnswers = () => {
  const [busy, setBusy] = useState(false);
  const settings = useResource(
    signal => api.get(`/settings/${section}`, { signal }),
    [],
    { events: ['settings.*'] }
  );
  /** @type {Rule[]} */
  const rules = settings.data?.value.standingAnswers ?? [];

  /**
   * @param {Rule[]} next - New rules in match order
   * @returns {Promise<boolean>} Whether the updated standing answers were saved
   */
  const save = async next => {
    setBusy(true);
    try {
      await patchSection(
        section,
        { standingAnswers: next },
        settings.data?.version
      );
      await settings.reload();
      toast('Standing answers saved.', 'ok');
      return true;
    } catch (error) {
      toast(/** @type {Error} */ (error).message, 'danger');
      return false;
    } finally {
      setBusy(false);
    }
  };

  return { busy, rules, save, settings };
};

/**
 * @param {Pick<ReturnType<typeof useAnswers>, 'busy'|'rules'|'save'>} props - Stored rules and writer
 * @returns {Markup} The saved answers and removal actions, or an empty message
 */
const AnswerList = ({ busy, rules, save }) =>
  rules.length
    ? html`<ol class="setting-list">
        ${rules.map(
          (rule, index) =>
            html`<li>
              <div>
                <strong>${rule.question}</strong>
                <div class="muted">${rule.answer}</div>
              </div>
              ${
                mayEverywhere('manage') &&
                html`<${IconButton}
                  icon="trash"
                  label=${`Remove ${rule.question}`}
                  disabled=${busy}
                  onClick=${() => save(rules.filter((_, n) => n !== index))}
                />`
              }
            </li>`
        )}
      </ol>`
    : html`<p class="muted">No standing answers yet.</p>`;

/** List and manage the questions the daemon can answer without waking anyone.
 * @returns {Markup} Standing answers settings card
 */
export const StandingAnswers = () => {
  const { busy, rules, save, settings } = useAnswers();
  if (settings.loading) {
    return html`<${SkeletonCard}
      shape="form"
      label="Loading standing answers"
    />`;
  }
  return html`<${Card} title="Standing answers">
    <p class="muted">
      Vespiary answers matching job questions automatically. Matching ignores
      capitalization, spacing and a final question mark.
    </p>
    <${ErrorNotice} error=${settings.error} retry=${settings.reload} />
    ${
      settings.data &&
      html`
        <${AnswerList} rules=${rules} busy=${busy} save=${save} />
        ${mayEverywhere('manage') && html`<${AnswerForm} save=${save} disabled=${busy || rules.length >= 100} rules=${rules} />`}
      `
    }
  <//>`;
};

/**
 * @param {Pick<ReturnType<typeof useAnswers>, 'rules'|'save'> & {disabled:boolean}} props - Add controls
 * @returns {Markup} The fields for adding a question and its standing answer
 */
const AnswerForm = ({ save, rules, disabled }) => {
  const [question, setQuestion] = useState('');
  const [answer, setAnswer] = useState('');

  /** @param {SubmitEvent} event - New rule submission */
  const add = async event => {
    event.preventDefault();
    const saved = await save([
      ...rules,
      { question: question.trim(), answer: answer.trim() },
    ]);
    if (saved) {
      setQuestion('');
      setAnswer('');
    }
  };

  return html`<form class="form setting-form" onSubmit=${add}>
    <h3>Add a standing answer</h3>
    <${TextField}
      label="When a job asks"
      value=${question}
      onInput=${setQuestion}
      required
    />
    <${MarkdownField}
      label="Answer with"
      value=${answer}
      onInput=${setAnswer}
      required
      rows=${3}
    />
    <${FormActions}>
      <${SubmitButton}
        disabled=${disabled || !question.trim() || !answer.trim()}
        >Add<//
      >
    <//>
  </form>`;
};
