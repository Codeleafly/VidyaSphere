/**
 * VidyaSphere Realtime Notification Engine & Web Push Center
 * - Zero external dependencies; pure Native WebSockets, Service Worker PushManager,
 *   Notification API, BroadcastChannel & Web Audio API
 * - Supports background Web Push when browser is closed AND reliable foreground alerts
 * - Adaptive visibility-gated polling (60s with WebSocket/Push, 45s fallback) to conserve D1 reads
 */

import { apiRequest } from '/js/api.js';
import { getToken } from '/js/auth.js';
import { escapeHtml, formatDateTime, initIcons, showToast } from '/js/ui.js';

const PREFS_KEY = 'vidyasphere_notif_prefs';
const PUSH_VERSION = 'v2_webpush';
const PROMPT_SNOOZE_KEY = 'vs_notif_prompt_snoozed';
const SYNC_CHANNEL_NAME = 'vidyasphere_notif_sync';
const MAX_ITEMS = 40;
const MAX_SEEN_IDS = 150;
const POLL_INTERVAL_REALTIME_MS = 60000;
const POLL_INTERVAL_FALLBACK_MS = 45000;
const MIN_VISIBILITY_SYNC_GAP_MS = 15000;

const state = {
  user: null,
  initialized: false,
  useExternalWs: false,
  items: [],
  seenIds: [],
  readIds: [],
  browserNotifiedIds: [],
  filter: 'all',
  lastSyncIso: null,
  hasCompletedInitialSync: false,
  pushSubscribed: false,
  pushSupported: false,
  swRegistrationPromise: null,
  syncChannel: null,
  ws: null,
  wsPingTimer: null,
  wsReconnectTimer: null,
  wsReconnectAttempts: 0,
  pollTimer: null,
  lastFeedAttemptMs: 0,
  isFetchingFeed: false,
};

function safeSameOriginUrl(rawUrl, fallback = '/dashboard/index.html') {
  if (!rawUrl || typeof rawUrl !== 'string') return fallback;
  try {
    const parsed = new URL(rawUrl.trim(), window.location.origin);
    if (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      parsed.origin === window.location.origin &&
      parsed.pathname.startsWith('/')
    ) {
      return `${parsed.pathname}${parsed.search}${parsed.hash}`;
    }
  } catch { /* ignore invalid url */ }
  return fallback;
}

const CATEGORY_META = {
  announcement: { label: 'Notice', icon: 'megaphone', badgeClass: 'bg-amber-100 text-amber-900' },
  exam: { label: 'Exam', icon: 'calendar', badgeClass: 'bg-rose-100 text-rose-800' },
  homework: { label: 'Homework', icon: 'clipboard-list', badgeClass: 'bg-indigo-100 text-indigo-800' },
  lesson: { label: 'Lesson', icon: 'play-circle', badgeClass: 'bg-sky-100 text-sky-800' },
  quiz: { label: 'Quiz', icon: 'check-square', badgeClass: 'bg-purple-100 text-purple-800' },
  note: { label: 'Note', icon: 'book-open', badgeClass: 'bg-emerald-100 text-emerald-800' },
  qa: { label: 'Q&A', icon: 'message-circle-question', badgeClass: 'bg-teal-100 text-teal-800' },
  chat: { label: 'Chat', icon: 'messages-square', badgeClass: 'bg-[var(--md-primary-container)] text-[var(--md-on-primary-container)]' },
};

function storageKey(prefix) {
  return `${prefix}_${state.user?.id || 'anon'}`;
}

function loadPrefs() {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return {
      resetVersion: parsed.resetVersion || null,
      resetPending: Boolean(parsed.resetPending),
      alertsEnabled: parsed.alertsEnabled !== false,
      soundEnabled: parsed.soundEnabled !== false,
      subscribedEndpoint: parsed.subscribedEndpoint || null,
      subscribedUserId: parsed.subscribedUserId || null,
      vapidKey: parsed.vapidKey || null,
    };
  } catch {
    return {
      resetVersion: null,
      resetPending: false,
      alertsEnabled: true,
      soundEnabled: true,
      subscribedEndpoint: null,
      subscribedUserId: null,
      vapidKey: null,
    };
  }
}

function savePrefs(patch) {
  const next = { ...loadPrefs(), ...patch };
  try { localStorage.setItem(PREFS_KEY, JSON.stringify(next)); } catch { /* ignore */ }
  return next;
}

function isPromptSnoozed() {
  try {
    return sessionStorage.getItem(PROMPT_SNOOZE_KEY) === '1';
  } catch {
    return false;
  }
}

function setPromptSnoozed(flag) {
  try {
    if (flag) sessionStorage.setItem(PROMPT_SNOOZE_KEY, '1');
    else sessionStorage.removeItem(PROMPT_SNOOZE_KEY);
  } catch { /* ignore */ }
}

