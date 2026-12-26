import { Disclosure } from '../../components/disclosure.mjs';
import { TextField } from '../../components/fields/text-field.mjs';
import { PagingFooter, useWindowedList } from '../../components/paging.mjs';
import { SkeletonText } from '../../components/skeleton.mjs';
import { ErrorNotice } from '../../components/ui/error-notice.mjs';
import { Time } from '../../components/ui/time.mjs';
import { api } from '../../lib/api.mjs';
import { bytes } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { useResource } from '../../lib/use-resource.mjs';

/** @import { Markup } from '../../types.d.ts' */
/** @import { SyncDraft } from '../../lib/project-sources.mjs' */

const SHOWN_SKIPPED = 50;

/**
 * A file project's sync options: the exclude globs and how long a snapshot
 * is reused, and with `limits` its size, file count and time limits.
 *
 * @param {{ draft: SyncDraft, set: (key: keyof SyncDraft) => (value: string) => void, limits?: boolean }}
 * props - The draft, its setter factory, and whether to show the limits
 * @returns {Markup} The fields
 */
export const SyncFields = ({ draft, set, limits = false }) =>
  html`<div class="form-grid">
      <${TextField}
        label="Exclude"
        value=${draft.exclude}
        onInput=${set('exclude')}
        mono=${true}
        placeholder="node_modules, *.log"
        hint="Left out of the snapshot and never written back."
      />
      <${TextField}
        label="Reuse a snapshot for (minutes)"
        value=${draft.maxAgeMin}
        onInput=${set('maxAgeMin')}
        inputmode="numeric"
        placeholder="5"
      />
    </div>
    ${
      limits
        ? html`<div class="form-grid">
            <${TextField}
              label="Largest pull (bytes)"
              value=${draft.maxBytes}
              onInput=${set('maxBytes')}
              inputmode="numeric"
              placeholder="1073741824"
            />
            <${TextField}
              label="Most files"
              value=${draft.maxFiles}
              onInput=${set('maxFiles')}
              inputmode="numeric"
              placeholder="100000"
            />
            <${TextField}
              label="Pull and write timeout (seconds)"
              value=${draft.timeoutSec}
              onInput=${set('timeoutSec')}
              inputmode="numeric"
              placeholder="600"
            />
          </div>`
        : null
    }`;

/**
 * What the last pull of a file project found, and the paths it left out.
 *
 * @param {{ project: any }} props - A file project
 * @returns {Markup} The summary
 */
export const SnapshotSummary = ({ project }) => {
  const state = useResource(
    signal =>
      api.get(`/projects/${encodeURIComponent(project.id)}/snapshot`, {
        signal,
      }),
    [project.id]
  );
  const snapshot = state.data?.snapshot;
  /** @type {{ path: string, reason: string }[]} */
  const skipped = snapshot?.skipped ?? [];
  const { items, paging } = useWindowedList(
    skipped,
    snapshot?.commit,
    SHOWN_SKIPPED
  );

  if (state.error) {
    return html`<${ErrorNotice} error=${state.error} retry=${state.reload} />`;
  }

  if (!snapshot) {
    return html`<p class="muted small">
      ${state.loading ? html`<${SkeletonText} count=${1} label="Loading the snapshot" />` : 'Not pulled yet.'}
    </p>`;
  }

  return html`<div class="small">
    <p>
      Pulled <${Time} at=${snapshot.pulledAt} />: ${snapshot.files} files,
      ${bytes(snapshot.bytes)}, <code>${snapshot.commit.slice(0, 12)}</code>.
    </p>
    ${
      skipped.length > 0
        ? html`<${Disclosure} label=${`${skipped.length} left out`}>
            <ul>
              ${items.map(entry => html`<li><code>${entry.path}</code> <span class="muted">${entry.reason}</span></li>`)}
            </ul>
            ${paging ? html`<${PagingFooter} paging=${paging} />` : null}
          <//>`
        : null
    }
  </div>`;
};
