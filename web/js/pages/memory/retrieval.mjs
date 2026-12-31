import { useRef, useState, useLayoutEffect } from 'preact/hooks';

import { Modal } from '../../components/dialog.mjs';
import { FieldRow } from '../../components/field-row.mjs';
import { Icon } from '../../components/icons.mjs';
import { SkeletonText } from '../../components/skeleton.mjs';
import { Tooltip } from '../../components/tooltip.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { href } from '../../lib/router.mjs';
import { useSubmit } from '../../lib/use-submit.mjs';
import { ProjectPicker } from './dialogs.mjs';

/** @import { Markup, Submission } from '../../types.d.ts' */
/** @import { Dispatch, StateUpdater } from 'preact/hooks' */
/** @import { RefObject } from 'preact' */

/** @import {Project} from '../../components/project-link.mjs' */
/** @typedef {{id:string,title:string}} Note */
/** @typedef {{pinned:boolean,score:number,semantic:boolean,matched:string[],matchedTags?:string[],matchedWords?:string[]}} Evidence */
/** @typedef {Note & Evidence & {scope:'project'|'shared'|'person',projectId?:string,tokens:number}} Match */
/** @typedef {Note & {reason:string} & Partial<Evidence>} Excluded */
/** @typedef {{matches:Match[],excluded:Excluded[],budget:number,tokens:number}} Result */
/** @typedef {{open:boolean,close:()=>void,projects:Project[],project:string,revision:number,create:(draft:{scope:string,projectId:string,body:string})=>void}} Props */

const examples = [
  'Fix the release install test',
  'Add a database migration',
  'Update the Dockerfile',
];
/** The reason the daemon gives for a match that is too long. */
const OVER_BUDGET = 'Over the token budget';
const labels = { project: 'Project', shared: 'Shared', person: 'Mine' };
const count = new Intl.NumberFormat('en-US');

/**
 * Sort only the preview. Jobs still take pins first, even with no word hits.
 * @param {{score?:number}} a - First result
 * @param {{score?:number}} b - Second result
 * @returns {number} Strongest first, unscored exclusions last
 */
const byScore = (a, b) => (b.score ?? -1) - (a.score ?? -1);

/** @param {Match|Excluded} item - Ranked note or exclusion
 * @returns {string} Evidence available from this daemon
 */
const explain = item => {
  const { score, pinned, semantic, matched, matchedTags, matchedWords } = item;
  return [
    pinned && 'Pinned',
    matchedTags?.length && `Tags: ${matchedTags.join(', ')}`,
    matchedWords?.length && `Words: ${matchedWords.join(', ')}`,
    !matchedWords && matched?.length && `Matched: ${matched.join(', ')}`,
    semantic && 'Semantic match',
    score === 0 &&
      !pinned &&
      (!('reason' in item) || item.reason === OVER_BUDGET) &&
      'Fallback by recency',
  ]
    .filter(Boolean)
    .join(' · ');
};

/** One matching tag (five points) gives half the scale.
 * @param {{item:Match|Excluded}} props - Preview row
 * @returns {Markup} Match evidence and the job's inclusion decision
 */
