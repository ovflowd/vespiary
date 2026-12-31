import { useEffect, useState } from 'preact/hooks';

import { plural } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import { usePrefixedId } from '../lib/use-prefixed-id.mjs';
import { useSubmit } from '../lib/use-submit.mjs';
import { bulkQuantity } from './bulk-confirmation.mjs';
import { BulkConfirmation } from './dialog.mjs';
import { LoadingStatus } from './skeleton.mjs';

/** @import { Markup } from '../types.d.ts' */
/** @import { BulkItem } from './bulk-confirmation.d.ts' */
/** @typedef {{count:number,expected:string,note?:Markup,items?:BulkItem[]}} Preview */
/** @typedef {{description:string,label?:string,noun?:string,plural?:string,title?:string,danger?:boolean,items?:(all:boolean)=>BulkItem[],preview?:(all:boolean)=>Promise<Preview>,run:(all:boolean,expected?:string)=>Promise<void>,selectedReason?:string,allReason?:string}} Removal */

/** @param {boolean} all - Entire filtered set
 * @param {number} count - Affected records
 * @returns {string} The formatted record count.
 */
export const confirmationText = (all, count) =>
  all && count > 100 ? String(count) : '';

/**
 * @param {Removal} remove - Permitted command
 * @param {boolean} all - Use filtered results
 * @param {number} count - Live size
 * @param {boolean} enabled - Whether this scope is being reviewed
 * @returns {{data?:Preview,error?:string,loading?:boolean}} Scope snapshot
 */
function usePreview(remove, all, count, enabled) {
  const [result, set] = useState(
    /** @type {{count:number,data?:Preview,error?:string}|null} */ (null)
  );
  useEffect(() => {
    const preview = remove.preview;
    if (!enabled || !preview) {
      return;
    }
    let current = true;
    set(null);
    /** Discard late responses when the inputs change or the dialog closes. */
    async function load() {
      try {
        const data = await preview?.(all);
        if (current) {
          set({ count, data });
        }
      } catch (error) {
        if (current) {
          set({ count, error: /** @type {Error} */ (error).message });
        }
      }
    }
    void load();
    return () => {
      current = false;
    };
  }, [enabled, count]);
  if (!enabled || !remove.preview) {
    return {};
  }
  return result?.count === count ? result : { loading: true };
}

/**
 * @param {{count:number,total:number,all:boolean,select:(value:boolean)=>void}} props - Distinct review scopes
 * @returns {Markup} Native radio group for choosing a scope
 */
function ScopeChoice({ count, total, all, select }) {
  const name = usePrefixedId('bulk-scope');
  return html`<fieldset class="bulk-scope">
    <legend>Scope</legend>
    ${[false, true].map(
      value =>
        html`<label class="check">
          <input
            type="radio"
            name=${name}
            checked=${all === value}
            onChange=${() => select(value)}
          />
          <span>${value ? 'All matching filters' : 'Selected'}</span>
          <span>${(value ? total : count).toLocaleString('en-US')}</span>
        </label>`
    )}
  </fieldset>`;
}

/** @typedef {{count:number,total:number,more?:boolean,remove:Removal,close:()=>void}} DialogProps */

/**
 * @param {Removal} remove - Command under review
 * @param {ReturnType<typeof usePreview>} preview - Active preview state
 * @param {boolean} all - Matching scope
 * @param {number} count - Live size before checking eligibility
 * @returns {{size:number,note?:Markup,items?:BulkItem[],expected?:string,unavailable:boolean,error?:string}} Current scope
 */
function activeScope(remove, preview, all, count) {
  const size = preview.data?.count ?? count;
  const note =
    preview.data?.note ??
    (preview.data && size !== count
      ? `Only ${plural(size, 'job is', 'jobs are')} eligible. Jobs under review are kept.`
      : '');
  return {
    size,
    note,
    error: preview.error,
    items: preview.data?.items ?? remove.items?.(all),
    expected: preview.data?.expected,
    unavailable: Boolean(
      (!all && remove.selectedReason) || (remove.preview && !preview.data)
    ),
  };
}