function loadIdArray(prefix) {
  try {
    const arr = JSON.parse(localStorage.getItem(storageKey(prefix)) || '[]');
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

function saveIdArray(prefix, arr) {
  try {
    localStorage.setItem(storageKey(prefix), JSON.stringify(arr.slice(-MAX_SEEN_IDS)));
  } catch { /* ignore */ }
}

function loadCachedItems() {
  try {
    const arr = JSON.parse(localStorage.getItem(storageKey('vidyasphere_notif_items')) || '[]');
    if (!Array.isArray(arr)) return [];
    return arr
      .filter(it => it && typeof it.id === 'string' && typeof it.title === 'string')
      .slice(0, MAX_ITEMS);
  } catch {
    return [];
  }
}

function saveCachedItems() {
  try {
    localStorage.setItem(storageKey('vidyasphere_notif_items'), JSON.stringify(state.items.slice(0, MAX_ITEMS)));
  } catch { /* ignore */ }
}

export function getBrowserNotificationStatus() {
  try {
    if (
      typeof window === 'undefined' ||
      !('Notification' in window) ||
      typeof window.Notification !== 'function'
    ) {
      return 'unsupported';
    }
    return window.Notification.permission || 'default';
  } catch {
    return 'unsupported';
  }
}

function urlBase64ToUint8Array(base64String) {
  const clean = String(base64String || '').trim();
  const padding = '='.repeat((4 - (clean.length % 4)) % 4);
  const base64 = (clean + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; ++i) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

function uint8ArrayToBase64Url(buffer) {
  if (!buffer) return '';
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function ensureServiceWorker() {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
    return null;
  }
  if (!state.swRegistrationPromise) {
    state.swRegistrationPromise = (async () => {
      try {
        const reg = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
        try { await reg.update(); } catch { /* ignore offline update error */ }
        const readyReg = await navigator.serviceWorker.ready;
        return readyReg || reg;
      } catch {
        return null;
      }
    })();
  }
  const reg = await state.swRegistrationPromise;
  if (!reg) state.swRegistrationPromise = null;
  return reg;
}

function broadcastCrossTab(payload) {
  try {
    if (state.syncChannel) {
      state.syncChannel.postMessage(payload);
    }
  } catch { /* ignore */ }
}

function playNotificationChime() {
  const prefs = loadPrefs();
  if (!prefs.soundEnabled) return;
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(880, ctx.currentTime);
    osc.frequency.exponentialRampToValueAtTime(1174.66, ctx.currentTime + 0.08);
    gain.gain.setValueAtTime(0.035, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.16);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.17);
    setTimeout(() => { try { ctx.close(); } catch { /* ignore */ } }, 300);
  } catch { /* ignore autoplay restrictions */ }
}

function isSelfItem(item) {
  return Boolean(item?.actorId && state.user?.id && String(item.actorId) === String(state.user.id));
}

function isViewingSameChatChannel(item) {
  if (item?.category !== 'chat' || !item?.channel) return false;
  if (!window.location.pathname.endsWith('/chat.html')) return false;
  if (document.visibilityState !== 'visible') return false;
  const activeCh = window.__vsActiveChatChannel || '';
  if (activeCh === item.channel) return true;
  if (activeCh.startsWith('dm_') && item.channel.replace('dm_', '') === activeCh.replace('dm_', '')) {
    return true;
  }
  return false;
}

function getUnreadCount() {
  const readSet = new Set(state.readIds);
  return state.items.filter(it => !readSet.has(it.id) && !isSelfItem(it)).length;
}

function isPermissionResetOrMissing() {
  const perm = getBrowserNotificationStatus();
  const prefs = loadPrefs();
  if (perm === 'unsupported') return false;
  if (perm !== 'granted') return true;
  if (prefs.resetPending) return true;
  return false;
}

function syncBellCompactState(unreadCount = getUnreadCount()) {
  const perm = getBrowserNotificationStatus();
  const prefs = loadPrefs();
  const isLiveOn = perm === 'granted' && !prefs.resetPending && prefs.alertsEnabled;
  const needsPromptDot = isPermissionResetOrMissing() && unreadCount === 0;

  document.querySelectorAll('[data-vs-notif-bell]').forEach(btn => {
    btn.classList.toggle('w-7', isLiveOn);
    btn.classList.toggle('h-7', isLiveOn);
    btn.classList.toggle('w-8', !isLiveOn);
    btn.classList.toggle('h-8', !isLiveOn);
    btn.title = isLiveOn
      ? (state.pushSubscribed ? 'Notifications (Background Push On)' : 'Notifications (Live On)')
      : 'Notifications (Tap to enable alerts)';

    const icon = btn.querySelector('svg, i[data-lucide="bell"]');
    if (icon) {
      icon.classList.toggle('w-3.5', isLiveOn);
      icon.classList.toggle('h-3.5', isLiveOn);
      icon.classList.toggle('w-4', !isLiveOn);
      icon.classList.toggle('h-4', !isLiveOn);
    }

    const badge = btn.querySelector('[data-vs-notif-badge]');
    if (badge) {
      badge.classList.toggle('min-w-[14px]', isLiveOn);
      badge.classList.toggle('h-[14px]', isLiveOn);
      badge.classList.toggle('text-[8px]', isLiveOn);
      badge.classList.toggle('min-w-[15px]', !isLiveOn);
      badge.classList.toggle('h-[15px]', !isLiveOn);
      badge.classList.toggle('text-[9px]', !isLiveOn);
    }

    const promptDot = btn.querySelector('[data-vs-notif-prompt-dot]');
    if (promptDot) {
      promptDot.classList.toggle('hidden', !needsPromptDot);
    }
  });
}

function updateBadgeUi() {
  const count = getUnreadCount();
  const label = count > 99 ? '99+' : String(count);
  document.querySelectorAll('[data-vs-notif-badge]').forEach(badge => {
    badge.textContent = label;
    badge.classList.toggle('hidden', count === 0);
    badge.classList.toggle('flex', count > 0);
  });
  syncBellCompactState(count);
}

function rememberBrowserNotifiedId(id) {
  if (!id || state.browserNotifiedIds.includes(id)) return false;
  state.browserNotifiedIds.push(id);
  if (state.browserNotifiedIds.length > MAX_SEEN_IDS) {
    state.browserNotifiedIds = state.browserNotifiedIds.slice(-MAX_SEEN_IDS);
  }
  return true;
}

async function fireBrowserNotification(item) {
  const perm = getBrowserNotificationStatus();
  const prefs = loadPrefs();
  if (perm !== 'granted' || !prefs.alertsEnabled || prefs.resetPending) return;
  if (item?.id && !rememberBrowserNotifiedId(item.id)) return;

  const title = item?.title || 'VidyaSphere Alert';
  const safeUrl = safeSameOriginUrl(item?.url);
  const options = {
    body: item?.body || '',
    icon: '/icon.png',
    badge: '/icon.png',
    tag: item?.id || `vs_${Date.now()}`,
    renotify: false,
    data: { url: safeUrl, id: item?.id || null },
  };

  // Prefer Service Worker showNotification (works on Android Chrome & Desktop!)
  try {
    const reg = await ensureServiceWorker();
    if (reg && typeof reg.showNotification === 'function') {
      await reg.showNotification(title, options);
      return;
    }
  } catch { /* fall back to window.Notification */ }

  try {
    const n = new Notification(title, options);
    n.onclick = () => {
      try { window.focus(); } catch { /* ignore */ }
      if (item?.id) markAsRead(item.id);
      if (safeUrl) window.location.href = safeUrl;
      try { n.close(); } catch { /* ignore */ }
    };
  } catch {
    // Unsupported direct constructor on restricted mobile WebView
  }
}

function rememberSeenId(id) {
  if (!id || state.seenIds.includes(id)) return false;
  state.seenIds.push(id);
  if (state.seenIds.length > MAX_SEEN_IDS) {
    state.seenIds = state.seenIds.slice(-MAX_SEEN_IDS);
  }
  saveIdArray('vidyasphere_notif_seen', state.seenIds);
  return true;
}

function markAsRead(id, { broadcast = true } = {}) {
  if (!id) return;
  if (!state.readIds.includes(id)) {
    state.readIds.push(id);
    if (state.readIds.length > MAX_SEEN_IDS) {
      state.readIds = state.readIds.slice(-MAX_SEEN_IDS);
    }
    saveIdArray('vidyasphere_notif_read', state.readIds);
  }
  updateBadgeUi();
  renderDrawerBody();
  if (broadcast) broadcastCrossTab({ type: 'state_sync' });
}

function markAllRead() {
  const merged = new Set(state.readIds);
  state.items.forEach(it => merged.add(it.id));
  state.readIds = Array.from(merged).slice(-MAX_SEEN_IDS);
  saveIdArray('vidyasphere_notif_read', state.readIds);
  updateBadgeUi();
  renderDrawerBody();
  broadcastCrossTab({ type: 'state_sync' });
}

function clearAllNotifications() {
  const mergedRead = new Set(state.readIds);
  state.items.forEach(it => mergedRead.add(it.id));
  state.readIds = Array.from(mergedRead).slice(-MAX_SEEN_IDS);
  saveIdArray('vidyasphere_notif_read', state.readIds);
  state.items = [];
  saveCachedItems();
  updateBadgeUi();
  renderDrawerBody();
  broadcastCrossTab({ type: 'state_sync' });
}

function upsertItems(incoming, { triggerLiveAlerts = false, skipBrowserPopup = false } = {}) {
  if (!Array.isArray(incoming) || incoming.length === 0) return;

  const byId = new Map(state.items.map(it => [it.id, it]));
  const newlyArrived = [];

  for (const raw of incoming) {
    if (!raw?.id) continue;
    const isNewSeen = rememberSeenId(raw.id);
    if (isSelfItem(raw)) {
      if (!state.readIds.includes(raw.id)) {
        state.readIds.push(raw.id);
      }
    }
    byId.set(raw.id, raw);
    if (isNewSeen && triggerLiveAlerts && !isSelfItem(raw)) {
      newlyArrived.push(raw);
    }
  }

  saveIdArray('vidyasphere_notif_read', state.readIds);

  state.items = Array.from(byId.values())
    .sort((a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime())
    .slice(0, MAX_ITEMS);
  saveCachedItems();
  updateBadgeUi();
  renderDrawerBody();

  if (newlyArrived.length > 0) {
    broadcastCrossTab({ type: 'state_sync' });
    const alertable = newlyArrived.filter(it => !isViewingSameChatChannel(it));
    if (alertable.length > 0) {
      const latest = alertable[0];
      if (document.visibilityState === 'visible') {
        const extra = alertable.length > 1 ? ` (+${alertable.length - 1} more)` : '';
        showToast(`${latest.title}${latest.body ? ' — ' + latest.body : ''}${extra}`, 'info');
        playNotificationChime();
      }
      if (
        !skipBrowserPopup &&
        (document.visibilityState !== 'visible' || !window.location.pathname.endsWith('/chat.html') || latest.category !== 'chat')
      ) {
        fireBrowserNotification(latest);
      }
    }
  }
}

export function handleRealtimeNotificationEvent(eventPayload) {
  if (!state.initialized || !eventPayload || eventPayload.type !== 'notification') return;
  upsertItems([eventPayload], { triggerLiveAlerts: true });
}

async function subscribeToWebPush({ forceResubscribe = false } = {}) {
  if (getBrowserNotificationStatus() !== 'granted') {
    state.pushSubscribed = false;
    return { supported: state.pushSupported, subscribed: false };
  }

  const reg = await ensureServiceWorker();
  if (!reg || !('pushManager' in reg)) {
    state.pushSupported = false;
    state.pushSubscribed = false;
    return { supported: false, subscribed: false };
  }

  state.pushSupported = true;
  const vapidRes = await apiRequest('/notifications/vapid-key');
  const publicKey = String(vapidRes?.publicKey || '').trim();
  if (!publicKey) {
    throw new Error('Missing push key from server');
  }

  let sub = await reg.pushManager.getSubscription();
  if (sub) {
    const existingAppKey = uint8ArrayToBase64Url(sub.options?.applicationServerKey);
    if (forceResubscribe || (existingAppKey && existingAppKey !== publicKey)) {
      await sub.unsubscribe().catch(() => {});
      sub = null;
    }
  }

  if (!sub) {
    sub = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(publicKey),
    });
  }

  const subJson = sub.toJSON();
  if (!subJson?.endpoint || !subJson?.keys?.p256dh || !subJson?.keys?.auth) {
    throw new Error('Browser returned incomplete push subscription');
  }

  await apiRequest('/notifications/subscribe', {
    method: 'POST',
    body: {
      endpoint: subJson.endpoint,
      keys: {
        p256dh: subJson.keys.p256dh,
        auth: subJson.keys.auth,
      },
      pushVersion: PUSH_VERSION,
    },
  });

  savePrefs({
    resetVersion: PUSH_VERSION,
    resetPending: false,
    alertsEnabled: true,
    subscribedEndpoint: subJson.endpoint,
    subscribedUserId: state.user?.id || null,
    vapidKey: publicKey,
  });
  state.pushSubscribed = true;
  return { supported: true, subscribed: true, endpoint: subJson.endpoint };
}

