import { useEffect, useState } from 'preact/hooks';

import { ActionButton } from '../../components/buttons/action-button.mjs';
import { ChipsField } from '../../components/chips-field.mjs';
import { CheckField } from '../../components/fields/check-field.mjs';
import { SelectField } from '../../components/fields/select-field.mjs';
import { html } from '../../lib/html.mjs';
import { usePeople } from '../../lib/people.mjs';
import { may } from '../../lib/rights.mjs';
import { BoardPopover } from './board-menu.mjs';
import { GoalField } from './goal-field.mjs';
import { me } from './task-rights.mjs';

/** @import { Markup } from '../../types.d.ts' */
/** @typedef {{shared:boolean,membership:string,projects:string[],person:string,goal:string,q:string}} BoardDraft */
/**
 * @param {{ value: string, onChange: (value: string) => void }} props - The
 * person a board is narrowed to
 * @returns {Markup} The select
 */
const PersonField = ({ value, onChange }) => {
  const people = usePeople(true);
  const options = new Map([
    ['', 'Anybody'],
    ['me', 'Whoever looks'],
    ['nobody', 'Nobody, so Vespiary'],
  ]);

  for (const [id, { name }] of people ?? []) {
    options.set(id, id === me() ? `${name} (you)` : name);
  }

  if (value && !options.has(value)) {
    options.set(value, 'A person');
  }

  return html`<${SelectField}
    label="Done by"
    value=${value}
    onChange=${onChange}
    options=${[...options].map(([id, label]) => ({ value: id, label }))}
  />`;
};

/**
 * @param {{ draft: BoardDraft, board: any, projects: any[], change: (key: keyof BoardDraft) => (value: any) => void }}
 * props - The fields, the board being changed, the projects, and how to change
 * a field
 * @returns {Markup} What the board shows, and who sees it
 */
const ScopeFields = ({ draft, board, projects, change }) => {
  /**
   * @param {string} id - A project of the board
   * @returns {string} Its name, or a placeholder for one that is not listed
   */
  const nameOf = id =>
    projects.find(item => item.id === id)?.name ?? 'Unavailable project';
  /**
   * @param {string} text - What was typed
   * @returns {{ value: string | null, note?: string }} The project it names
   */
  const parse = text => {
    const name = text.trim();
    const found = projects.find(item => item.name === name);

    if (found) {
      return { value: found.id };
    }

    return { value: null, note: name ? 'No such project' : undefined };
  };

  return html`<${SelectField}
      label="Tasks"
      value=${draft.membership}
      onChange=${change('membership')}
      options=${[
        { value: 'matching', label: 'All that match' },
        { value: 'added', label: 'Only those added by hand' },
      ]}
    />
    <${ChipsField}
      label="Projects"
      values=${draft.projects}
      onChange=${change('projects')}
      parse=${parse}
      display=${nameOf}
      name=${nameOf}
      suggestions=${projects.filter(({ id }) => !draft.projects.includes(id)).map(({ name }) => name)}
      hint=${
        draft.shared
          ? 'A shared board names its projects.'
          : 'None means every project you can read.'
      }
    />
    ${
      draft.membership === 'matching' &&
      html`<div class="form-grid">
        <${PersonField} value=${draft.person} onChange=${change('person')} />
        <${GoalField} value=${draft.goal} onChange=${change('goal')} />
      </div>`
    }
    ${
      may('steer') &&
      html`<${CheckField}
        label="Shared"
        hint="Everybody who can read all of its projects sees it. Sharing takes the right to steer in each."
        checked=${draft.shared}
        disabled=${Boolean(board?.shared && !board.mine)}
        onChange=${change('shared')}
      />`
    }`;
};

/**
 * @param {any} board - Saved settings
 * @returns {BoardDraft} The editable filters
 */
const draftOf = board => ({
  shared: board.shared,
  membership: board.membership,
  projects: board.projects ?? [],
  q: board.filter.q ?? '',
  goal: board.filter.goal ?? '',
  person: board.filter.person ?? '',
});

/**
 * @param {BoardDraft} draft - Current filters
 * @param {BoardDraft} start - Initial scope
 * @returns {Record<string,unknown>} Unsaved query
 */
const previewOf = (draft, start) => {
  const { person, q, goal, projects, membership } = draft;
  const filter =
    membership === 'matching'
      ? {
          ...(person && { person }),
          ...(goal && { goal }),
          ...(q.trim() && { q: q.trim() }),
        }
      : {};
  // Sending an untouched project list could drop projects hidden from this reader.
  return {
    membership,
    filter,
    ...(JSON.stringify(projects) !== JSON.stringify(start.projects) && {
      projects: projects.length ? projects : null,
    }),
  };
};
/**
 * @param {any} board - Selected board
 * @returns {any} A preview and a patch pinned to the edited revision
 */
export const useBoardFilters = board => {
  const [edit, setEdit] = useState(
    /** @type {{id:string,revision:number,start:BoardDraft,draft:BoardDraft}|null} */ (
      null
    )
  );
  useEffect(() => setEdit(null), [board?.id, board?.editable]);
  if (!board?.editable) {
    return null;
  }
  const active = edit?.id === board.id ? edit : null;
  const start = active?.start ?? draftOf(board);
  const draft = active?.draft ?? start;
  const preview = previewOf(draft, start);
  const { shared } = draft;
  /** @param {keyof BoardDraft} key - Field
   * @returns {(value:any)=>void} Change handler */
  const change = key => value => {
    setEdit(previous => {
      const latest = previous?.id === board.id ? previous : active;
      const next = { ...(latest?.draft ?? draft), [key]: value };
      return JSON.stringify(next) === JSON.stringify(start)
        ? null
        : {
            id: board.id,
            revision: latest?.revision ?? board.revision,
            start,
            draft: next,
          };
    });
  };
  /** @returns {void} Drop the preview */
  const discard = () => setEdit(null);
  return {
    draft,
    change,
    discard,
    preview: active ? JSON.stringify(preview) : '',
    patch: {
      revision: active?.revision,
      ...preview,
      ...(shared !== start.shared && { shared }),
    },
  };
};

/**
 * @param {{board:any,projects:any[]}} props - Board filters and visible projects
 * @returns {Markup} Preview controls in the filter bar
 */
export const BoardFilters = ({ board, projects }) => {
  const { draft, change, discard, patch, preview } = board.filters;
  /** Save only the revision previewed. */
  const save = async () => {
    await board.patch(patch);
    discard();
  };
  return html`<${BoardPopover} label="Board filters" icon="filter" text
      >${() => html`<${ScopeFields} ...${{ draft, board, projects, change }} />`}<//
    >
    ${
      preview &&
      html`<div class="row">
        <button type="button" onClick=${discard}>Discard</button>
        <${ActionButton}
          class="primary"
          disabled=${draft.shared && !draft.projects.length}
          onClick=${save}
          >Save<//
        >
      </div>`
    }`;
};