/**
 * A selection is a subset of the filtered results, so equal eligible counts
 * describe the same set.
 * @param {boolean} available - Matching scope is available
 * @param {Removal['preview']} preview - Whether the scopes need previews
 * @param {boolean} ready - Both previews are available
 * @param {number} extra - Additional eligible matches
 * @returns {boolean} Whether the scope changes the affected set
 */
const differentScopes = (available, preview, ready, extra) =>
  available && extra > 0 && (!preview || ready);

/**
 * @param {number} count - Selected rows
 * @param {number} total - Filtered rows
 * @param {boolean|undefined} more - There are unloaded rows
 * @param {boolean} onlyMatching - The selected scope is unavailable
 * @returns {boolean} Whether matching rows need to be reviewed
 */
const hasAdditionalScope = (count, total, more, onlyMatching) =>
  Boolean(total > count || more || onlyMatching);

/**
 * @param {DialogProps} props - Available scopes
 * @param {boolean} expanded - All matching was selected
 * @returns {ReturnType<typeof activeScope> & {all:boolean,distinct:boolean,selectedSize:number,matchingSize:number,loading?:boolean,matchingError?:string}} The snapshot and scope options
 */
function useScope({ count, total, more, remove }, expanded) {
  const onlyMatching = Boolean(remove.selectedReason && !remove.allReason);
  const hasMatching =
    !remove.allReason && hasAdditionalScope(count, total, more, onlyMatching);
  const selected = usePreview(remove, false, count, !remove.selectedReason);
  const matching = usePreview(remove, true, total, hasMatching);
  const selectedSize = selected.data?.count ?? count;
  const matchingSize = matching.data?.count ?? total;
  const distinct = differentScopes(
    hasMatching,
    remove.preview,
    Boolean((onlyMatching || selected.data) && matching.data),
    // A selection that cannot be used still has to be left by choice.
    onlyMatching ? Infinity : matchingSize - selectedSize
  );
  const all = distinct && expanded;
  return {
    ...activeScope(remove, all ? matching : selected, all, all ? total : count),
    all,
    distinct,
    selectedSize,
    matchingSize,
    loading: selected.loading || matching.loading,
    matchingError: all ? undefined : matching.error,
  };
}

/**
 * @param {DialogProps} props - Live scope and bulk command
 * @returns {Markup} Confirmation for the selected or filtered records.
 */
export function BulkDialog(props) {
  const { remove, close } = props;
  const {
    label = 'Delete',
    noun = 'record',
    plural: nouns = `${noun}s`,
  } = remove;
  const [expanded, setExpanded] = useState(false);
  const [typed, setTyped] = useState('');
  const scope = useScope(props, expanded);
  const required = confirmationText(scope.all, scope.size);
  const submit = useSubmit(() => remove.run(scope.all, scope.expected), {
    onSuccess: close,
  });
  const blocked =
    !scope.size ||
    scope.unavailable ||
    Boolean(submit.error || (required && typed !== required));
  return html`<${BulkConfirmation}
    title=${remove.title ?? `${label} ${scope.size === 1 ? noun : nouns}?`}
    description=${remove.description}
    confirmLabel=${`${label} ${bulkQuantity(scope.size, noun, nouns)}`}
    items=${scope.items}
    count=${scope.size}
    scope=${
      scope.distinct &&
      html`<${ScopeChoice}
        count=${scope.selectedSize}
        total=${scope.matchingSize}
        all=${scope.all}
        select=${(/** @type {boolean} */ value) => {
          setExpanded(value);
          setTyped('');
        }}
      />`
    }
    busy=${submit.busy}
    disabled=${blocked}
    error=${submit.error || scope.error}
    danger=${remove.danger !== false}
    close=${close}
    submit=${(/** @type {SubmitEvent} */ event) => !blocked && submit.onSubmit(event)}
  >
    ${scope.loading && html`<${LoadingStatus} label="Checking scope…" />`}
    ${[remove.allReason, remove.selectedReason, scope.note, scope.matchingError].filter(Boolean).map(text => html`<div class="bulk-note">${text}</div>`)}
    ${required && html`<label>Type ${required} to confirm<input inputmode="numeric" autocomplete="off" value=${typed} onInput=${(/** @type {Event} */ event) => setTyped(/** @type {HTMLInputElement} */ (event.currentTarget).value)} /></label>`}
  <//>`;
}
