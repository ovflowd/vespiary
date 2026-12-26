import { signal } from '@preact/signals';
import { useEffect, useLayoutEffect, useState } from 'preact/hooks';

import { api } from '../lib/api.mjs';
import { html } from '../lib/html.mjs';
import { isAdmin } from '../lib/rights.mjs';
import { authState } from '../lib/session.mjs';
import { readPreference, writePreference } from '../lib/storage.mjs';
import { statement, termsFor, TERMS, termsFailure } from '../lib/terms.mjs';
import { ActionButton } from './buttons/action-button.mjs';
import { IconButton } from './buttons/icon-button.mjs';
import { countWords } from './count-label.mjs';
import { DialogActions, Modal } from './dialog.mjs';
import { Icon } from './icons.mjs';
import { IntegrationIcon } from './integration-icon.mjs';
import { Badge } from './ui/badge.mjs';
import { Time } from './ui/time.mjs';
import { UserLink } from './user-link.mjs';

/** @import { Markup } from '../types.d.ts' */
/** @typedef {{id:string,kind:string,name?:string,version?:string}} Target */
/** @typedef {Target & {key:string}} Pending */
/** @typedef {{targets:Target[], resolve:(answer:boolean)=>void}} Review */
export const pendingReviews = signal(/** @type {Pending[]} */ ([]));
const request = signal(/** @type {Review|null} */ (null));

/**
 * @param {Target[]} targets - One deliberate decision per connection
 * @returns {Promise<boolean>} Whether the check passes for one deliberate decision per connection.
 */
const confirmReviews = targets => {
  const { promise, resolve } = /** @type {PromiseWithResolvers<boolean>} */ (
    Promise.withResolvers()
  );
  request.value?.resolve(false);
  request.value = { targets, resolve };
  return promise;
};

/**
 * @param {string} kind - Provider whose version the user will see
 * @returns {Promise<{ challengeId: any; termsVersion: string }>} Promise for the challenge id and version.
 */
const challenge = async kind => {
  const policy = termsFor(kind);
  const { challengeId, termsVersion } = await api.post(
    '/integrations/terms/challenge',
    { kind }
  );
  if (termsVersion && termsVersion !== policy.version) {
    throw new Error(
      'Terms changed. Refresh the dashboard to review the new notice.'
    );
  }
  return { challengeId, termsVersion: policy.version };
};

/**
 * @param {string} kind - Service being connected
 * @returns {Promise<{ accepted: true; challengeId: any; termsVersion: string }>} Promise for the receipt and accepted.
 */
export const reviewTerms = async kind => {
  const receipt = await challenge(kind);
  const accepted = await confirmReviews([{ kind, id: kind }]);
  if (!accepted) {
    throw new Error('Terms were not accepted.');
  }
  return { ...receipt, accepted };
};

/** @param {Target[]} targets - Existing integrations, even when several share a kind
 * @param {()=>void} [reload] - Refresh a local card after saving
 * @returns {Promise<boolean>} Whether the check passes for refresh a local card after saving.
 */
export const reviewExisting = async (targets, reload) => {
  const receipts = await Promise.all(
    targets.map(target => challenge(target.kind))
  );
  const accepted = await confirmReviews(targets);
  if (!accepted) {
    return false;
  }
  try {
    for (const [index, target] of targets.entries()) {
      await api.post(`/integrations/${encodeURIComponent(target.id)}/terms`, {
        ...receipts[index],
        accepted,
      });
      pendingReviews.value = pendingReviews.value.filter(
        item => item.id !== target.id
      );
    }
  } finally {
    reload?.();
  }
  return true;
};

/**
 * @param {string} kind - Integration to summarize
 * @returns {string[]} The account or capability labels displayed for the integration.
 */
