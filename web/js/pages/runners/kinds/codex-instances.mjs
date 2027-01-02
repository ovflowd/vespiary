import { useEffect, useState } from 'preact/hooks';

import { ActionButton } from '../../../components/buttons/action-button.mjs';
import { SecretOnce } from '../../../components/buttons/secret-once.mjs';
import { DeviceSignInLayout } from '../../../components/device-sign-in-layout.mjs';
import { Modal } from '../../../components/dialog.mjs';
import { Icon } from '../../../components/icons.mjs';
import { ActionsCell } from '../../../components/row-actions.mjs';
import { RowCards } from '../../../components/row-cards.mjs';
import { SignInResult } from '../../../components/sign-in-result.mjs';
import { SkeletonCard } from '../../../components/skeleton.mjs';
import { Badge } from '../../../components/ui/badge.mjs';
import {
  ACTIONS_COLUMN,
  SELECT_COLUMN,
} from '../../../components/ui/data-table.mjs';
import { ErrorNotice } from '../../../components/ui/error-notice.mjs';
import { StateBadge } from '../../../components/ui/state-badge.mjs';
import { Time } from '../../../components/ui/time.mjs';
import { api } from '../../../lib/api.mjs';
import { LOGIN_POLL_MS } from '../../../lib/constants.mjs';
import { DASH, sentenceCase } from '../../../lib/format.mjs';
import { html } from '../../../lib/html.mjs';
import { isAdmin } from '../../../lib/rights.mjs';
import { usePoll } from '../../../lib/use-poll.mjs';
import { DrainButton, UnitCell } from '../slots.mjs';

/** @import { Markup } from '../../../types.d.ts' */
/** @import { UnitsProps } from '../types.d.ts' */

/** Sign-in states that do not change any more. */
const FINAL = new Set(['done', 'failed', 'none']);

/**
 * What a Codex pool is, said plainly on its card: experimental, one login
 * per instance, and on another node, why sign-in and pairing are missing.
 *
 * @param {{ pool: any, node?: string }} props - The pool and its node's name
 * @returns {Markup} The note
 */
export const CodexNote = ({ pool, node }) =>
  html`<p class="muted small">
      <${Badge} tone="warn">Experimental<//> Each instance is one Codex server
      signed in to one ChatGPT account, reachable from the devices paired with
      it. Sessions aren't spread across instances. They can read the instance's
      ChatGPT login, and jobs they request wait for your approval.
    </p>
    <${RemoteCodexNote} pool=${pool} node=${node} />`;

/**
 * Shows a pairing code once, as soon as the instance's server gives one.
 *
 * @param {{ pool: any, slot: number }} props - The pool and instance
 * @returns {Markup} The dialog body
 */
const PairBody = ({ pool, slot }) => {
  const [result, setResult] = useState(/** @type {any} */ (null));
  const [error, setError] = useState(/** @type {Error | null} */ (null));

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    /** Asks once; the code is never fetched again. */
    const ask = async () => {
      try {
        const body = await api.post(
          `/runners/${encodeURIComponent(pool.name)}/pair`,
          { slot },
          { signal }
        );

        if (!signal.aborted) {
          setResult(body);
        }
      } catch (caught) {
        if (!signal.aborted) {
          setError(/** @type {Error} */ (caught));
        }
      }
    };

    void ask();

    return () => controller.abort();
  }, [pool.name, slot]);

  if (error) {
    return html`<${ErrorNotice} error=${error} />`;
  }

  if (!result) {
    return html`<${SkeletonCard}
      shape="form"
      label="Asking the instance for a code…"
    />`;
  }

  return html`<div class="stack">
    <p>
      Enter this code in a Codex app signed in to the same ChatGPT account,
      before <${Time} at=${result.expiresAt} />.
    </p>
    <${SecretOnce}
      value=${result.code}
      note="It won’t be shown again, and Vespiary keeps no copy."
    />
  </div>`;
};

