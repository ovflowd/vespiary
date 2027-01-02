/** The title of the Tasks page, what its tabs add, and the dialogs for that. */

import { useState } from 'preact/hooks';

import { ActionButton } from '../../components/buttons/action-button.mjs';
import { Icon } from '../../components/icons.mjs';
import { Toggletip } from '../../components/tooltip.mjs';
import { PageHeader } from '../../components/ui/page-header.mjs';
import { html } from '../../lib/html.mjs';
import { deniedReason } from '../../lib/rights.mjs';
import { navigate } from '../../lib/router.mjs';
import { AddMany } from './add-many.mjs';
import { issuesOnto } from './board-add.mjs';
import { BoardDialogs, projectsOf } from './boards.mjs';
import { GoalDialog } from './goal-dialog.mjs';
import { IssueDialog } from './issue-dialog.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * Opens the queue form, on the Queue page, which needs a project.
 *
 * @param {{ projects: any[] }} props - The projects
 * @returns {Markup} The button
 */
export const QueueJob = ({ projects }) =>
  html`<${ActionButton}
    class="small"
    disabled=${!projects.some(project => !deniedReason('queue', project))}
    denied=${deniedReason('queue')}
    onClick=${() => navigate('/queue?enqueue=1')}
  >
    <${Icon} name="plus" />Queue job
  <//>`;

/**
 * The title of the page and what the tab shown adds, with the dialog of the
 * open issues.
 *
 * @param {{ projects: any[], chosen: string, board: any, onAdd: () => void, onGoal: () => void, onImported: () => unknown }}
 * props - The projects, the one the list
 * shows, the board shown, how to add a task and a goal, and what follows adding
 * some from issues
 * @returns {Markup} The header
 */
export const TasksHeader = ({
  projects,
  chosen,
  board,
  onAdd,
  onGoal,
  onImported,
}) => {
  const [importing, setImporting] = useState('');
  /** Closes the dialog and reads what it added. */
  const close = () => {
    setImporting('');
    void onImported();
  };

  // On a board filled by hand, what is added goes on it.
  const onto = board?.membership === 'added' && board.editable ? board : null;

  const writable = projects.filter(item => !deniedReason('request', item));
  const allowed = projectsOf(onto, writable);
  const canAdd = projectsOf(board, writable).length > 0;
  const canGoal = writable.length > 0;
  return html`<${PageHeader}
      title="Tasks"
      description="What you want done, and the issues that jobs work on."
    >
      <${AddButton}
        ...${{ canAdd, canImport: allowed.length > 0, canGoal, onGoal, onAdd, setImporting }}
      />
    <//>
    ${importing === 'many' && html`<${AddMany} projects=${allowed} chosen=${chosen} board=${onto} onClose=${close} />`}
    ${
      importing === 'issues' &&
      html`<${IssueDialog}
        projects=${projectsOf(onto, projects)}
        chosen=${chosen}
        ...${onto && issuesOnto(onto)}
        onClose=${close}
      />`
    }`;
};

/**
 * @param {{ written: any, projects: any[], chosen: string }} props - The
 * written tasks, the projects, and the one the list shows
 * @returns {Markup} The dialog of a board or a goal that is open
 */
export const WrittenDialogs = ({ written, projects, chosen }) => {
  const { goalDialog, setGoalDialog, reload } = written;

  return html`<${BoardDialogs} written=${written} projects=${projects} /> ${
      goalDialog &&
      html`<${GoalDialog}
        goal=${goalDialog.goal}
        projects=${projects}
        chosen=${chosen}
        onClose=${() => setGoalDialog(null)}
        onSaved=${() => {
          setGoalDialog(null);
          void reload();
        }}
      />`
    }`;
};

/**
 * @param {{canAdd:boolean,canImport:boolean,canGoal:boolean,onGoal:()=>void,onAdd:()=>void,setImporting:(kind:string)=>void}} props - Available creation actions
 * @returns {Markup} The split button
 */
const AddButton = ({
  canAdd,
  canImport,
  canGoal,
  onGoal,
  onAdd,
  setImporting,
}) => html`
  <div class="task-add">
    <${ActionButton}
      class="primary"
      opensDialog
      denied=${deniedReason('request')}
      disabled=${!canAdd}
      onClick=${onAdd}
      ><${Icon} name="plus" />Add task<//
    >
    ${
      (canImport || canGoal) &&
      html`<${Toggletip}
        label="More ways to add tasks"
        triggerClass="primary icon"
        icon=${html`<${Icon} name="down" />`}
        alignEnd
        closeOnSelect
      >
        ${
          canImport &&
          html`<${ActionButton}
              opensDialog
              onClick=${() => setImporting('issues')}
              ><${Icon} name="hash" />From issues<//
            >
            <${ActionButton} opensDialog onClick=${() => setImporting('many')}
              ><${Icon} name="tasks" />Add many<//
            >`
        }
        ${
          canGoal &&
          html`<${ActionButton} opensDialog onClick=${onGoal}
            ><${Icon} name="flag" />New goal<//
          >`
        }
      <//>`
    }
  </div>
`;
