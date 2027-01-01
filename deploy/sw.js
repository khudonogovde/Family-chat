'use strict';

const ICON_DATA_URI =
  "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 192 192'%3E%3Crect width='192' height='192' rx='44' fill='%232481cc'/%3E%3Cpath d='M44 96c0-25 23-44 52-44s52 19 52 44-23 44-52 44c-9 0-17-2-25-5l-25 9 7-22c-6-7-9-16-9-26z' fill='%23ffffff'/%3E%3Cpath d='M96 112c-10-7-22-16-22-26 0-7 5-12 12-12 4 0 8 2 10 5 2-3 6-5 10-5 7 0 12 5 12 12 0 10-12 19-22 26z' fill='%232481cc'/%3E%3C/svg%3E";

self.addEventListener('install', (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('push', (event) => {
  let payload = {};
  if (event.data) {
    try {
      payload = event.data.json();
    } catch {
      payload = { title: 'Семейный чат', body: event.data.text() };
    }
  }

  const title = typeof payload.title === 'string' && payload.title.trim()
    ? payload.title.trim()
    : 'Семейный чат';
  const body = typeof payload.body === 'string' && payload.body.trim()
    ? payload.body.trim()
    : 'Новое сообщение';
  const roomId = typeof payload.roomId === 'string' && payload.roomId.trim()
    ? payload.roomId.trim()
    : 'family';

  const options = {
    body,
    icon: ICON_DATA_URI,
    badge: ICON_DATA_URI,
    tag: payload.tag || ('family-chat-' + roomId),
    renotify: true,
    vibrate: [150, 80, 150],
    data: { roomId }
  };

  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();

  const data = event.notification.data || {};
  const roomId = typeof data.roomId === 'string' && data.roomId ? data.roomId : 'family';
  const scopeUrl = self.registration.scope;
  const targetUrl = new URL('./index.html', scopeUrl);
  targetUrl.searchParams.set('room', roomId);

  event.waitUntil((async () => {
    const windowClients = await self.clients.matchAll({
      type: 'window',
      includeUncontrolled: true
    });

    for (const client of windowClients) {
      if (client.url.startsWith(scopeUrl) && 'focus' in client) {
        try {
          if ('navigate' in client) {
            await client.navigate(targetUrl.href);
          }
        } catch {
          // Focus existing client even if navigation is disallowed.
        }
        client.postMessage({ type: 'OPEN_ROOM', roomId });
        return client.focus();
      }
    }

    if (self.clients.openWindow) {
      return self.clients.openWindow(targetUrl.href);
    }
  })());
});
