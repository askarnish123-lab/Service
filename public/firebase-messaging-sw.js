/* Service Worker for Jyothi Infotech Mobile PWA & Background Push Notifications */

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', event => {
  event.waitUntil(self.clients.claim());
});

// Handle standard Web Push / Firebase Cloud Messaging background payloads
self.addEventListener('push', event => {
  let payload = {
    title: 'Jyothi Infotech Service',
    body: 'You have a new service update.',
    url: '/'
  };

  if (event.data) {
    try {
      const data = event.data.json();
      payload.title = data.notification?.title || data.data?.title || payload.title;
      payload.body = data.notification?.body || data.data?.body || payload.body;
      payload.url = data.data?.url || '/';
    } catch {
      payload.body = event.data.text() || payload.body;
    }
  }

  event.waitUntil(
    self.registration.showNotification(payload.title, {
      body: payload.body,
      icon: '/icon-192.png',
      badge: '/icon-192.png',
      vibrate: [180, 80, 180],
      data: { url: payload.url }
    })
  );
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const targetUrl = event.notification.data?.url || '/';
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(clientList => {
      for (const client of clientList) {
        if ('focus' in client) return client.focus();
      }
      if (self.clients.openWindow) return self.clients.openWindow(targetUrl);
    })
  );
});