async function performVersionResetIfNeeded() {
  const prefs = loadPrefs();
  if (prefs.resetVersion === PUSH_VERSION) return;

  // Reset all legacy users so previously granted/broken permissions re-verify cleanly
  savePrefs({
    resetVersion: PUSH_VERSION,
    resetPending: true,
    alertsEnabled: false,
    soundEnabled: prefs.soundEnabled !== false,
    subscribedEndpoint: null,
    subscribedUserId: null,
    vapidKey: null,
  });
  setPromptSnoozed(false);
  state.pushSubscribed = false;

  try {
    const reg = await ensureServiceWorker();
    const existingSub = reg?.pushManager ? await reg.pushManager.getSubscription().catch(() => null) : null;
    if (existingSub) {
      const endpoint = existingSub.endpoint;
      await existingSub.unsubscribe().catch(() => {});
      if (getToken()) {
        apiRequest('/notifications/unsubscribe', {
          method: 'POST',
          body: { endpoint },
        }).catch(() => {});
      }
    }
  } catch { /* ignore */ }
}

function closePermissionPromptModal() {
  document.getElementById('vs-notif-prompt-modal')?.remove();
}

function showPermissionPromptModal() {
  const perm = getBrowserNotificationStatus();
  const prefs = loadPrefs();
  if (perm === 'unsupported') return;
  if (perm === 'granted' && !prefs.resetPending) return;
  if (document.getElementById('vs-notif-prompt-modal')) return;

  const isReset = perm === 'granted' && prefs.resetPending;
  const isDenied = perm === 'denied';

  const title = isReset
    ? 'Re-enable Live & Background Alerts'
    : (isDenied ? 'Notifications Are Blocked' : 'Enable Instant Notifications');
  const desc = isReset
    ? 'Notifications have been upgraded for reliable realtime & closed-browser delivery. Tap below to re-activate alerts.'
    : (isDenied
      ? 'Allow notifications in your browser Site Settings (tap the lock/tune icon near the address bar), then tap Re-check Permission.'
      : 'Get instant alerts for school notices, exams, homework, notes & messages—even when the browser is closed.');
  const primaryLabel = isReset
    ? 'Activate Alerts'
    : (isDenied ? 'Re-check Permission' : 'Allow Notifications');

  const modal = document.createElement('div');
  modal.id = 'vs-notif-prompt-modal';
  modal.className = 'fixed inset-0 z-[65] bg-slate-900/45 backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-4';
  modal.innerHTML = `
    <div class="w-full sm:max-w-md bg-[var(--md-surface-card)] rounded-t-[24px] sm:rounded-[24px] p-4 sm:p-5 vs-safe-sheet-pb space-y-3 shadow-2xl border border-[var(--md-outline)] modal-enter">
      <div class="m3-sheet-handle sm:hidden"></div>
      <div class="flex items-start gap-3">
        <div class="w-10 h-10 rounded-2xl bg-[var(--md-primary-container)] text-[var(--md-on-primary-container)] flex items-center justify-center shrink-0">
          <i data-lucide="${isDenied ? 'shield-alert' : 'bell-ring'}" class="w-5 h-5"></i>
        </div>
        <div class="min-w-0 flex-1 space-y-1">
          <h3 class="text-sm font-extrabold text-[var(--md-on-surface)]">${escapeHtml(title)}</h3>
          <p class="text-xs text-[var(--md-on-surface-variant)] leading-relaxed">${escapeHtml(desc)}</p>
        </div>
      </div>
      <div class="flex items-center justify-end gap-2 pt-1">
        <button type="button" id="vs-prompt-later" class="m3-btn-tonal m3-btn-compact px-3.5 py-2 text-xs font-bold">Later</button>
        <button type="button" id="vs-prompt-allow" class="m3-btn-primary m3-btn-compact px-4 py-2 text-xs font-bold inline-flex items-center gap-1.5">
          <i data-lucide="${isDenied ? 'refresh-cw' : 'bell-ring'}" class="w-3.5 h-3.5"></i>
          <span>${escapeHtml(primaryLabel)}</span>
        </button>
      </div>
    </div>
  `;

  document.body.appendChild(modal);
  initIcons();

  const snoozeAndClose = () => {
    setPromptSnoozed(true);
    closePermissionPromptModal();
  };

  modal.addEventListener('click', (e) => {
    if (e.target === modal) snoozeAndClose();
  });
  modal.querySelector('#vs-prompt-later')?.addEventListener('click', snoozeAndClose);
  modal.querySelector('#vs-prompt-allow')?.addEventListener('click', async () => {
    if (isDenied) {
      await checkAndSyncPushStatus({ allowPrompt: false });
      if (getBrowserNotificationStatus() === 'granted') {
        await requestNotificationPermission();
      } else {
        showToast('Still blocked in browser settings. Enable Notifications in Site Settings and try again.', 'warning');
      }
      return;
    }
    await requestNotificationPermission();
  });
}

