import { useRef, useState, useLayoutEffect } from 'preact/hooks';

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
/** @typedef {{id:string,title:string,scope:'project'|'shared'|'person',projectId?:string,pinned:boolean,score:number,semantic:boolean,matched:string[],tokens:number}} Match */
/** @typedef {{matches:Match[],excluded:{id:string,title:string,reason:string}[],budget:number,tokens:number}} Result */
/** @typedef {{projects:Project[],project:string,revision:number,create:(draft:{scope:string,projectId:string,body:string})=>void}} Props */

const examples = [
  'Fix the release install test',
  'Add a database migration',
  'Update the Dockerfile',
];
/** The reason the daemon gives for a match that is too long. */
const OVER_BUDGET = 'Over the token budget';
const labels = { project: 'Project', shared: 'Shared', person: 'Mine' };
const count = new Intl.NumberFormat('en-US');

/** Compare scores against the strongest included match.
 * @param {{item:Match,max:number}} props - Ranked note
 * @returns {Markup} A matched memory's title, scope, and reference text
 */
const MatchCard = ({ item, max }) => {
  const {
    id,
    title,
    scope,
    projectId,
    score,
    pinned,
    semantic,
    matched,
    tokens,
  } = item;
  const explanation = [
    pinned && 'Pinned',
    matched.length && `Matched: ${matched.join(', ')}`,
    semantic && 'Semantic match',
    !score && !pinned && 'Fallback by recency',
  ]
    .filter(Boolean)
    .join(' · ');
  const query = new URLSearchParams({ id, scope, project: projectId ?? '' });
  return html`<li class="row retrieval-match">
    <strong>${title}</strong><span class="chip">${labels[scope]}</span>
    <${Tooltip} content=${explanation}
      ><span tabindex="0" class="row small"
        >Relevance
        <meter aria-label="Relevance" min="0" max=${max} value=${score}></meter
        >${Number(score.toFixed(2))}</span
      ><//
    >
    <span class="small">${count.format(tokens)} tokens</span>
    <a
      href=${href(`/memory?${query}`)}
      target="_blank"
      rel="noopener"
      aria-label=${`Open ${title}`}
      >Open</a
    >
  </li>`;
};

/**
 * @param {{result:Result,add:()=>void}} props - Preview and draft action
 * @returns {Markup} Retrieved matches and budget usage, or the disabled notice
 */
const Results = ({ result, add }) => {
  const { matches, excluded, budget, tokens } = result;
  const max = Math.max(1, ...matches.map(m => m.score));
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
            <h2>Included (${matches.length})</h2>
            <ol class="stack">
              ${matches.map(item => html`<${MatchCard} key=${item.id} item=${item} max=${max} />`)}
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
      <ul>
        ${excluded.map(m => html`<li key=${m.id}>${m.title} — ${m.reason}</li>`)}
      </ul>
    </details>
  </div>`;
};

/** @param {KeyboardEvent & {currentTarget:HTMLDetailsElement}} event - Collapse and restore focus */
const collapse = event => {
  if (event.key === 'Escape' && !event.defaultPrevented) {
    event.currentTarget.open = false;
    event.currentTarget.querySelector('summary')?.focus();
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
  /** @param {KeyboardEvent} event - Prompt keyboard shortcut */
  const enter = event => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      input.current?.form?.requestSubmit();
    }
  };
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
    enter,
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
    <form class="row" onSubmit=${submit.onSubmit}>
      <${ProjectPicker}
        label="Job project"
        projects=${projects}
        value=${projectId}
        onChange=${setProject}
      />
      <label class="field"
        >Task description
        <textarea
          rows="1"
          maxlength="8000"
          placeholder="Describe a task…"
          ref=${input}
          value=${body}
          onInput=${(/** @type {{currentTarget:HTMLTextAreaElement}} */ e) => setBody(e.currentTarget.value)}
          onKeyDown=${enter}
        ></textarea>
      </label>
      <button class="primary" type="submit" disabled=${!valid || submit.busy}>
        ${submit.busy ? 'Running…' : 'Run'}
      </button>
    </form>
    ${!projects.length ? html`<p>Add a project to test retrieval.</p>` : null}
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
  `;
};

/**
 * @param {Props} props - Filter and new memory action
 * @returns {Markup} A disclosure with the retrieval form and matching memories
 */
export const Retrieval = props => {
  const { projects, create } = props;
  const state = useRetrieval(props);
  const { current, submit, projectId, body } = state;
  return html`<details class="card retrieval" onKeyDown=${collapse}>
    <summary>Test memory retrieval</summary>
    <div class="stack">
      <p>
        Type a task like you would give a job. See which memories it would
        receive and why.
      </p>
      <${Prompt} projects=${projects} state=${state} />
      <details>
        <summary>How does this work?</summary>
        <p>
          Jobs take pinned memories first, then the most relevant project,
          shared and personal memories within the token budget. Suggestions need
          approval first.
        </p>
      </details>
      ${submit.error ? html`<div role="alert" class="error">${submit.error}</div>` : null}
      <div aria-live="polite" aria-atomic="true">
        ${current ? html`<${Results} result=${current} add=${() => create({ scope: 'project', projectId, body })} />` : null}
      </div>
    </div>
  </details>`;
};
