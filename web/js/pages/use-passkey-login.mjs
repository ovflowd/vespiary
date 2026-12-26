import { useState } from 'preact/hooks';

import {
  describePasskeyError,
  passkeySupportProblem,
  signIn,
} from '../lib/session.mjs';

/** Manages the signed-out passkey prompt and its failure message.
 * @returns {{
 * busy: boolean;
 * error: string | null;
 * start: () => Promise<void>;
 * unsupported: boolean
 * }} Passkey availability, sign-in state, and the sign-in handler
 */
export const usePasskeyLogin = () => {
  const [error, setError] = useState(/** @type {string | null} */ (null));
  const [busy, setBusy] = useState(false);
  const unsupported = passkeySupportProblem() !== null;

  /** Asks the browser for a passkey and signs in with it. */
  const start = async () => {
    setBusy(true);
    setError(null);

    try {
      await signIn();
    } catch (caught) {
      setError(describePasskeyError(caught));
    } finally {
      setBusy(false);
    }
  };

  return { busy, error, start, unsupported };
};
