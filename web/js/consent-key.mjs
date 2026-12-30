/**
 * The page where an MCP client asks for access is not the dashboard's app, but
 * of its origin: it hands the form the key that goes with the session cookie.
 */
import { pageKey } from './lib/page-key.mjs';

const field = document.querySelector('input[name="page_key"]');

if (field instanceof HTMLInputElement) {
  field.value = pageKey() ?? '';
}
