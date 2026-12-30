---
"vespiary": patch
---

Harden passkey sign-in and unknown addresses. With `dashboard.origins` empty, passkeys now work only on Vespiary's own port: if you use another one, such as through a tunnel or a local proxy, add that origin to `dashboard.origins` first. Requests to unknown addresses are answered without reading their body and count against the rate limit.