/**
 * Starts an instance's ChatGPT sign-in and follows it: the link and device
 * code while it waits, then how it ended.
 *
 * @param {{ pool: any, slot: number, onDone: () => void, onClose: () => void }} props - The pool,
 * instance, what to do once signed in and the close handler
 * @returns {Markup} The dialog body
 */
const LoginBody = ({ pool, slot, onDone, onClose }) => {
  const [round, setRound] = useState(0);
  const [view, setView] = useState(/** @type {any} */ (null));
  const [error, setError] = useState(/** @type {Error | null} */ (null));

  /**
   * Starts the sign-in, or reads where it is, into the view; nothing once
   * `signal` aborts.
   *
   * @param {boolean} start - Start it rather than read it
   * @param {AbortSignal} signal - Ends interest in the answer
   * @returns {Promise<boolean>} Whether the sign-in still runs
   */
  const load = async (start, signal) => {
    const name = encodeURIComponent(pool.name);

    try {
      const request = start
        ? api.post(`/runners/${name}/login`, { slot }, { signal })
        : api.get(`/runners/${name}/login?slot=${slot}`, { signal });
      const body = await request;

      if (!signal.aborted) {
        setView(body);
      }

      return !FINAL.has(body?.state);
    } catch (caught) {
      if (!signal.aborted) {
        setError(/** @type {Error} */ (caught));
      }

      return false;
    }
  };

  useEffect(() => {
    const controller = new AbortController();
    setView(null);
    void load(true, controller.signal);

    return () => controller.abort();
  }, [pool.name, slot, round]);

  const running = Boolean(view) && !FINAL.has(view.state);
  usePoll(signal => load(false, signal), running ? LOGIN_POLL_MS : null, [
    pool.name,
    slot,
  ]);

  useEffect(() => {
    if (view?.state === 'done') {
      onDone();
    }
  }, [view?.state]);

  if (error) {
    return html`<${ErrorNotice} error=${error} />`;
  }

  if (!view || view.state === 'starting') {
    return html`<${SkeletonCard} shape="form" label="Starting the sign-in…" />`;
  }

  if (FINAL.has(view.state)) {
    const state = view.state === 'done' ? 'done' : 'failed';

    return html`<${DeviceSignInLayout}
      ><${SignInResult}
        session=${{ state, detail: view.detail }}
        done=${`${pool.name}/${slot} is signed in to ChatGPT`}
        next="If the instance was running, restart the pool to use the new login. Running turns aren't cut short."
        onClose=${onClose}
        onRetry=${() => setRound(round + 1)}
    /><//>`;
  }

  return html`<${DeviceSignInLayout} url=${view.url} code=${view.userCode} />`;
};

/**
 * The pairing or sign-in dialog of one Codex instance.
 *
 * @param {{ open: { pool: any, slot: number, what: 'pair' | 'login' } | null,
 * onClose: () => void, onSignedIn: () => void }} props - What is open, and
 * the close and signed-in handlers
 * @returns {Markup} The dialog
 */
const CodexDialog = ({ open, onClose, onSignedIn }) =>
  html`<${Modal}
    open=${open !== null}
    title=${open?.what === 'pair' ? `Pair a device with ${open.pool.name}/${open.slot}` : `Sign in to ChatGPT for ${open?.pool.name}/${open?.slot}`}
    onClose=${onClose}
  >
    ${
      open?.what === 'pair'
        ? html`<${PairBody} pool=${open.pool} slot=${open.slot} />`
        : null
    }
    ${
      open?.what === 'login'
        ? html`<${LoginBody}
            pool=${open.pool}
            slot=${open.slot}
            onDone=${onSignedIn}
            onClose=${onClose}
          />`
        : null
    }
  <//>`;

/**
 * Whether Vespiary saw an instance's sign-in succeed.
 *
 * @param {any} slot - The instance
 * @returns {Markup} A badge
 */
