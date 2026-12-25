import { App } from './app.mjs';
import { onUnauthenticated } from './lib/api.mjs';
import { html, render } from './lib/html.mjs';
import { refreshAuth } from './lib/session.mjs';
import { waitingConfirmation } from './lib/sudo.mjs';
import { recheckSession } from './signed-in.mjs';

export { App } from './app.mjs';
export { resolve } from './routes.mjs';
export { recheckSession, SignedIn } from './signed-in.mjs';

// Using the passkey gives the session a new id, and a request on its way with
// the old one is refused. The prompt itself notices a session that ended.
onUnauthenticated(() => {
  if (!waitingConfirmation.peek()) {
    recheckSession();
  }
});
await refreshAuth();
const root = /** @type {HTMLElement} */ (document.getElementById('app'));
// Preact keeps nodes it cannot reuse, so the static boot placeholder would stay
// below the app.
root.replaceChildren();
render(html`<${App} />`, root);