async function checkAndSyncPushStatus({ allowPrompt = false } = {}) {
  if (!state.user) return;
  const reg = await ensureServiceWorker();
  state.pushSupported = Boolean(reg && 'pushManager' in reg);

  const perm = getBrowserNotificationStatus();
  const prefs = loadPrefs();

  if (perm === 'granted' && !prefs.resetPending && prefs.alertsEnabled) {
    closePermissionPromptModal();
    setPromptSnoozed(false);
    try {
      const existingSub = reg?.pushManager ? await reg.pushManager.getSubscription().catch(() => null) : null;
      if (
        !existingSub ||
        !prefs.subscribedEndpoint ||
        prefs.subscribedUserId !== state.user.id ||
        existingSub.endpoint !== prefs.subscribedEndpoint
      ) {
        await subscribeToWebPush();
      } else {
        state.pushSubscribed = true;
      }
    } catch {
      state.pushSubscribed = false;
    }
    syncBellCompactState();
    renderDrawerBody();
    return;
  }

  state.pushSubscribed = false;
  syncBellCompactState();
  renderDrawerBody();

  if (allowPrompt && perm !== 'unsupported' && !isPromptSnoozed()) {
    if (perm === 'default' || (perm === 'granted' && prefs.resetPending) || perm === 'denied') {
      showPermissionPromptModal();
    }
  }
}

export async function requestNotificationPermission() {
  const status = getBrowserNotificationStatus();
  if (status === 'unsupported' || typeof window.Notification?.requestPermission !== 'function') {
    savePrefs({ resetVersion: PUSH_VERSION, resetPending: false, alertsEnabled: true });
    closePermissionPromptModal();
    showToast('Browser push alerts are unavailable here. In-app notification bell & toasts are active!', 'info');
    syncBellCompactState();
    renderDrawerBody();
    return 'unsupported';
  }

  try {
    const perm = await new Promise((resolve, reject) => {
      try {
        const ret = window.Notification.requestPermission((cbResult) => resolve(cbResult));
        if (ret && typeof ret.then === 'function') {
          ret.then(resolve, reject);
        }
      } catch (syncErr) {
        reject(syncErr);
      }
    });

    if (perm === 'granted') {
      savePrefs({ resetVersion: PUSH_VERSION, resetPending: false, alertsEnabled: true });
      closePermissionPromptModal();
      setPromptSnoozed(false);

      let pushOk = false;
      try {
        const subRes = await subscribeToWebPush({ forceResubscribe: true });
        pushOk = Boolean(subRes?.subscribed);
      } catch {
        pushOk = false;
      }

      if (pushOk) {
        showToast('Background & live notifications activated!', 'success');
        apiRequest('/notifications/test', { method: 'POST' }).catch(() => {});
      } else {
        showToast('Live browser notifications enabled!', 'success');
        fireBrowserNotification({
          id: `notif_welcome_${Date.now()}`,
          title: 'VidyaSphere Alerts Active',
          body: 'You will receive live alerts for notices, exams, homework, notes & chat.',
          url: window.location.pathname,
        });
      }
    } else if (perm === 'denied') {
      savePrefs({ resetVersion: PUSH_VERSION, resetPending: false, alertsEnabled: false });
      state.pushSubscribed = false;
      closePermissionPromptModal();
      showToast('Browser alerts blocked. Enable Notifications in browser Site Settings anytime.', 'warning');
    } else {
      savePrefs({ resetVersion: PUSH_VERSION, alertsEnabled: false });
      state.pushSubscribed = false;
    }

    syncBellCompactState();
    renderDrawerBody();
    return perm;
  } catch {
    showToast('Could not change browser alert permission', 'error');
    return status;
  }
}

