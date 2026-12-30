const titles = {
  approval: 'An approval waits for you',
  request: 'A question waits for you',
  'job-failed': 'A job failed',
  job: 'A job needs attention',
  'job-finished': 'A job finished',
  ci: 'Required checks failed',
  security: 'A security notice',
  update: 'Updates are available',
  account: 'An account needs attention',
  node: 'A machine needs attention',
  usage: 'A usage limit needs attention',
  terms: 'Terms need a review',
  store: 'Storage needs attention',
  doctor: 'A check found a problem',
  alert: 'Something needs attention',
  activity: 'There is news in Vespiary',
  test: 'Notifications are on for this browser',
};

// Always display something, even if a newer sender changes the format.
globalThis.addEventListener('push', event => {
  let message;
  try {
    message = event.data?.json();
  } catch {
    message = null;
  }
  const kind = message?.kind;
  const tag =
    typeof kind === 'string' && Object.hasOwn(titles, kind) ? kind : 'activity';
  event.waitUntil(
    globalThis.registration.showNotification(titles[tag], {
      tag,
      renotify: true,
      ...(message?.more === true && { body: 'Other news is waiting too.' }),
    })
  );
});

globalThis.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil(
    globalThis.clients.openWindow(
      event.notification.tag === 'approval' ? '/#/approvals' : '/'
    )
  );
});
