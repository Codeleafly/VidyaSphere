/**
 * Admin Core Portal Entrypoint (Material You M3)
 */

import { apiRequest } from '/js/api.js';
import { getToken, logout, setCurrentUser } from '/js/auth.js';
import { fetchAndDecryptRepoArchive } from '/js/crypto.js';
import { openAccountModal } from '/js/layout.js';
import { initNotifications } from '/js/notifications.js';
import {
  CLASS_LIST, escapeHtml, formatDateTime, initIcons, initM3Theme,
  renderThemePickerHtml, bindThemePicker, showToast, renderRoleBadgeHtml, bindModalBackdropAndEsc
} from '/js/ui.js';
import { loadApplications } from '/js/admin/applications.js';
import { loadStudentAccounts, initQuickPromoter } from '/js/admin/students.js';
import { loadExamsAdmin, initExamsManager } from '/js/admin/exams.js';
import { loadAdminNotices, resetAdminNoticeForm } from '/js/admin/notices.js';

initM3Theme();

let currentAdminUser = null;

function populateClassDropdowns() {
  const examClass = document.getElementById('exam-class');
  const annClass = document.getElementById('ann-target-class');
  if (examClass) {
    examClass.innerHTML = `<option value="All Classes">All Classes</option>` +
      CLASS_LIST.map(c => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join('');
  }
  if (annClass) {
    annClass.innerHTML = `<option value="all">School-Wide (All Classes)</option>` +
      CLASS_LIST.map(c => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join('');
  }
}

async function verifyAdminSession() {
  try {
    const res = await apiRequest('/auth/me');
    if (!res.user || res.user.role !== 'admin') {
      alert('Access Denied: You must be an authorized School Administrator.');
      window.location.replace('/auth/login.html');
      return false;
    }
    currentAdminUser = res.user;
    setCurrentUser(res.user);
    const displayName = res.user.fullName || res.user.username;
    document.getElementById('admin-display-name').textContent = displayName;
    const avatar = document.getElementById('admin-avatar-initial');
    if (avatar) avatar.textContent = displayName.charAt(0).toUpperCase();

    const isRoot = res.user.isRootAdmin || res.user.username === 'admin';
    const roleText = isRoot ? 'Admin (Lead)' : 'Admin';
    const roleLabelEl = document.getElementById('admin-display-role');
    if (roleLabelEl) roleLabelEl.textContent = roleText;
    const mobBadge = document.getElementById('admin-mob-badge');
    if (mobBadge) mobBadge.textContent = roleText;

    return true;
  } catch {
    alert('Session expired or unauthorized. Please log in.');
    window.location.replace('/auth/login.html');
    return false;
  }
}

async function loadStats() {
  try {
    const res = await apiRequest('/admin/stats');
    const s = res.stats || {};
    document.getElementById('stat-pending').textContent = s.pendingRegistrations ?? 0;
    document.getElementById('stat-students').textContent = s.totalStudents ?? 0;
    const teachersEl = document.getElementById('stat-teachers');
    if (teachersEl) teachersEl.textContent = s.totalTeachers ?? 0;
    document.getElementById('stat-notes').textContent = s.totalNotes ?? 0;
    document.getElementById('stat-polls').textContent = s.totalPolls ?? 0;
    document.getElementById('stat-exams').textContent = s.totalExams ?? 0;

    const pill = document.getElementById('admin-pending-pill');
    if (pill) {
      const cnt = s.pendingRegistrations || 0;
      pill.textContent = cnt;
      pill.classList.toggle('hidden', cnt === 0);
    }
  } catch (e) {
    console.error('Stats error', e);
  }
}

async function loadStorageStatus() {
  try {
    const res = await apiRequest('/admin/storage/status');
    const st = res.storage;
    if (!st) return;
    const ghEl = document.getElementById('st-gh-status');
    if (ghEl) {
      ghEl.textContent = st.githubConfigured ? 'Active (VidyaSphere Cloud)' : 'Local D1 Mode';
      ghEl.className = `text-xs font-extrabold mt-0.5 truncate ${st.githubConfigured ? 'text-emerald-700' : 'text-amber-700'}`;
    }
    const notesEl = document.getElementById('st-notes-counts');
    if (notesEl) notesEl.textContent = `${st.notes.d1Pending} pending / ${st.notes.githubRelease} cloud`;
    const chatEl = document.getElementById('st-chat-counts');
    if (chatEl) chatEl.textContent = `${st.chatAttachments.d1Pending} pending / ${st.chatAttachments.githubRelease} cloud`;
    const blobsEl = document.getElementById('st-d1-blobs');
    if (blobsEl) blobsEl.textContent = `${st.notes.d1ChunksRemaining} chunks, ${st.chatAttachments.d1BlobsRemaining} att`;
    const chatArchEl = document.getElementById('st-chat-archives');
    if (chatArchEl && st.chatArchives) chatArchEl.textContent = `${st.chatArchives.messagesInD1} live / ${st.chatArchives.archivedMessages} arch`;
    const auditArchEl = document.getElementById('st-audit-archives');
    if (auditArchEl && st.auditArchives) auditArchEl.textContent = `${st.auditArchives.logsInD1} live / ${st.auditArchives.archivedLogs} arch`;
  } catch (err) {
    console.error('Failed to load storage status:', err);
  }
}

async function loadSettings() {
  try {
    const res = await apiRequest('/admin/settings');
    if (res.settings?.academic_year) {
      document.getElementById('set-academic-year').value = res.settings.academic_year;
    }
  } catch (err) {
    console.error('Failed to load settings:', err);
  }
  loadStorageStatus();
}

function renderAuditRowsHtml(logs) {
  return logs.map(l => `
    <div class="m3-card p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
      <div class="space-y-1 min-w-0">
        <div class="flex items-center gap-2 flex-wrap">
          <span class="px-2.5 py-0.5 rounded-full text-[10px] font-bold uppercase bg-[var(--md-primary-container)] text-[var(--md-on-primary-container)]">${escapeHtml(l.action)}</span>
          <span class="font-bold">${escapeHtml(l.actor_name || 'System')}</span>
          ${l.actor_role ? renderRoleBadgeHtml(l.actor_role, null, l.actor_is_root_admin === 1) : ''}
        </div>
        <p class="text-[var(--md-on-surface-variant)] break-words">${escapeHtml(l.details || '')}</p>
      </div>
      <span class="text-[11px] text-slate-400 tabular-nums shrink-0">${escapeHtml(formatDateTime(l.created_at))}</span>
    </div>
  `).join('');
}

async function loadAuditLogs() {
  const container = document.getElementById('admin-audit-container');
  if (!container) return;
  try {
    const res = await apiRequest('/admin/audit-logs');
    const logs = res.logs || [];
    const archives = (res.archives || []).slice();

    if (logs.length === 0 && archives.length === 0) {
      container.innerHTML = `<div class="m3-card p-8 text-center text-slate-400 text-xs">No audit logs recorded yet.</div>`;
      return;
    }

    const parts = [];
    if (logs.length > 0) {
      parts.push(renderAuditRowsHtml(logs));
    }
    if (archives.length > 0) {
      const totalArch = archives.reduce((s, a) => s + (a.logCount || 0), 0);
      parts.push(`
        <div id="audit-archive-wrap" class="space-y-2.5">
          <div class="flex justify-center pt-1">
            <button type="button" id="load-audit-archive-btn" class="m3-btn-tonal px-4 py-2 text-xs inline-flex items-center gap-1.5">
              <i data-lucide="history" class="w-3.5 h-3.5"></i> Load VidyaSphere Cloud Audit History (${totalArch} logs)
            </button>
          </div>
          <div id="audit-archive-rows" class="space-y-2.5"></div>
        </div>
      `);
    }
    container.innerHTML = parts.join('');
    initIcons();

    const archBtn = document.getElementById('load-audit-archive-btn');
    const archRows = document.getElementById('audit-archive-rows');
    if (archBtn && archRows) {
      archBtn.addEventListener('click', async () => {
        const next = archives.shift();
        if (!next) { archBtn.remove(); return; }
        archBtn.disabled = true;
        archBtn.textContent = 'Loading archived logs...';
        try {
          const data = await fetchAndDecryptRepoArchive(
            next,
            getToken(),
            `/api/admin/audit-archives/${encodeURIComponent(next.id)}/raw`
          );
          const list = (data?.logs || []).slice().reverse();
          if (list.length > 0) {
            archRows.insertAdjacentHTML('beforeend', renderAuditRowsHtml(list));
          }
          if (archives.length === 0) {
            archBtn.remove();
          } else {
            const rem = archives.reduce((s, a) => s + (a.logCount || 0), 0);
            archBtn.disabled = false;
            archBtn.innerHTML = `<i data-lucide="history" class="w-3.5 h-3.5"></i> Load Older Audit History (${rem} logs)`;
            initIcons();
          }
        } catch (err) {
          showToast(err.message || 'Failed to load archived audit logs', 'error');
          archBtn.disabled = false;
          archBtn.textContent = 'Retry Loading Archived Logs';
        }
      });
    }
  } catch (err) {
    container.innerHTML = `<div class="m3-card p-6 text-rose-600 text-xs">${escapeHtml(err.message)}</div>`;
  }
}

function refreshAllData() {
  loadStats();
  loadApplications(currentAdminUser, refreshAllData);
  loadStudentAccounts(currentAdminUser, refreshAllData);
}

function switchTab(tabId) {
  document.querySelectorAll('.admin-tab-btn').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.tab === tabId);
  });

  document.querySelectorAll('.admin-bottom-tab').forEach(btn => {
    const pill = btn.querySelector('.a-pill');
    const label = btn.querySelector('span:last-child');
    const active = btn.dataset.tab === tabId;
    if (pill) {
      pill.className = active
        ? 'a-pill px-3 py-0.5 rounded-full bg-[var(--md-secondary-container)] text-[var(--md-on-secondary-container)]'
        : 'a-pill px-3 py-0.5 rounded-full text-[var(--md-on-surface-variant)]';
    }
    if (label) label.className = active ? 'font-bold' : 'font-medium';
  });

  document.querySelectorAll('.admin-tab-content').forEach(c => c.classList.add('hidden'));
  document.getElementById(`tab-${tabId}`)?.classList.remove('hidden');

  if (tabId === 'applications') loadApplications(currentAdminUser, refreshAllData);
  if (tabId === 'students') loadStudentAccounts(currentAdminUser, refreshAllData);
  if (tabId === 'exams') loadExamsAdmin();
  if (tabId === 'announcements') loadAdminNotices();
  if (tabId === 'audit') loadAuditLogs();
  if (tabId === 'settings') loadSettings();
}

