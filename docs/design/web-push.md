# Browser notifications and Web Push

Design only, based on 0.2.0. Opt in to generic browser alerts even with
the dashboard closed. The bell remains the source of details. Security review covers this design
before implementation and the working feature before release.

## Enable one browser

On 0.2.0, `web` means **Dashboard chat**. Add **Enable on
this device** and a list of your devices to [Notifications](../dashboard.md)
(`#/profile/notifications`, `web/js/pages/profile/delivery.mjs`). A device means one browser
profile or installed app on this origin. Start off for every person and device. Explain that
anyone seeing the lock screen can infer Vespiary activity and the browser's push service sees
the destination and timing. Keep chat choices independent.

1. Require HTTPS and feature-detect [Push](https://developer.mozilla.org/en-US/docs/Web/API/Push_API),
   notifications and service workers. On [iOS and iPadOS 16.4+](https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/),
   use the Home Screen web app only. In Safari, [add to Home Screen](https://support.apple.com/guide/iphone/open-as-web-app-iphea86e5236/27/ios/27),
   enable **Open as Web App** where shown, launch it and sign in there. Link a same-origin
   standalone manifest with name, icons and start URL `/`.
2. Serve a revalidated dashboard-owned [worker](https://developer.mozilla.org/en-US/docs/Web/API/ServiceWorkerContainer/register)
   at a stable path under `/push/`, scoped there, outside versioned assets. No request interception,
   offline cache or external scripts. Prepare its registration and the instance public key first.
   Only a button press may [request permission](https://developer.mozilla.org/en-US/docs/Web/API/Notification/requestPermission_static).
   On another tap if needed, [subscribe](https://developer.mozilla.org/en-US/docs/Web/API/PushManager/subscribe)
   with `userVisibleOnly: true` and that `applicationServerKey`. On denial, explain browser settings.
   On unsupported devices or failure, leave the bell working.
3. Add session-only operations under `/api/v1/notifications/push` to list, enroll, confirm, test
   and remove devices. Require a live linked web session and the existing same-origin CSRF guard.
   Derive the person from the session. Reject tokens, foreign devices and caller-supplied
   identities. Bind enrollment to the initiating session and subscription. Confirm receipt with
   a one-use code shown in an encrypted test notification and entered in that session within
   five minutes. Limit attempts, tests, enrollments and devices per person. Never transfer an
   endpoint between accounts. Return only opaque device handles, labels and status.

## Deliver from the inbox

Extend the leader's minute sweep in `src/messaging/notification-delivery.mjs`, independently of
connected chat channels. On first enrollment save the displayed category defaults if absent.
Keep devices separate from the strict delivery schema so older nodes can still read preferences.

- For each subscribed person call `inboxOf` in `src/services/notifications.mjs`. It resolves readable
  projects and derives the personal inbox using current [access rules](../messaging.md#permissions),
  including `notifications.receive:<kind>` and approval eligibility. Skip read, dismissed, snoozed
  and muted items. Apply `deliveryFilter` for categories, critical exceptions and UTC quiet hours.
- Coalesce new eligible keys into one alert per device per sweep. Keep bounded per-device sent
  keys in the shared store. Immediately before each submission, including retries, recheck
  leadership, session, device revision, fresh person, inbox membership and preferences. Drop
  missing or uncertain matches. Record keys only on provider acceptance. Never mark items read.
- The [push handler](https://developer.mozilla.org/en-US/docs/Web/API/ServiceWorkerGlobalScope/push_event)
  always [shows](https://developer.mozilla.org/en-US/docs/Web/API/ServiceWorkerRegistration/showNotification)
  fixed text such as “Vespiary · Check your notifications” for ordinary alerts. Send only a
  constant encrypted marker. No names, counts, IDs, links or actions. A queued alert can outlive
  access. A [click](https://developer.mozilla.org/en-US/docs/Web/API/ServiceWorkerGlobalScope/notificationclick_event)
  [opens](https://developer.mozilla.org/en-US/docs/Web/API/Clients/openWindow) only the same-origin
  dashboard at `/`. Load the current signed-in person's bell afresh. Allow and Deny stay on
  Approvals, with the existing server checks for each decision, including scope, `mayDecide`,
  self-approval, pending state, expiry and any required passkey.

## Protect delivery

Keep one [VAPID](https://datatracker.ietf.org/doc/html/rfc8292) key pair per installation across
leader changes. Require an operator contact for VAPID. Store the private key and each
endpoint, `auth` and `p256dh` in the encrypted secret store. Enforce endpoint uniqueness by
digest. Never log subscriptions, codes, authorization headers or raw provider errors.

Use [web-push 4.0.0](https://www.npmjs.com/package/web-push/v/4.0.0) as a candidate. The inspected
November 2026 release follows a gap since January 2024. It is MPL-2.0 with no direct install hook.
Review notices, source obligations and transitive scripts before pinning. Run its Node library
only in the daemon for key generation and `generateRequestDetails` (VAPID signing and
[message encryption](https://datatracker.ietf.org/doc/html/rfc8291)). Keep HTTP under daemon
control. Browser APIs are vendor-maintained and require no bundled SDK.

Treat even test endpoints as untrusted. Validate sizes and keys. Allow only reviewed push service
hosts and paths over HTTPS on port 443. Reject credentials, fragments, redirects and nonpublic
addresses. Validate all DNS answers and pin the connection to a checked address with hostname
verification. Bound response size, concurrency and time. Use a short [push TTL](https://datatracker.ietf.org/doc/html/rfc8030).
Retire 404/410 subscriptions. Back off with jitter on 429, network and server failures, respect
Retry-After and stop at expiry. Surface configuration failures without retry storms. Delivery
can be missed or duplicated after failover.

Revoke server-side on removal, logout, session expiry, account switch or deletion. Allow remote
removal and **Disable all**. Locally [unsubscribe](https://developer.mozilla.org/en-US/docs/Web/API/PushSubscription/unsubscribe)
and [reconcile](https://developer.mozilla.org/en-US/docs/Web/API/PushManager/getSubscription)
on return. Missing permission, subscription changes or VAPID rotation require fresh opt-in.
Purge expired records and secrets.

## Acceptance and owner decisions

Before rollout, test both stores with fake endpoints, including two people sharing a browser,
two devices, cross-project revocation mid-retry, quiet hours, hostile URLs and leader changes.
Verify closed-tab receipt, denial, logout and stale clicks on desktop, Android and an installed
iPhone app. Keep push disabled until all serving nodes and potential leaders support it.

- Which browser push providers may receive installation traffic and timing metadata?
- Should alerts stop at session expiry as proposed, or may a trusted device stay enrolled longer?
