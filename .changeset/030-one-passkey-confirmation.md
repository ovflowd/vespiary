---
"vespiary": minor
---

One passkey confirmation now covers every sensitive action in that browser session, also for requests that arrive after it: accepting a review's open findings and approving your own system upgrade no longer ask again for each new request. How long it counts is the new setting `dashboard.confirmationMinutes`, ten minutes by default and at most 60, which only an owner may change and no API token can, those of jobs and agents included. Changing it takes a passkey used in the last ten minutes, however long the window is, and the audit log keeps the old and the new value. Owners set it under Settings → Dashboard, in a new Sign-in card that also holds how long an unused session lasts. Shortening it applies at once; lengthening it counts from the next confirmation. A longer window means that whoever uses that browser can act for longer without a passkey.