const summary = kind => {
  if (kind === 'claude') {
    return [
      'Don’t route other people’s requests through a personal subscription.',
      'Use Anthropic’s sign-in. Check if automation requires an API key.',
      'Check the terms of any upstream model provider.',
    ];
  }
  if (['ollama', 'mlx'].includes(kind)) {
    return [
      'Check that each model license allows automation.',
      'Check the registry’s access requirements.',
      'Review the rules of each model publisher.',
    ];
  }
  if (!termsFor(kind).terms) {
    return [
      'Ask the operator or publisher about automated use.',
      'Confirm which credentials you may use.',
      'Check the license and any data sharing rules.',
    ];
  }
  if (['codex', 'opencode', 'grok', 'copilot', 'perplexity'].includes(kind)) {
    return [
      'Check that your plan allows automated jobs.',
      'Find out if you need an API key or can use your subscription.',
      'Review the terms of any upstream model provider.',
    ];
  }
  return [
    'Check that automation is allowed on your plan.',
    'Confirm access permissions and rate limits.',
    'Review what data you may share with other services.',
  ];
};

/**
 * @param {{target:Target}} props - Service and connection label
 * @returns {Markup} Markup for the integration icon, or no content when hidden.
 */
const Heading = ({ target }) => {
  const policy = termsFor(target.kind);
  return html`<span class="terms-heading">
    <${IntegrationIcon} kind=${target.kind} />
    <span
      >Review ${policy.name}
      terms${target.name && target.name !== policy.name ? html`<span class="small muted terms-name">${target.name}</span>` : null}</span
    >
    <${Badge} plain=${true}
      ><span class="sr-only">Version </span>${policy.version}<//
    >
  </span>`;
};

/**
 * @param {{target:Target, multiple:boolean, checked:boolean, toggle:()=>void}} props - One acknowledgement
 * @returns {Markup} Markup for the heading, or no content when hidden.
 */
const Notice = ({ target, multiple, checked, toggle }) => {
  const policy = termsFor(target.kind);
  const links = [
    ['Terms', policy.terms],
    ['Usage policy', policy.usage],
    ['Credential rules', policy.guidance],
  ];
  return html`<section class="terms-notice">
    ${multiple ? html`<h3><${Heading} target=${target} /></h3>` : null}
    <ul class="terms-summary">
      ${summary(target.kind).map((text, index) => html`<li><${Icon} name=${['play', 'key', 'network'][index]} /><span>${text}</span></li>`)}
    </ul>
    <details>
      <summary>Show the full notice</summary>
      <p>
        Check the current terms (version ${policy.version}). ${policy.notes}
      </p>
    </details>
    ${policy.terms ? html`<div class="row control-row" data-size="small">${links.map(([label, url]) => (url ? html`<a class="button small" href=${url} target="_blank" rel="noopener noreferrer">${label}<${Icon} name="external" /><span class="sr-only"> (opens in a new tab)</span></a>` : null))}</div>` : null}
    <label class="terms-check">
      <input type="checkbox" required checked=${checked} onChange=${toggle} />
      <span
        >${multiple && target.name ? html`<strong>${target.name} · </strong>` : null}${statement(policy)}</span
      >
    </label>
  </section>`;
};

/** Release the caller when a dialog or its host is dismissed. */
export const cancelReview = () => {
  request.value?.resolve(false);
  request.value = null;
};

/**
 * Keep decisions scoped to the current request, including after cancellation.
 * @returns {Markup} Markup for “Accept and continue”.
 */
export const TermsHost = () => {
  const review = request.value;
  /** A native close event may arrive after a new review has opened. */
  const dismiss = () => {
    if (request.peek() === review) {
      cancelReview();
    }
  };
  useLayoutEffect(() => dismiss, [review]);
  const [state, setState] = useState({
    review,
    checked: new Set(/** @type {string[]} */ ([])),
  });
  const targets = review?.targets ?? [];
  const checked = state.review === review ? state.checked : new Set();
  const multiple = targets.length > 1;
  const blocked =
    !targets.length || !targets.every(target => checked.has(target.id));
  /** A submit triggered from the keyboard follows the same rule as the button. */
  const accept = () => {
    if (!blocked) {
      review?.resolve(true);
      request.value = null;
    }
  };
  /** @param {string} id - Independent of the provider kind */
  const toggle = id => {
    const next = new Set(checked);
    if (!next.delete(id)) {
      next.add(id);
    }
    setState({ review, checked: next });
  };
  const singleTitle = targets.length
    ? html`<${Heading} target=${targets[0]} />`
    : '';
  return html`<${Modal}
    open=${Boolean(review)}
    class="terms-dialog"
    focusTitle=${true}
    title=${multiple ? 'Review integration terms' : singleTitle}
    onClose=${dismiss}
    onSubmit=${accept}
  >
    ${targets.map(target => html`<${Notice} key=${target.id} target=${target} multiple=${multiple} checked=${checked.has(target.id)} toggle=${() => toggle(target.id)} />`)}
    <div class="terms-footer">
      <p class="small muted">
        Recorded with your name and the terms version in the audit log
      </p>
      <${DialogActions}
        onCancel=${dismiss}
        label="Accept and continue"
        disabled=${blocked}
      />
    </div>
  <//>`;
};

