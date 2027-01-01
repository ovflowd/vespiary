/** The title of the Tasks page, what its tabs add, and the dialogs for that. */

import { useState } from 'preact/hooks';

import { ActionButton } from '../../components/buttons/action-button.mjs';
import { Icon } from '../../components/icons.mjs';
import { PageHeader } from '../../components/ui/page-header.mjs';
import { html } from '../../lib/html.mjs';
import { deniedReason } from '../../lib/rights.mjs';
import { navigate } from '../../lib/router.mjs';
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
const QueueJob = ({ projects }) =>
  html`<${ActionButton}
    class="primary"
    disabled=${!projects.some(project => !deniedReason('queue', project))}
    denied=${deniedReason('queue')}
    onClick=${() => navigate('/queue?enqueue=1')}
  >
    <${Icon} name="plus" />Queue job
  <//>`;

/**
 * What the tab shown adds: tasks and goals, or a job for an issue.
 *
 * @param {{ planned: boolean, projects: any[], onAdd: () => void, onImport: () => void, onGoal: () => void }}
 * props - The tab, the projects, and how to add a task, some from issues, or a
 * goal
 * @returns {Markup} The buttons
 */
const AddButtons = ({ planned, projects, onAdd, onImport, onGoal }) => {
  if (!planned) {
    return html`<${QueueJob} projects=${projects} />`;
  }

  const denied = !projects.some(project => !deniedReason('request', project));

  return html`<${ActionButton}
      opensDialog=${true}
      disabled=${denied}
      denied=${deniedReason('request')}
      onClick=${onImport}
    >
      From issues
    <//>
    <${ActionButton}
      opensDialog=${true}
      disabled=${denied}
      denied=${deniedReason('request')}
      onClick=${onGoal}
    >
      New goal
    <//>
    <${ActionButton}
      class="primary"
      opensDialog=${true}
      disabled=${denied}
      denied=${deniedReason('request')}
      onClick=${onAdd}
    >
      <${Icon} name="plus" />Add task
    <//>`;
};

/**
 * The title of the page and what the tab shown adds, with the dialog of the
 * open issues.
 *
 * @param {{ written: boolean, projects: any[], chosen: string, board: any, onAdd: () => void, onGoal: () => void, onImported: () => unknown }}
 * props - Whether the written tasks show, the projects, the one the list
 * shows, the board shown, how to add a task and a goal, and what follows adding
 * some from issues
 * @returns {Markup} The header
 */
export const TasksHeader = ({
  written,
  projects,
  chosen,
  board,
  onAdd,
  onGoal,
  onImported,
}) => {
  const [importing, setImporting] = useState(false);
  /** Closes the dialog and reads what it added. */
  const close = () => {
    setImporting(false);
    void onImported();
  };

  // On a board filled by hand, what is added goes on it.
  const onto = board?.membership === 'added' && board.editable ? board : null;

  return html`<${PageHeader}
      title="Tasks"
      description="What you want done, and the issues that jobs work on."
    >
      <${AddButtons}
        planned=${written}
        projects=${projects}
        onAdd=${onAdd}
        onGoal=${onGoal}
        onImport=${() => setImporting(true)}
      />
    <//>
    ${
      importing &&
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