async function sendTestNotificationFromDrawer() {
  const perm = getBrowserNotificationStatus();
  const prefs = loadPrefs();
  if (perm === 'default' || (perm === 'granted' && prefs.resetPending)) {
    await requestNotificationPermission();
    return;
  }

  try {
    const res = await apiRequest('/notifications/test', { method: 'POST' });
    if ((res?.sent || 0) > 0) {
      showToast('Test push dispatched to your device!', 'success');
      return;
    }
  } catch { /* fall back to local alert */ }

  if (perm === 'granted') {
    await fireBrowserNotification({
      id: `notif_local_test_${Date.now()}`,
      title: 'VidyaSphere Alerts Active',
      body: 'Foreground & in-app notifications are working properly.',
      url: window.location.pathname,
    });
    showToast('Test notification sent!', 'success');
  } else {
    showToast('In-app notification toast & bell are active! Allow browser permission for closed-browser push.', 'info');
    playNotificationChime();
  }
}

function ensureDrawerDom() {
  let drawer = document.getElementById('vs-notif-drawer');
  if (drawer) return drawer;

  drawer = document.createElement('div');
  drawer.id = 'vs-notif-drawer';
  drawer.className = 'fixed inset-0 z-[70] bg-slate-900/45 backdrop-blur-sm hidden justify-end';
  drawer.innerHTML = `
    <div id="vs-notif-panel" class="w-full max-w-md bg-[var(--md-surface-card)] h-full shadow-2xl border-l border-[var(--md-outline)] flex flex-col drawer-enter">
      <div class="px-4 py-2.5 border-b border-[var(--md-outline)] flex items-center justify-between gap-2 shrink-0 glass">
        <div class="flex items-center gap-2.5 min-w-0">
          <div class="w-8 h-8 rounded-xl bg-[var(--md-primary-container)] text-[var(--md-on-primary-container)] flex items-center justify-center shrink-0">
            <i data-lucide="bell" class="w-4 h-4"></i>
          </div>
          <div class="min-w-0">
            <h3 class="text-sm font-extrabold text-[var(--md-on-surface)] truncate">Notification Center</h3>
            <p id="vs-notif-subtitle" class="text-[11px] text-[var(--md-on-surface-variant)] truncate">Live school &amp; class updates</p>
          </div>
        </div>
        <button type="button" id="vs-notif-close" class="w-8 h-8 flex items-center justify-center rounded-full hover:bg-slate-200/70 text-slate-500 shrink-0" aria-label="Close notifications">
          <i data-lucide="x" class="w-4 h-4"></i>
        </button>
      </div>

      <div id="vs-notif-controls" class="p-3 border-b border-[var(--md-outline)] space-y-2 shrink-0 bg-white"></div>

      <div id="vs-notif-list" class="flex-1 overflow-y-auto p-3 vs-safe-sheet-pb space-y-2 bg-[var(--md-surface)]"></div>
    </div>
  `;
  document.body.appendChild(drawer);

  drawer.addEventListener('click', (e) => {
    if (e.target === drawer) closeNotifDrawer();
  });
  drawer.querySelector('#vs-notif-close')?.addEventListener('click', closeNotifDrawer);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !drawer.classList.contains('hidden')) {
      closeNotifDrawer();
    }
  });

  return drawer;
}