/**
 * @param {{item:Target & {acceptance?:{person:string,personId?:string,at:number,version:string}|null},reload:()=>void}} props - Integration and refresh
 * @returns {Markup} Markup for the user link, or no content when hidden.
 */
export const TermsStatus = ({ item, reload }) => {
  if (item.acceptance) {
    const { person, personId, at, version } = item.acceptance;
    const utc = new Date(at).toISOString().slice(0, 16).replace('T', ' ');
    return html`<p class="small muted">
      Terms accepted by
      <${UserLink}
        personId=${personId}
        name=${person === 'cli' ? 'the CLI' : person}
        via=${!personId && person === 'cli' ? 'socket' : 'web'}
      />${' '}
      <${Time} at=${at} title=${`${utc} UTC, terms version ${version}`} />
    </p>`;
  }
  return isAdmin() && Object.hasOwn(TERMS, item.kind)
    ? html`<div class="terms-callout row">
        <${Icon} name="alert" /><strong>Terms review needed</strong>
        <${ActionButton}
          opensDialog=${true}
          class="small"
          onClick=${() => reviewExisting([item], reload)}
          >Review terms<//
        >
      </div>`
    : null;
};

/** Show newly pending versions on the first dashboard visit, even if setup was hidden.
 * @param {{reviews:Pending[]}} props - All pending targets, independent of inbox filters
 * @returns {Markup} Markup for “Dismiss terms reminder”, or no content when hidden.
 */
export const TermsBanner = ({ reviews }) => {
  const owner = authState.value?.user?.person?.id ?? 'local';
  const key = `vespiary.terms.seen.${owner}`;
  const [seen, setSeen] = useState(
    () => new Set(readPreference(key)?.split(','))
  );
  const keys = reviews.map(review => review.key);
  const snapshot = keys.join(',');
  useEffect(() => {
    if (snapshot) {
      writePreference(key, snapshot);
    }
  }, [key, snapshot]);
  if (keys.every(id => seen.has(id))) {
    return null;
  }
  return html`<div class="row terms-callout control-row" role="status">
    <${Icon} name="alert" />
    <strong
      >${`${reviews.length} ${countWords(reviews.length, 'integration needs', 'integrations need')} a terms review`}</strong
    >
    <${ActionButton}
      opensDialog=${true}
      class="primary"
      onClick=${() => reviewExisting(reviews)}
      >Review all<//
    >
    <${IconButton}
      label="Dismiss terms reminder"
      onClick=${() => setSeen(new Set(keys))}
      icon="close"
    />
  </div>`;
};

/** Translate provider launch failures without showing CLI flags in the dashboard.
 * @param {{source:{error:string,provider?:string,accountId?:string}}} props - Failed job or orchestrator
 * @returns {Markup} Markup for the action button.
 */
export const StartFailure = ({ source }) => {
  const { error, provider, accountId } = source;
  const failure = termsFailure(error, provider);
  if (!failure) {
    return error;
  }
  const { name, kind } = failure;
  if (!isAdmin()) {
    return `${name} needs a terms review before it can start. Ask an owner to review the terms.`;
  }
  const targets = pendingReviews.value.filter(item =>
    accountId
      ? item.id === `agent:${accountId}`
      : item.kind === kind && item.id.startsWith('agent:')
  );
  if (!targets.length) {
    return html`A terms review blocked the start of ${name}.
      <a href="#/integrations/installed">Check integration terms</a>`;
  }
  const label =
    targets.length === 1 && targets[0].name
      ? `${termsFor(targets[0].kind).name} (${targets[0].name})`
      : name;
  return html`${label} needs a terms review before it can start.
    <${ActionButton}
      opensDialog=${true}
      class="small"
      onClick=${() => reviewExisting(targets)}
      >Review terms<//
    >`;
};
