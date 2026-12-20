import { useState } from 'preact/hooks';

import { api } from '../lib/api.mjs';
import { html } from '../lib/html.mjs';
import { toastError } from '../lib/toast.mjs';
import { ActionButton } from './buttons.mjs';
import { Modal, DialogActions } from './dialog.mjs';
import { Icon } from './icons.mjs';
import { Markdown } from './markdown.mjs';

/** @typedef {{name:string,text:string}} NoteFile */
/** @typedef {{files:NoteFile[],sections:{title:string,body:string}[],duplicates:number}} Plan */

/** Preview selected browser files before creating pending notes.
 * @param {{scope:string,projectId?:string,destination:string,status:string,done:()=>void,importOnly?:boolean}} props - Destination and refresh
 */
export const MemoryFiles = ({
  scope,
  projectId,
  destination,
  status,
  done,
  importOnly,
}) => {
  const [open, setOpen] = useState(false);
  return html`
    ${
      importOnly
        ? html`<button type="button" onClick=${() => setOpen(true)}>
            Import Markdown
          </button>`
        : html` <${ActionButton}
              class="icon"
              label="Import Markdown"
              tooltip=${true}
              title=${`Import Markdown into ${destination}`}
              opensDialog=${true}
              onClick=${() => setOpen(true)}
              ><${Icon} name="upload"
            /><//>
            <${ActionButton}
              class="icon"
              label="Export Markdown"
              tooltip=${true}
              title=${`Export Markdown from ${destination}`}
              onClick=${() => download(scope, status, projectId)}
              ><${Icon} name="download"
            /><//>`
    }
    ${open ? html`<${ImportDialog} scope=${scope} projectId=${projectId} destination=${destination} done=${done} cancel=${() => setOpen(false)} />` : null}
  `;
};

/** Read selected Markdown files within the upload budget.
 * @param {HTMLInputElement} input - Browser picker
 */
const readFiles = async input => {
  const notes = Array.from(input.files ?? []).filter(file =>
    /\.md$/i.test(file.name)
  );
  if (
    !notes.length ||
    notes.length > 500 ||
    notes.reduce((sum, file) => sum + file.size, 0) > 800000
  ) {
    throw new Error('Choose 1 to 500 Markdown files totaling at most 800 KB.');
  }
  const files = await Promise.all(
    notes.map(async file => {
      const text = await file.text();
      return { name: file.name, text };
    })
  );

  return files;
};

/** Keep asynchronous preview state scoped to this dialog.
 * @param {{scope:string,projectId?:string,done:()=>void,cancel:()=>void}} props - Destination and callbacks
 */
const useImport = ({ scope, projectId, done, cancel }) => {
  const [plan, setPlan] = useState(/** @type {Plan|null} */ (null));
  const [busy, setBusy] = useState(false);
  /** Reset the preview on cancellation. */
  const close = () => {
    cancel();
    setPlan(null);
  };
  /** Limit uploads before reading the selected files.
   * @param {Event} event - File selection
   */
  const preview = async event => {
    const input = /** @type {HTMLInputElement} */ (event.currentTarget);
    setPlan(null);
    setBusy(true);
    try {
      const files = await readFiles(input);
      const result = await api.post('/memories', {
        action: 'preview',
        scope,
        projectId,
        files,
      });
      setPlan({ ...result, files });
    } catch (error) {
      toastError(error);
    } finally {
      setBusy(false);
    }
  };
  /** Reuse the previewed bytes even if a file changed on disk. */
  const save = async () => {
    if (!plan || busy) {
      return;
    }
    setBusy(true);
    try {
      await api.post('/memories', {
        action: 'import',
        scope,
        projectId,
        files: plan.files,
      });
      close();
      done();
    } catch (error) {
      toastError(error);
    } finally {
      setBusy(false);
    }
  };

  return { close, save, busy, preview, plan };
};

/** Review pending sections before saving.
 * @param {Parameters<typeof useImport>[0] & {destination:string}} props - Destination and callbacks
 */
const ImportDialog = props => {
  const { close, save, busy, preview, plan } = useImport(props);
  return html`<${Modal}
    open=${true}
    title="Import Markdown"
    onClose=${close}
    onSubmit=${save}
  >
    <p>
      New notes will go to <strong>${props.destination}</strong> for review.
    </p>
    <label
      >Markdown files<input
        type="file"
        accept=".md"
        multiple
        disabled=${busy}
        onChange=${preview}
    /></label>
    <label
      >Notes folder<input
        type="file"
        webkitdirectory=""
        multiple
        disabled=${busy}
        onChange=${preview}
    /></label>
    ${
      plan
        ? html`<p>
              ${plan.sections.length} new · ${plan.duplicates} duplicates
              skipped
            </p>
            ${plan.sections.map(
              section =>
                html`<strong>${section.title}</strong>
                  <${Markdown}
                    source=${section.body}
                    variant="compact"
                    openRouteLinksInNewTab
                  />`
            )}`
        : null
    }
    <${DialogActions}
      label="Import for review"
      disabled=${busy || !plan?.sections.length}
      onCancel=${close}
    />
  <//>`;
};
/** Download all notes with the selected scope and review state.
 * @param {string} scope - Memory scope
 * @param {string} status - Review state
 * @param {string} [projectId] - Project
 */
const download = async (scope, status, projectId) => {
  try {
    const result = await api.post('/memories', {
      action: 'export',
      format: 'markdown',
      scope,
      status,
      projectId,
    });
    const link = document.createElement('a');
    link.href = URL.createObjectURL(
      new Blob([result.markdown], { type: 'text/markdown' })
    );
    link.download = 'MEMORY.md';
    link.click();
    URL.revokeObjectURL(link.href);
  } catch (error) {
    toastError(error);
  }
};
