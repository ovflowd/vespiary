# Changelog

Release notes are generated from the merged pull requests (see
[CONTRIBUTING.md](CONTRIBUTING.md#releasing)); this file lists what has not been released yet.

## Unreleased

- The orchestrator now notices when its provider's usage limit is reached. It pauses the guard (no
  nudges, heartbeats, restarts or stale alerts), tells everyone once with the reset time, retries
  once after the reset and says when it is back. Someone who writes in a chat during the pause gets
  one reply explaining it. The status, `get_live_status` and the dashboard show the pause. New
  alerts: `orchestrator.usage_limited`, `orchestrator.usage_restored`. New setting:
  `orchestrator.guard.usageLimitAlert`.
- A job that fails on a usage limit cools its account down until the reset (an hour when none is
  given) instead of 15 minutes, and goes back to the queue without using up an attempt. While every
  account of a provider is cooling down, the queue holds that provider's jobs. New alerts:
  `executor.provider_exhausted`, `executor.provider_available`. Short rate limits (429, overloaded)
  keep the 15-minute cooldown.
- The store gains `accounts.cooldown_until` (migration `002_account_cooldown`).