// Theme pickers
const deskTheme = document.getElementById('admin-theme-desktop');
const mobTheme = document.getElementById('admin-theme-mob');
if (deskTheme) { deskTheme.innerHTML = `<span class="text-[10px] font-bold uppercase text-[var(--md-on-surface-variant)]">Theme</span>` + renderThemePickerHtml(); bindThemePicker(deskTheme); }
if (mobTheme) { mobTheme.innerHTML = renderThemePickerHtml(); bindThemePicker(mobTheme); }

populateClassDropdowns();

document.getElementById('logout-btn')?.addEventListener('click', logout);
document.getElementById('logout-btn-mob')?.addEventListener('click', logout);
document.getElementById('reg-status-filter')?.addEventListener('change', () => loadApplications(currentAdminUser, refreshAllData));
document.getElementById('reg-role-filter')?.addEventListener('change', () => loadApplications(currentAdminUser, refreshAllData));
document.getElementById('roster-role-filter')?.addEventListener('change', () => loadStudentAccounts(currentAdminUser, refreshAllData));
document.getElementById('roster-search-input')?.addEventListener('input', () => {
  clearTimeout(window._adminRosterTimer);
  window._adminRosterTimer = setTimeout(() => loadStudentAccounts(currentAdminUser, refreshAllData), 250);
});
document.getElementById('refresh-audit-btn')?.addEventListener('click', loadAuditLogs);

