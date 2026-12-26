import { useEffect } from 'preact/hooks';

import { location, navigate } from '../../lib/router.mjs';
import { readPreference, writePreference } from '../../lib/storage.mjs';
import { integrationView, sectionPath } from './sections.mjs';

const savedView = 'vespiary.integrations.view';

/**
 * Resolves the selected view and keeps it in the URL and browser preferences.
 * @param {string} [section] - View requested by the route
 * @returns {{ tab: string; select: (next: string) => void }} The active tab ID
 * and its navigation handler
 */
export const useIntegrationView = section => {
  const query = new URLSearchParams(location.value.query);
  const search = query.toString();
  const tab = integrationView(section, readPreference(savedView), query);
  useEffect(() => {
    writePreference(savedView, tab);
    if (tab !== section) {
      navigate(sectionPath(tab) + (search ? `?${search}` : ''), {
        replace: true,
      });
    }
  }, [tab, section, search]);
  for (const key of new Set(query.keys())) {
    if (!['category', 'q', 'node'].includes(key)) {
      query.delete(key);
    }
  }
  /**
   * @param {string} next - Selected destination
   * @returns {void} No value
   */
  const select = next =>
    navigate(sectionPath(next) + (query.size ? `?${query}` : ''), {
      replace: true,
      keepFocus: true,
    });

  return { tab, select };
};