function renderDrawerBody() {
  const drawer = document.getElementById('vs-notif-drawer');
  if (!drawer) return;

  const controlsEl = drawer.querySelector('#vs-notif-controls');
  const listEl = drawer.querySelector('#vs-notif-list');
  const subtitleEl = drawer.querySelector('#vs-notif-subtitle');

  const unread = getUnreadCount();
  if (subtitleEl) {
    subtitleEl.textContent = unread > 0 ? `${unread} unread update${unread === 1 ? '' : 's'}` : 'All caught up';
  }

  const perm = getBrowserNotificationStatus();
  const prefs = loadPrefs();
  const isResetPending = perm === 'granted' && prefs.resetPending;

  let topAlertBannerHtml = '';
  let alertControlHtml = '';
  if (perm === 'unsupported') {
    alertControlHtml = `<span class="text-[10px] font-bold text-slate-600 bg-slate-100 px-2 py-0.5 rounded-full">In-App On</span>`;
  } else if (perm === 'denied') {
    topAlertBannerHtml = `
      <div class="flex items-center justify-between gap-2 px-3 py-2 rounded-xl bg-rose-50 border border-rose-200">
        <div class="min-w-0">
          <p class="text-[11px] font-extrabold text-rose-900 leading-tight">Browser Alerts Blocked</p>
          <p class="text-[10px] text-rose-700">Allow Notifications in browser Site Settings, then tap Re-check.</p>
        </div>
        <button type="button" id="vs-drawer-recheck-alerts" class="px-2.5 py-1 rounded-full bg-rose-600 text-white text-[10px] font-bold shrink-0">
          Re-check
        </button>
      </div>
    `;
    alertControlHtml = `<span class="text-[10px] font-bold text-rose-700 bg-rose-50 px-2 py-0.5 rounded-full">Alerts Blocked</span>`;
  } else if (perm === 'default' || isResetPending) {
    topAlertBannerHtml = `
      <div class="flex items-center justify-between gap-2 px-3 py-2 rounded-xl bg-[var(--md-primary-container)]/55 border border-[var(--md-outline)]">
        <div class="min-w-0">
          <p class="text-[11px] font-extrabold text-[var(--md-on-surface)] leading-tight">${isResetPending ? 'Re-enable Background Push' : 'Enable Live &amp; Push Alerts'}</p>
          <p class="text-[10px] text-[var(--md-on-surface-variant)] truncate">Instant alerts even when browser is closed</p>
        </div>
        <button type="button" id="vs-drawer-enable-alerts" class="m3-btn-primary m3-btn-compact px-3 py-1 text-[11px] inline-flex items-center gap-1 shrink-0">
          <i data-lucide="bell-ring" class="w-3 h-3"></i> ${isResetPending ? 'Activate' : 'Allow'}
        </button>
      </div>
    `;
    alertControlHtml = `<span class="text-[10px] font-bold text-amber-800 bg-amber-100 px-2 py-0.5 rounded-full">${isResetPending ? 'Reset Pending' : 'Push Off'}</span>`;
  } else {
    const statusLabel = state.pushSubscribed ? 'Push On' : 'Live On';
    alertControlHtml = `
      <div class="flex items-center gap-2 flex-wrap">
        <span class="inline-flex items-center gap-1 text-[10px] font-bold text-emerald-800 bg-emerald-100 px-2 py-0.5 rounded-full">
          <span class="w-1.5 h-1.5 rounded-full bg-emerald-600"></span> ${statusLabel}
        </span>
        <label class="inline-flex items-center gap-1.5 text-[11px] font-bold cursor-pointer select-none">
          <input type="checkbox" id="vs-drawer-alerts-toggle" ${prefs.alertsEnabled ? 'checked' : ''} class="w-3.5 h-3.5 accent-[var(--md-primary)] rounded">
          <span>Popups</span>
        </label>
        <button type="button" id="vs-drawer-test-alert" class="px-2 py-0.5 rounded-full bg-[var(--md-primary-container)] text-[var(--md-on-primary-container)] text-[10px] font-bold hover:brightness-95 transition">
          Test
        </button>
      </div>
    `;
  }

  if (controlsEl) {
    controlsEl.innerHTML = `
      ${topAlertBannerHtml}
      <div class="flex items-center justify-between gap-2 flex-wrap px-2.5 py-1.5 rounded-xl bg-[var(--md-surface-container)] border border-[var(--md-outline)]">
        <div class="flex items-center gap-2 flex-wrap">${alertControlHtml}</div>
        <label class="inline-flex items-center gap-1.5 text-[11px] font-bold cursor-pointer select-none text-[var(--md-on-surface)]">
          <input type="checkbox" id="vs-drawer-sound-toggle" ${prefs.soundEnabled ? 'checked' : ''} class="w-3.5 h-3.5 accent-[var(--md-primary)] rounded">
          <span>Chime</span>
        </label>
      </div>
      <div class="flex items-center justify-between gap-2 flex-wrap">
        <div class="flex items-center gap-1 text-[11px] overflow-x-auto no-scrollbar">
          ${[
            { key: 'all', label: 'All' },
            { key: 'chat', label: 'Chat' },
            { key: 'announcement', label: 'Notices' },
            { key: 'academic', label: 'Study' },
          ].map(f => `
            <button type="button" data-notif-filter="${f.key}" class="px-2.5 min-h-[28px] rounded-full font-bold transition shrink-0 ${
              state.filter === f.key
                ? 'bg-[var(--md-secondary-container)] text-[var(--md-on-secondary-container)] shadow-sm'
                : 'bg-[var(--md-surface-container)] text-slate-600 hover:bg-slate-200/70'
            }">${f.label}</button>
          `).join('')}
        </div>
        <div class="flex items-center gap-2.5 text-[11px] shrink-0">
          <button type="button" id="vs-notif-mark-all" class="font-bold text-[var(--md-primary)] hover:underline py-1">Mark read</button>
          <button type="button" id="vs-notif-clear-all" class="font-bold text-slate-500 hover:text-rose-600 py-1">Clear</button>
        </div>
      </div>
    `;

    controlsEl.querySelector('#vs-drawer-enable-alerts')?.addEventListener('click', requestNotificationPermission);
    controlsEl.querySelector('#vs-drawer-recheck-alerts')?.addEventListener('click', async () => {
      await checkAndSyncPushStatus({ allowPrompt: false });
      if (getBrowserNotificationStatus() === 'granted') {
        await requestNotificationPermission();
      } else {
        showToast('Notifications are still blocked in browser settings.', 'warning');
      }
    });
    controlsEl.querySelector('#vs-drawer-test-alert')?.addEventListener('click', sendTestNotificationFromDrawer);
    controlsEl.querySelector('#vs-drawer-alerts-toggle')?.addEventListener('change', async (e) => {
      const enabled = e.target.checked;
      savePrefs({ alertsEnabled: enabled });
      if (enabled) {
        await subscribeToWebPush().catch(() => {});
      } else {
        state.pushSubscribed = false;
        try {
          const reg = await ensureServiceWorker();
          const sub = reg?.pushManager ? await reg.pushManager.getSubscription().catch(() => null) : null;
          if (sub) {
            const ep = sub.endpoint;
            await sub.unsubscribe().catch(() => {});
            await apiRequest('/notifications/unsubscribe', { method: 'POST', body: { endpoint: ep } }).catch(() => {});
          }
        } catch { /* ignore */ }
      }
      syncBellCompactState();
      renderDrawerBody();
      showToast(enabled ? 'Push & popup alerts enabled' : 'Push & popup alerts paused', 'info');
    });
    controlsEl.querySelector('#vs-drawer-sound-toggle')?.addEventListener('change', (e) => {
      savePrefs({ soundEnabled: e.target.checked });
    });
    controlsEl.querySelectorAll('[data-notif-filter]').forEach(btn => {
      btn.addEventListener('click', () => {
        state.filter = btn.dataset.notifFilter;
        renderDrawerBody();
      });
    });
    controlsEl.querySelector('#vs-notif-mark-all')?.addEventListener('click', markAllRead);
    controlsEl.querySelector('#vs-notif-clear-all')?.addEventListener('click', clearAllNotifications);
  }

  if (listEl) {
    const readSet = new Set(state.readIds);
    const filtered = state.items.filter(it => {
      if (state.filter === 'all') return true;
      if (state.filter === 'chat') return it.category === 'chat';
      if (state.filter === 'announcement') return it.category === 'announcement';
      return !['chat', 'announcement'].includes(it.category);
    });

    if (filtered.length === 0) {
      listEl.innerHTML = `
        <div class="p-8 text-center text-slate-400 space-y-2">
          <div class="w-10 h-10 rounded-2xl bg-[var(--md-surface-container)] flex items-center justify-center mx-auto">
            <i data-lucide="bell-off" class="w-5 h-5 opacity-50"></i>
          </div>
          <p class="text-xs font-bold text-slate-600">No notifications here yet</p>
          <p class="text-[11px]">New notices, exams, homework, notes &amp; chats will appear live.</p>
        </div>
      `;
      initIcons();
      return;
    }

    listEl.innerHTML = filtered.map(it => {
      const meta = CATEGORY_META[it.category] || CATEGORY_META.announcement;
      const isUnread = !readSet.has(it.id) && !isSelfItem(it);
      const safeTarget = safeSameOriginUrl(it.url);
      return `
        <button type="button" data-notif-item-id="${escapeHtml(it.id)}" data-notif-url="${escapeHtml(safeTarget)}"
          class="w-full text-left p-2.5 rounded-2xl border transition flex items-start gap-2.5 min-h-[46px] ${
            isUnread
              ? 'bg-white border-[var(--md-primary)] shadow-sm'
              : 'bg-white/75 border-[var(--md-outline)] opacity-85 hover:opacity-100'
          }">
          <div class="w-8 h-8 rounded-xl ${meta.badgeClass} flex items-center justify-center shrink-0 mt-0.5">
            <i data-lucide="${escapeHtml(meta.icon)}" class="w-3.5 h-3.5"></i>
          </div>
          <div class="flex-1 min-w-0 space-y-0.5">
            <div class="flex items-center justify-between gap-2">
              <span class="text-[9px] font-bold uppercase tracking-wider px-2 py-0.5 rounded-full ${meta.badgeClass}">${escapeHtml(meta.label)}</span>
              <span class="text-[10px] text-slate-400 tabular-nums shrink-0">${escapeHtml(formatDateTime(it.createdAt))}</span>
            </div>
            <p class="text-xs font-extrabold text-[var(--md-on-surface)] leading-snug line-clamp-1">${escapeHtml(it.title)}</p>
            ${it.body ? `<p class="text-[11px] text-[var(--md-on-surface-variant)] line-clamp-2">${escapeHtml(it.body)}</p>` : ''}
          </div>
          ${isUnread ? `<span class="w-2 h-2 rounded-full bg-[var(--md-primary)] shrink-0 mt-1.5"></span>` : ''}
        </button>
      `;
    }).join('');

    listEl.querySelectorAll('[data-notif-item-id]').forEach(btn => {
      btn.addEventListener('click', () => {
        markAsRead(btn.dataset.notifItemId);
        closeNotifDrawer();
        const target = safeSameOriginUrl(btn.dataset.notifUrl);
        if (target) window.location.href = target;
      });
    });
  }

  initIcons();
}