const SignedIn = ({ slot }) => {
  if (slot.status?.detail) {
    return html`<${Badge} tone="warn" detail=${slot.status.detail}
      >Resetting<//
    >`;
  }

  if (slot.status?.signedIn && slot.status.needsRestart) {
    return html`<${Badge}
      tone="warn"
      detail="Signed in again while running. Restart the pool to use the new login."
      >Signed in, restart to use<//
    >`;
  }

  if (slot.status?.signedIn) {
    return html`<${Badge} tone="ok">Signed in<//>`;
  }

  return slot.status?.loginError
    ? html`<${Badge} tone="danger" detail=${slot.status.loginError}
        >Sign-in failed<//
      >`
    : html`<${Badge} tone="warn">Not signed in<//>`;
};

/**
 * Why sign-in and pairing are missing for a pool on another node: they run
 * as the instance's user, on its node only.
 *
 * @param {{ pool: any, node?: string }} props - The pool and its node's name
 * @returns {Markup} The note, or nothing for a pool on this node
 */
const RemoteCodexNote = ({ pool, node }) =>
  pool.local
    ? null
    : html`<p class="muted small">
        Sign-in and pairing run as the instance's user on${' '}
        ${node ?? 'another node'}, so only that node's daemon can start them.
        Open this page on that node, or run
        <code>vespiary runners login</code> and
        <code>vespiary runners pair</code> there. Nodes that host pools share
        the store, but no tunnel between them carries a sign-in or a pairing
        code.
      </p>`;

/**
 * @param {{pool:any,slot:any,run:UnitsProps['run'],
 * open:(dialog:{pool:any,slot:number,what:'pair'|'login'})=>void}} props - Row
 * @returns {Markup} Sign-in, pairing, drain and enable
 */
const InstanceActions = ({ pool, slot, run, open }) =>
  html`<${ActionsCell}>
    ${
      pool.local && isAdmin()
        ? html`<${ActionButton}
            class="small"
            onClick=${() => open({ pool, slot: slot.n, what: 'login' })}
            ><${Icon} name="login" />Sign in<//
          >`
        : null
    }
    ${
      pool.local &&
      isAdmin() &&
      slot.status?.state === 'running' &&
      pool.options?.launch !== 'foreground'
        ? html`<${ActionButton}
            class="small"
            onClick=${() => open({ pool, slot: slot.n, what: 'pair' })}
            ><${Icon} name="qr" />Pair device<//
          >`
        : null
    }
    <${DrainButton} slot=${slot} run=${run} />
  <//>`;

/**
 * The instances of a Codex pool, with sign-in, pairing, drain and enable,
 * and the sign-in or pairing dialog they open.
 *
 * @param {UnitsProps} props - The pool, its kind, how to run an action and
 * a reload
 * @returns {Markup} The table and its dialog
 */
export const CodexInstances = props => {
  const { pool, run, reload } = props;
  const [dialog, setDialog] = useState(
    /** @type {{ pool: any, slot: number, what: 'pair' | 'login' } | null} */ (
      null
    )
  );

  return html`<${RowCards}
      card
      caption=${`Instances of ${pool.name}`}
      columns=${[props.active ? SELECT_COLUMN : null, 'Instance', 'State', 'Login', 'Desired', { label: 'Seen', class: 'wide-only' }, ACTIONS_COLUMN]}
    >
      ${(pool.slots ?? []).map(
        (/** @type {any} */ slot) =>
          html`<tr>
            ${props.active && html`<td class="select-cell">${props.check?.(slot)}</td>`}
            <${UnitCell} unit="instance" n=${slot.n} />
            <td class="row-state">
              <${StateBadge}
                state=${slot.status?.state}
                startedAt=${slot.status?.startedAt}
              />
            </td>
            <td data-label="Login"><${SignedIn} slot=${slot} /></td>
            <td data-label="Desired">${sentenceCase(slot.desired ?? DASH)}</td>
            <td data-label="Seen" class="wide-only">
              <${Time} at=${slot.observedAt} />
            </td>
            <${InstanceActions}
              pool=${pool}
              slot=${slot}
              run=${run}
              open=${setDialog}
            />
          </tr>`
      )}
    <//>
    <${CodexDialog}
      open=${dialog}
      onClose=${() => setDialog(null)}
      onSignedIn=${() => void reload()}
    />`;
};
