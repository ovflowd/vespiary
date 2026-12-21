import { useEffect } from 'preact/hooks';

import { api } from '../../lib/api.mjs';
import { location, setQuery } from '../../lib/router.mjs';
import { toast, toastError } from '../../lib/toast.mjs';

/**
 * Claim a browser OAuth redirect once and clear the provider parameters.
 * @param {()=>Promise<void>} reload - Account listing
 */
export const useGitOAuthReturn = reload => {
  const { query } = location.value;
  const state = query.get('state');
  const code = query.get('code');
  useEffect(() => {
    if (!state?.startsWith('vgw_')) {
      return;
    }
    setQuery({ state: null, code: null, error: null, error_description: null });
    /** Send the temporary authorization code to the daemon. */
    const complete = async () => {
      if (!code) {
        toast('Git host authorization was declined.', 'danger');
        return;
      }
      try {
        await api.post('/git/hosts/oauth/finish', { state, code });
        await reload();
        toast('Git host connection verified.', 'ok');
      } catch (error) {
        toastError(error);
      }
    };
    void complete();
  }, [state, code, reload]);
};
