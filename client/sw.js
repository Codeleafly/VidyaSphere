/**
 * VidyaSphere Persistent Web Push Service Worker (Zero-Fetch-Cache)
 * - Does NOT intercept fetch events (zero mobile network latency & zero ERR_FAILED)
 * - Handles background Web Push (push), notification clicks (notificationclick),
 *   and push subscription rotation (pushsubscriptionchange)
 */

const SYNC_CHANNEL_NAME = 'vidyasphere_notif_sync';

function sanitizeSameOriginUrl(rawUrl, fallback = '/dashboard/index.html') {
  if (!rawUrl || typeof rawUrl !== 'string') return fallback;
  try {
    const parsed = new URL(rawUrl.trim(), self.location.origin);
    if (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      parsed.origin === self.location.origin &&
      parsed.pathname.startsWith('/')
    ) {
      return `${parsed.pathname}${parsed.search}${parsed.hash}`;
    }
  } catch { /* ignore invalid url */ }
  return fallback;
}

function broadcastToSyncChannel(payload) {
  try {
    if (typeof BroadcastChannel === 'function') {
      const bc = new BroadcastChannel(SYNC_CHANNEL_NAME);
      bc.postMessage(payload);
      bc.close();
    }
  } catch { /* ignore */ }
}

async function notifyWindowClients(payload) {
  try {
    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of clients) {
      try {
        client.postMessage(payload);
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
}

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.map((key) => caches.delete(key))))
      .catch(() => {})
      .then(() => self.clients.claim())
  );
});

self.addEventListener('push', (event) => {
  event.waitUntil((async () => {
    let data = {};
    if (event.data) {
      try {
        data = event.data.json();
      } catch {
        try {
          data = { body: event.data.text() };
        } catch {
          data = {};
        }
      }
    }

    const title = String(data.title || 'VidyaSphere Update');
    const body = String(data.body || 'You have a new school or class update.');
    const safeUrl = sanitizeSameOriginUrl(data.url);
    const id = data.id ? String(data.id) : `vs_push_${Date.now()}`;
    const tag = String(data.tag || id || 'vidyasphere');

    const normalized = {
      id,
      category: String(data.category || 'announcement'),
      title,
      body,
      url: safeUrl,
      channel: data.channel || null,
      actorId: data.actorId || null,
      createdAt: data.createdAt || new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    };

    broadcastToSyncChannel({ type: 'push_received', notification: normalized });
    await notifyWindowClients({ type: 'push_received', notification: normalized });

    await self.registration.showNotification(title, {
      body,
      icon: '/icon.png',
      badge: '/icon.png',
      tag,
      renotify: true,
      data: {
        url: safeUrl,
        id,
        category: normalized.category,
      },
    });
  })());
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl = sanitizeSameOriginUrl(event.notification?.data?.url);
  const notifId = event.notification?.data?.id || null;

  event.waitUntil((async () => {
    if (notifId) {
      broadcastToSyncChannel({ type: 'mark_read', id: notifId });
      await notifyWindowClients({ type: 'mark_read', id: notifId });
    }

    const windowClients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of windowClients) {
      try {
        if (new URL(client.url).origin === self.location.origin) {
          if ('focus' in client) await client.focus();
          if ('navigate' in client) {
            await client.navigate(targetUrl);
          } else {
            client.postMessage({ type: 'notification_click', url: targetUrl, id: notifId });
          }
          return;
        }
      } catch { /* ignore */ }
    }

    if (self.clients.openWindow) {
      await self.clients.openWindow(targetUrl);
    }
  })());
});

self.addEventListener('pushsubscriptionchange', (event) => {
  event.waitUntil((async () => {
    try {
      const appKey = event.oldSubscription?.options?.applicationServerKey;
      if (appKey) {
        await self.registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: appKey,
        });
      }
    } catch { /* client will re-sync on next open */ }
    broadcastToSyncChannel({ type: 'push_subscription_changed' });
    await notifyWindowClients({ type: 'push_subscription_changed' });
  })());
});