export function openNotifDrawer() {
  const drawer = ensureDrawerDom();
  renderDrawerBody();
  drawer.classList.remove('hidden');
  drawer.classList.add('flex');
  initIcons();
}

export function closeNotifDrawer() {
  const drawer = document.getElementById('vs-notif-drawer');
  if (!drawer) return;
  drawer.classList.add('hidden');
  drawer.classList.remove('flex');
}

async function syncFeed({ triggerLiveAlerts = false, minGapMs = 0 } = {}) {
  if (state.isFetchingFeed || !state.user) return;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
  const nowMs = Date.now();
  if (minGapMs > 0 && nowMs - state.lastFeedAttemptMs < minGapMs) return;
  state.lastFeedAttemptMs = nowMs;
  state.isFetchingFeed = true;
  try {
    const useSince = Boolean(state.lastSyncIso);
    const query = useSince ? `?since=${encodeURIComponent(state.lastSyncIso)}` : '';
    const res = await apiRequest(`/notifications/feed${query}`);
    const list = res.notifications || [];
    const hadBaseline = state.hasCompletedInitialSync || useSince;
    upsertItems(list, { triggerLiveAlerts: triggerLiveAlerts && hadBaseline });
    state.hasCompletedInitialSync = true;

    const serverMs = res.serverTime ? new Date(res.serverTime).getTime() : Date.now();
    const safeMs = Number.isFinite(serverMs) ? Math.max(0, serverMs - 1000) : Math.max(0, Date.now() - 1000);
    state.lastSyncIso = new Date(safeMs).toISOString().replace(/\.\d{3}Z$/, 'Z');
    try { localStorage.setItem(storageKey('vidyasphere_notif_last_sync'), state.lastSyncIso); } catch { /* ignore */ }
  } catch {
    // Silent background sync failure
  } finally {
    state.isFetchingFeed = false;
  }
}

function connectNotificationSocket() {
  if (state.useExternalWs) return;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
  const token = getToken();
  if (!token) return;
  if (state.ws && (state.ws.readyState === WebSocket.OPEN || state.ws.readyState === WebSocket.CONNECTING)) {
    return;
  }
  if (state.wsReconnectTimer) {
    clearTimeout(state.wsReconnectTimer);
    state.wsReconnectTimer = null;
  }

  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const wsUrl = `${protocol}//${window.location.host}/api/chat/ws?token=${encodeURIComponent(token)}`;

  try {
    const ws = new WebSocket(wsUrl);
    state.ws = ws;

    ws.onopen = () => {
      state.wsReconnectAttempts = 0;
      if (state.wsPingTimer) clearInterval(state.wsPingTimer);
      state.wsPingTimer = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN && document.visibilityState === 'visible') {
          try { ws.send(JSON.stringify({ type: 'ping' })); } catch { /* ignore */ }
        }
      }, 25000);
    };

    ws.onmessage = (event) => {
      try {
        const data = JSON.parse(event.data);
        if (data.type === 'notification') {
          handleRealtimeNotificationEvent(data);
        }
      } catch { /* ignore */ }
    };

    ws.onclose = () => {
      if (state.wsPingTimer) {
        clearInterval(state.wsPingTimer);
        state.wsPingTimer = null;
      }
      if (state.ws === ws) state.ws = null;
      if (document.visibilityState !== 'visible') return;
      if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
      if (!state.wsReconnectTimer) {
        const delay = Math.min(6000 * Math.pow(2, state.wsReconnectAttempts), 30000);
        state.wsReconnectAttempts = Math.min(state.wsReconnectAttempts + 1, 4);
        state.wsReconnectTimer = setTimeout(() => {
          state.wsReconnectTimer = null;
          connectNotificationSocket();
        }, delay);
      }
    };

    ws.onerror = () => {
      try { ws.close(); } catch { /* ignore */ }
    };
  } catch { /* ignore */ }
}

function handleSyncMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'push_received' && msg.notification) {
    rememberBrowserNotifiedId(msg.notification.id);
    upsertItems([msg.notification], { triggerLiveAlerts: true, skipBrowserPopup: true });
    return;
  }
  if (msg.type === 'mark_read' && msg.id) {
    markAsRead(msg.id, { broadcast: false });
    return;
  }
  if (msg.type === 'push_subscription_changed') {
    checkAndSyncPushStatus({ allowPrompt: false });
    return;
  }
  if (msg.type === 'state_sync') {
    state.items = loadCachedItems();
    state.seenIds = loadIdArray('vidyasphere_notif_seen');
    state.readIds = loadIdArray('vidyasphere_notif_read');
    updateBadgeUi();
    renderDrawerBody();
  }
}

function setupSyncListeners() {
  try {
    if (typeof BroadcastChannel === 'function' && !state.syncChannel) {
      state.syncChannel = new BroadcastChannel(SYNC_CHANNEL_NAME);
      state.syncChannel.onmessage = (e) => handleSyncMessage(e.data);
    }
  } catch { /* ignore */ }

  try {
    if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
      navigator.serviceWorker.addEventListener('message', (e) => handleSyncMessage(e.data));
    }
  } catch { /* ignore */ }
}

export function bindNotificationBellButtons() {
  document.querySelectorAll('[data-vs-notif-bell]').forEach(btn => {
    if (btn.dataset.notifBound) return;
    btn.dataset.notifBound = '1';
    btn.addEventListener('click', () => {
      const drawer = document.getElementById('vs-notif-drawer');
      if (drawer && !drawer.classList.contains('hidden')) {
        closeNotifDrawer();
      } else {
        openNotifDrawer();
      }
    });
  });
  updateBadgeUi();
}

export function renderNotificationBellHtml({ className = '' } = {}) {
  return `
    <button type="button" data-vs-notif-bell title="Notifications" aria-label="Notifications"
      class="relative w-8 h-8 flex items-center justify-center rounded-full text-[var(--md-on-surface-variant)] hover:bg-[var(--md-surface-container-high)] hover:text-[var(--md-primary)] transition shrink-0 overflow-visible ${className}">
      <i data-lucide="bell" class="w-4 h-4"></i>
      <span data-vs-notif-badge class="hidden absolute -top-0.5 -right-0.5 min-w-[15px] h-[15px] px-1 rounded-full bg-rose-600 text-white text-[9px] font-extrabold items-center justify-center tabular-nums shadow-sm pointer-events-none leading-none">0</span>
      <span data-vs-notif-prompt-dot class="hidden absolute top-1 right-1 w-1.5 h-1.5 rounded-full bg-amber-500 ring-1 ring-white pointer-events-none"></span>
    </button>
  `;
}

function getAdaptivePollIntervalMs() {
  const hasRealtime = Boolean(
    state.useExternalWs ||
    state.pushSubscribed ||
    (state.ws && state.ws.readyState === WebSocket.OPEN)
  );
  return hasRealtime ? POLL_INTERVAL_REALTIME_MS : POLL_INTERVAL_FALLBACK_MS;
}

function scheduleNextPoll() {
  if (state.pollTimer) {
    clearTimeout(state.pollTimer);
    state.pollTimer = null;
  }
  state.pollTimer = setTimeout(async () => {
    state.pollTimer = null;
    if (document.visibilityState === 'visible') {
      await syncFeed({ triggerLiveAlerts: true, minGapMs: MIN_VISIBILITY_SYNC_GAP_MS });
    }
    scheduleNextPoll();
  }, getAdaptivePollIntervalMs());
}

export function initNotifications(user, { useExternalWs = false } = {}) {
  if (!user) return;
  state.user = user;
  state.useExternalWs = Boolean(useExternalWs);

  if (!state.initialized) {
    state.initialized = true;
    state.items = loadCachedItems();
    state.seenIds = loadIdArray('vidyasphere_notif_seen');
    state.readIds = loadIdArray('vidyasphere_notif_read');
    try {
      state.lastSyncIso = localStorage.getItem(storageKey('vidyasphere_notif_last_sync')) || null;
      state.hasCompletedInitialSync = Boolean(state.lastSyncIso);
    } catch {
      state.lastSyncIso = null;
      state.hasCompletedInitialSync = false;
    }

    setupSyncListeners();
    bindNotificationBellButtons();
    syncFeed({ triggerLiveAlerts: false });

    performVersionResetIfNeeded().then(() => {
      checkAndSyncPushStatus({ allowPrompt: true });
    });

    scheduleNextPoll();

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        syncFeed({ triggerLiveAlerts: true, minGapMs: MIN_VISIBILITY_SYNC_GAP_MS });
        checkAndSyncPushStatus({ allowPrompt: false });
        if (!state.useExternalWs && (!state.ws || (state.ws.readyState !== WebSocket.OPEN && state.ws.readyState !== WebSocket.CONNECTING))) {
          connectNotificationSocket();
        }
        scheduleNextPoll();
      }
    });

    if (!state.useExternalWs) {
      connectNotificationSocket();

      window.addEventListener('online', () => {
        syncFeed({ triggerLiveAlerts: true });
        checkAndSyncPushStatus({ allowPrompt: false });
        connectNotificationSocket();
      });

      window.addEventListener('pagehide', () => {
        if (state.wsReconnectTimer) {
          clearTimeout(state.wsReconnectTimer);
          state.wsReconnectTimer = null;
        }
        if (state.wsPingTimer) {
          clearInterval(state.wsPingTimer);
          state.wsPingTimer = null;
        }
        try { state.ws?.close(1000, 'Page unload'); } catch { /* ignore */ }
      });
    } else {
      window.addEventListener('online', () => {
        syncFeed({ triggerLiveAlerts: true });
        checkAndSyncPushStatus({ allowPrompt: false });
      });
    }
  } else {
    bindNotificationBellButtons();
  }
}
