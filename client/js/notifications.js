/**
 * VidyaSphere Realtime Notification Engine & Next-Era Notification Center UI
 * - Zero external dependencies; pure Native WebSockets, Notification API & Web Audio API
 * - Shares existing WebSocket on chat.html (no duplicate sockets)
 * - Visibility-gated lightweight polling on non-chat pages to conserve Free Tier requests
 */

import { apiRequest } from '/js/api.js';
import { getToken } from '/js/auth.js';
import { escapeHtml, formatDateTime, initIcons, showToast } from '/js/ui.js';

const PREFS_KEY = 'vidyasphere_notif_prefs';
const MAX_ITEMS = 40;
const MAX_SEEN_IDS = 150;
const POLL_INTERVAL_MS = 55000;

const state = {
  user: null,
  initialized: false,
  useExternalWs: false,
  items: [],
  seenIds: [],
  readIds: [],
  filter: 'all',
  lastSyncIso: null,
  ws: null,
  wsPingTimer: null,
  wsReconnectTimer: null,
  wsReconnectAttempts: 0,
  pollTimer: null,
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
      alertsEnabled: parsed.alertsEnabled !== false,
      soundEnabled: parsed.soundEnabled !== false,
      bannerDismissed: Boolean(parsed.bannerDismissed),
    };
  } catch {
    return { alertsEnabled: true, soundEnabled: true, bannerDismissed: false };
  }
}

