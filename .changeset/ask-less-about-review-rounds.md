---
"vespiary": minor
---

Review loops go on by themselves until they are stuck or reach `swarm.review.maxTotalRounds`, and then
ask a person once. A round a person grants no longer turns this off, and neither the triage limit nor
a triage recommendation asks mid-series. `autoExtend` (**Give more rounds without asking**) is now
also a project setting; it is on by default, so existing installs ask less. Set it to off for the
previous behaviour. The orchestrator hands a question to a person as a request instead of an
approval, and notes of a review show as follow-ups as soon as the loop asks.
