---
"vespiary": minor
---

Vespiary now cleans up follow-ups by itself, at most once a day per project whose review loops are on. This also starts on an existing install that never saved any agent setting. An install that did keeps clean-up off until you turn on "Clean up follow-ups automatically" (`swarm.review.autoCleanUp`). It uses your provider's usage; turn the setting off to start clean-ups yourself.
