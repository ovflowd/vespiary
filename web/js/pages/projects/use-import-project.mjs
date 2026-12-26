import { useProjectSubmit } from '../../components/dialog.mjs';
import { useClearDraft, useDiscardDraft } from '../../lib/draft-scope.mjs';
import { toast } from '../../lib/toast.mjs';
import { useDraft } from '../../lib/use-draft.mjs';

/** @import { Submission } from '../../types.d.ts' */

/**
 * Sets up a project import draft with the shared save and Back actions.
 * @template {Record<string, unknown>} T
 * @template {{name:string}} Project
 * @param {T} initial - Source-specific defaults
 * @param {(draft:T)=>Promise<Project>} save - Source-specific request
 * @param {(project:Project)=>void} onDone - Called once the import succeeds
 * @param {()=>void} onBack - Returns to source selection
 * @returns {{
 * draft: T;
 * set: <K extends keyof T>(key: K) => (value: T[K]) => void;
 * form: Submission & { labelDraft: [string, (text: string) => void] };
 * cancel: () => void
 * }} The import draft, field setter, submission state, and cancel handler
 */
export const useImportProject = (initial, save, onDone, onBack) => {
  const [draft, set] = useDraft(initial, 'project');
  const cancel = useDiscardDraft(onBack);
  const form = useProjectSubmit(
    () => save(draft),
    project => {
      toast(`Project ${project.name} imported.`, 'ok');
      onDone(project);
    }
  );

  return { draft, set, form, cancel };
};

/**
 * Drops the current source step before returning to the search.
 * @param {()=>void} onBack - Returns to source selection
 * @returns {() => void} A callback that clears the draft before showing the
 * source list
 */
export const useBackToSources = onBack => {
  const clear = useClearDraft();

  return () => {
    clear();
    onBack();
  };
};