const MatchCard = ({ item }) => {
  const { id, title, score } = item;
  const included = !('reason' in item);
  const explanation = explain(item);
  const value =
    score === undefined ? null : Math.round((100 * score) / (score + 5));
  const query =
    included &&
    new URLSearchParams({
      id,
      scope: item.scope,
      project: item.projectId ?? '',
    });
  return html`<li class="retrieval-match">
    <div>
      <div class="row">
        <strong>${title}</strong>
        ${
          included
            ? html`<span class="chip">${labels[item.scope]}</span>
                <span class="small">${count.format(item.tokens)} tokens</span>
                <${Tooltip} content="Open" toggleOnClick=${false}
                  ><a
                    class="button small icon ghost"
                    href=${href(`/memory?${query}`)}
                    target="_blank"
                    rel="noopener"
                    aria-label=${`Open ${title}`}
                    ><${Icon} name="external" /></a
                ><//>`
            : html`<span class="small">${item.reason}</span>`
        }
      </div>
      ${explanation && html`<div class="small muted">${explanation}</div>`}
    </div>
    ${
      value !== null &&
      html`<div class="retrieval-score">
        <span>Match score</span><strong>${value}/100</strong>
        <meter
          aria-label=${`Match score for ${title}`}
          min="0"
          max="100"
          value=${value}
        ></meter>
      </div>`
    }
  </li>`;
};

/**
 * @param {{result:Result,add:()=>void}} props - Preview and draft action
 * @returns {Markup} Retrieved matches and budget usage, or the disabled notice
 */
const Results = ({ result, add }) => {
  const { matches, excluded, budget, tokens } = result;
  const oversized =
    !matches.length && excluded.some(m => m.reason === OVER_BUDGET);
  if (!budget) {
    return html`<p>Memory retrieval is disabled.</p>`;
  }
  return html`<div class="stack">
    <label
      >Using ${count.format(tokens)} of ${count.format(budget)} tokens
      <progress
        aria-label="Token budget"
        value=${tokens}
        max=${budget}
      ></progress
    ></label>
    ${
      matches.length
        ? html`<div>
            <h3>Included in the job (${matches.length})</h3>
            <ol class="stack">
              ${matches.toSorted(byScore).map(item => html`<${MatchCard} key=${item.id} item=${item} />`)}
            </ol>
            <small class="muted"
              >The total includes the job’s context instructions.</small
            >
          </div>`
        : html`<div class="row">
            ${oversized ? 'The memories for this task do not fit the token budget.' : html`Nothing matches this task. Add a memory about it? <button type="button" onClick=${add}>New memory</button>`}
          </div>`
    }
    <details open=${oversized}>
      <summary>Not included (${excluded.length})</summary>
      <ul class="stack">
        ${excluded.toSorted(byScore).map(item => html`<${MatchCard} key=${item.id} item=${item} />`)}
      </ul>
    </details>
  </div>`;
};

/** @param {KeyboardEvent} event - Prompt keyboard shortcut */
const submitOnShortcut = event => {
  if (
    event.key === 'Enter' &&
    (event.ctrlKey || event.metaKey) &&
    !event.isComposing
  ) {
    event.preventDefault();
    /** @type {HTMLTextAreaElement} */ (
      event.currentTarget
    ).form?.requestSubmit();
  }
};

/**
 * @param {Props} props - Project filter and available projects
 * @returns {{
 * projectId: string;
 * setProject: Dispatch<StateUpdater<string | null>>;
 * input: RefObject<HTMLTextAreaElement | null>;
 * valid: boolean;
 * body: string;
 * setBody: (text: string) => void;
 * submit: Submission;
 * enter: (event: KeyboardEvent) => void;
 * current: (Result & { revision: number; body: string; projectId: string
 * }) | null }} Project and prompt state, submission controls, and the current
 * result
 */
const useRetrieval = ({ projects, project, revision }) => {
  const [selected, setProject] = useState(project || null);
  useLayoutEffect(() => setProject(project || null), [project]);
  const projectId =
    selected === '' || projects.some(p => p.id === selected)
      ? (selected ?? '')
      : (projects[0]?.id ?? '');
  const [body, setBody] = useState('');
  const [result, setResult] = useState(
    /** @type {(Result & {revision:number,body:string,projectId:string})|null} */ (
      null
    )
  );
  const input = useRef(/** @type {HTMLTextAreaElement|null} */ (null));
  /**
   * Keeps the project shown with the text typed for it, since a project added
   * elsewhere can become the first of the list.
   *
   * @param {string} text - Task description
   */
  const write = text => {
    setBody(text);
    if (projectId) {
      setProject(projectId);
    }
  };
  const valid = Boolean(projectId && body.trim());
  const submit = useSubmit(async () => {
    if (!valid) {
      return;
    }
    input.current?.focus();
    setResult(null);
    const data = await api.post('/memories', {
      action: 'retrieve',
      body,
      projectId,
    });
    setResult({ ...data, body, projectId, revision });
  });
  const current =
    result?.revision === revision &&
    result.body === body &&
    result.projectId === projectId
      ? result
      : null;
  return {
    projectId,
    setProject,
    input,
    valid,
    body,
    setBody: write,
    submit,
    enter: submitOnShortcut,
    current,
  };
};
/**
 * @param {{projects:Project[],state:ReturnType<typeof useRetrieval>}} props - Test inputs
 * @returns {Markup} The project and prompt fields for a retrieval test
 */
const Prompt = ({ projects, state }) => {
  const { projectId, setProject, input, valid, body, setBody, submit, enter } =
    state;
  return html`
    <form class="stack" onSubmit=${submit.onSubmit}>
      <label class="field"
        >Task description
        <textarea
          rows="4"
          maxlength="8000"
          placeholder="Describe the task as you would for a job…"
          ref=${input}
          value=${body}
          onInput=${(/** @type {{currentTarget:HTMLTextAreaElement}} */ e) => setBody(e.currentTarget.value)}
          onKeyDown=${enter}
        ></textarea>
      </label>
      <div class="row">
        ${examples.map(
          example =>
            html`<button
              class="small"
              type="button"
              onClick=${() => {
                setBody(example);
                input.current?.focus();
              }}
            >
              ${example}
            </button>`
        )}
      </div>
      <${FieldRow}>
        <${ProjectPicker}
          label="Job project"
          projects=${projects}
          value=${projectId}
          onChange=${setProject}
        />
        <span class="small muted retrieval-shortcut">Ctrl/⌘ + Enter</span>
        <button class="primary" type="submit" disabled=${!valid || submit.busy}>
          ${submit.busy ? 'Running…' : 'Run'}
        </button>
      <//>
    </form>
    ${!projects.length ? html`<p>Add a project to test retrieval.</p>` : null}
  `;
};

/**
 * @param {Props} props - Filter and new memory action
 * @returns {Markup} A dialog with the retrieval form and matching memories
 */
export const Retrieval = props => {
  const { projects, create, open, close } = props;
  const state = useRetrieval(props);
  const { current, submit, projectId, body } = state;
  return html`<${Modal}
    class="retrieval"
    title="Test memory retrieval"
    open=${open}
    onClose=${close}
    size="lg"
  >
    <${Prompt} projects=${projects} state=${state} />
    <details>
      <summary>How does this work?</summary>
      <p>
        Jobs take pinned memories first, then the most relevant project, shared
        and personal memories within the token budget. Suggestions need approval
        first. The match score estimates relevance to the task. It cannot
        predict how an agent will use a memory. Matching tags, words and
        semantic similarity raise the score. Pins and recent notes can be
        included even with a score of zero.
      </p>
    </details>
    ${submit.error ? html`<div role="alert" class="error">${submit.error}</div>` : null}
    ${submit.busy ? html`<${SkeletonText} label="Testing memory retrieval" />` : null}
    <div aria-live="polite" class="retrieval-results">
      ${
        current
          ? html`<${Results}
              result=${current}
              add=${() => {
                close();
                create({ scope: 'project', projectId, body });
              }}
            />`
          : null
      }
    </div>
  <//>`;
};
