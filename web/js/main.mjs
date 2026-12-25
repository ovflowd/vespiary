import { App } from './app.mjs';
import { onUnauthenticated } from './lib/api.mjs';
import { html, render } from './lib/html.mjs';
import { refreshAuth } from './lib/session.mjs';
import { recheckSession } from './signed-in.mjs';

export { App } from './app.mjs';
export { resolve } from './routes.mjs';
export { recheckSession, SignedIn } from './signed-in.mjs';

onUnauthenticated(recheckSession);
await refreshAuth();
const root = /** @type {HTMLElement} */ (document.getElementById('app'));
// Preact keeps nodes it cannot reuse, so the static boot placeholder would stay
// below the app.
root.replaceChildren();
render(html`<${App} />`, root);