document.querySelectorAll('.admin-tab-btn, .admin-bottom-tab, .admin-sheet-tab').forEach(btn => {
  btn.addEventListener('click', () => {
    document.getElementById('admin-more-sheet')?.classList.add('hidden');
    document.getElementById('admin-more-sheet')?.classList.remove('flex');
    switchTab(btn.dataset.tab);
  });
});

const moreSheet = document.getElementById('admin-more-sheet');
const closeAdminMore = () => { moreSheet?.classList.add('hidden'); moreSheet?.classList.remove('flex'); };
document.getElementById('admin-more-btn')?.addEventListener('click', () => { moreSheet?.classList.remove('hidden'); moreSheet?.classList.add('flex'); });
document.getElementById('admin-more-close')?.addEventListener('click', closeAdminMore);
bindModalBackdropAndEsc(moreSheet, closeAdminMore);

document.getElementById('admin-profile-btn')?.addEventListener('click', () => currentAdminUser && openAccountModal(currentAdminUser));
document.getElementById('admin-profile-mob')?.addEventListener('click', () => {
  moreSheet?.classList.add('hidden');
  moreSheet?.classList.remove('flex');
  if (currentAdminUser) openAccountModal(currentAdminUser);
});

document.getElementById('ann-cancel-edit-btn')?.addEventListener('click', resetAdminNoticeForm);