function savePrefs(patch) {
  const next = { ...loadPrefs(), ...patch };
  try { localStorage.setItem(PREFS_KEY, JSON.stringify(next)); } catch { /* ignore */ }
  return next;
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

function syncBellCompactState(unreadCount = getUnreadCount()) {
  const perm = getBrowserNotificationStatus();
  const prefs = loadPrefs();
  const isLiveOn = perm === 'granted' && prefs.alertsEnabled;
  const needsPromptDot = perm === 'default' && unreadCount === 0;

  document.querySelectorAll('[data-vs-notif-bell]').forEach(btn => {
    btn.classList.toggle('w-7', isLiveOn);
    btn.classList.toggle('h-7', isLiveOn);
    btn.classList.toggle('w-8', !isLiveOn);
    btn.classList.toggle('h-8', !isLiveOn);
    btn.title = isLiveOn ? 'Notifications (Live On)' : 'Notifications';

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

function fireBrowserNotification(item) {
  const perm = getBrowserNotificationStatus();
  const prefs = loadPrefs();
  if (perm !== 'granted' || !prefs.alertsEnabled) return;

  try {
    const n = new Notification(item.title || 'VidyaSphere Alert', {
      body: item.body || '',
      icon: '/icon.png',
      badge: '/icon.png',
      tag: item.id,
    });
    n.onclick = () => {
      try { window.focus(); } catch { /* ignore */ }
      markAsRead(item.id);
      const target = safeSameOriginUrl(item.url);
      if (target) window.location.href = target;
      try { n.close(); } catch { /* ignore */ }
    };
  } catch {
    // Some mobile browsers block direct new Notification() without SW registration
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

function markAsRead(id) {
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
}

function markAllRead() {
  const merged = new Set(state.readIds);
  state.items.forEach(it => merged.add(it.id));
  state.readIds = Array.from(merged).slice(-MAX_SEEN_IDS);
  saveIdArray('vidyasphere_notif_read', state.readIds);
  updateBadgeUi();
  renderDrawerBody();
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
}

function upsertItems(incoming, { triggerLiveAlerts = false } = {}) {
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
    const latest = newlyArrived[0];
    const viewingChatSame = isViewingSameChatChannel(latest);
    if (!viewingChatSame) {
      if (document.visibilityState === 'visible') {
        const prefs = loadPrefs();
        if (prefs.soundEnabled) {
          showToast(`${latest.title}${latest.body ? ' — ' + latest.body : ''}`, 'info');
          playNotificationChime();
        }
      }
      if (document.visibilityState !== 'visible' || !window.location.pathname.endsWith('/chat.html') || latest.category !== 'chat') {
        fireBrowserNotification(latest);
      }
    }
  }
}

export function handleRealtimeNotificationEvent(eventPayload) {
  if (!state.initialized || !eventPayload || eventPayload.type !== 'notification') return;
  upsertItems([eventPayload], { triggerLiveAlerts: true });
}

export async function requestNotificationPermission() {
  const status = getBrowserNotificationStatus();
  if (status === 'unsupported' || typeof window.Notification?.requestPermission !== 'function') {
    savePrefs({ alertsEnabled: true, bannerDismissed: true });
    showToast('Browser push alerts are unavailable here. In-app notification bell & toasts are active!', 'info');
    renderPermissionBanner();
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
    const granted = perm === 'granted';
    savePrefs({ alertsEnabled: granted, bannerDismissed: true });
    if (granted) {
      showToast('Live browser alerts enabled!', 'success');
    } else if (perm === 'denied') {
      showToast('Browser alerts blocked. You can still view all updates in the Notification Bell.', 'warning');
    }
    renderPermissionBanner();
    renderDrawerBody();
    return perm;
  } catch {
    showToast('Could not change browser alert permission', 'error');
    return status;
  }
}

function renderPermissionBanner() {
  document.getElementById('vs-notif-perm-banner')?.remove();
  syncBellCompactState();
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

  let topAlertBannerHtml = '';
  let alertControlHtml = '';
  if (perm === 'unsupported') {
    alertControlHtml = `<span class="text-[10px] font-bold text-slate-600 bg-slate-100 px-2 py-0.5 rounded-full">In-App On</span>`;
  } else if (perm === 'denied') {
    alertControlHtml = `<span class="text-[10px] font-bold text-rose-700 bg-rose-50 px-2 py-0.5 rounded-full">Alerts Blocked</span>`;
  } else if (perm === 'default') {
    topAlertBannerHtml = `
      <div class="flex items-center justify-between gap-2 px-3 py-2 rounded-xl bg-[var(--md-primary-container)]/55 border border-[var(--md-outline)]">
        <div class="min-w-0">
          <p class="text-[11px] font-extrabold text-[var(--md-on-surface)] leading-tight">Enable Live Alerts</p>
          <p class="text-[10px] text-[var(--md-on-surface-variant)] truncate">Instant alerts for notices, exams &amp; chat</p>
        </div>
        <button type="button" id="vs-drawer-enable-alerts" class="m3-btn-primary m3-btn-compact px-3 py-1 text-[11px] inline-flex items-center gap-1 shrink-0">
          <i data-lucide="bell-ring" class="w-3 h-3"></i> Allow
        </button>
      </div>
    `;
    alertControlHtml = `<span class="text-[10px] font-bold text-amber-800 bg-amber-100 px-2 py-0.5 rounded-full">Push Off</span>`;
  } else {
    alertControlHtml = `
      <div class="flex items-center gap-2">
        <span class="inline-flex items-center gap-1 text-[10px] font-bold text-emerald-800 bg-emerald-100 px-2 py-0.5 rounded-full">
          <span class="w-1.5 h-1.5 rounded-full bg-emerald-600"></span> Live On
        </span>
        <label class="inline-flex items-center gap-1.5 text-[11px] font-bold cursor-pointer select-none">
          <input type="checkbox" id="vs-drawer-alerts-toggle" ${prefs.alertsEnabled ? 'checked' : ''} class="w-3.5 h-3.5 accent-[var(--md-primary)] rounded">
          <span>Popups</span>
        </label>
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
          <span>Toast &amp; Chime</span>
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
    controlsEl.querySelector('#vs-drawer-alerts-toggle')?.addEventListener('change', (e) => {
      savePrefs({ alertsEnabled: e.target.checked });
      syncBellCompactState();
      showToast(e.target.checked ? 'Browser popup alerts enabled' : 'Browser popup alerts paused', 'info');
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

async function syncFeed({ triggerLiveAlerts = false } = {}) {
  if (state.isFetchingFeed || !state.user) return;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
  state.isFetchingFeed = true;
  try {
    const useSince = Boolean(state.lastSyncIso && state.items.length > 0);
    const query = useSince ? `?since=${encodeURIComponent(state.lastSyncIso)}` : '';
    const res = await apiRequest(`/notifications/feed${query}`);
    const list = res.notifications || [];
    const hadBaseline = useSince;
    upsertItems(list, { triggerLiveAlerts: triggerLiveAlerts && hadBaseline });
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
    } catch {
      state.lastSyncIso = null;
    }

    bindNotificationBellButtons();
    renderPermissionBanner();
    syncFeed({ triggerLiveAlerts: false });

    if (!state.useExternalWs) {
      connectNotificationSocket();

      if (state.pollTimer) clearInterval(state.pollTimer);
      state.pollTimer = setInterval(() => {
        if (document.visibilityState === 'visible') {
          syncFeed({ triggerLiveAlerts: true });
        }
      }, POLL_INTERVAL_MS);

      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') {
          syncFeed({ triggerLiveAlerts: true });
          if (!state.ws || (state.ws.readyState !== WebSocket.OPEN && state.ws.readyState !== WebSocket.CONNECTING)) {
            connectNotificationSocket();
          }
        }
      });

      window.addEventListener('online', () => {
        syncFeed({ triggerLiveAlerts: true });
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
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') {
          syncFeed({ triggerLiveAlerts: true });
        }
      });
    }
  } else {
    bindNotificationBellButtons();
  }
}