document.getElementById('create-ann-form')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const editId = document.getElementById('ann-edit-id')?.value.trim() || '';
  const payload = {
    title: document.getElementById('ann-title').value.trim(),
    content: document.getElementById('ann-content').value.trim(),
    priority: document.getElementById('ann-priority').value,
    targetClass: document.getElementById('ann-target-class').value,
    isPinned: document.getElementById('ann-pinned').checked,
  };
  try {
    if (editId) {
      await apiRequest(`/admin/announcements/${encodeURIComponent(editId)}`, {
        method: 'PUT',
        body: payload,
      });
      showToast('Official notice updated!', 'success');
    } else {
      await apiRequest('/admin/announcements', {
        method: 'POST',
        body: payload,
      });
      showToast('Official notice published (auto-deletes after 30 days)!', 'success');
    }
    resetAdminNoticeForm();
    loadAdminNotices();
    loadStats();
  } catch (err) {
    showToast(err.message, 'error');
  }
});

document.getElementById('academic-year-form')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const val = document.getElementById('set-academic-year').value.trim();
  try {
    await apiRequest('/admin/settings', { method: 'POST', body: { key: 'academic_year', value: val } });
    showToast(`Active Academic Year updated to ${val}!`, 'success');
  } catch (err) {
    showToast(err.message, 'error');
  }
});

document.getElementById('trigger-storage-migrate-btn')?.addEventListener('click', async (e) => {
  const btn = e.currentTarget;
  btn.disabled = true;
  try {
    const res = await apiRequest('/admin/storage/migrate', { method: 'POST' });
    const m = res.migration || {};
    const a = res.archive || {};
    if (m.skipped && a.skipped) {
      showToast('Cloud sync skipped in local mode', 'info');
    } else {
      showToast(`Migrated ${m.migratedNotes || 0} notes, ${m.migratedAttachments || 0} attachments, ${a.archivedMessages || 0} chat msgs & ${a.archivedAuditLogs || 0} audit logs to VidyaSphere Cloud!`, 'success');
    }
    loadStorageStatus();
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    btn.disabled = false;
  }
});

initQuickPromoter(refreshAllData);
initExamsManager(loadStats);
initIcons();

const isAuthorized = await verifyAdminSession();
if (isAuthorized) {
  initNotifications(currentAdminUser);
  loadStats();
  loadApplications(currentAdminUser, refreshAllData);
  loadSettings();
}
