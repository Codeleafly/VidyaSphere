/**
 * Shared UI Utilities: Material You Theme Engine, XSS Escaping, URL Sanitization, Toasts, Skeletons & Formatters
 */

export const M3_THEMES = {
  blue: { label: 'Pixel Blue', swatch: '#0b57d0' },
  violet: { label: 'Material Violet', swatch: '#6750a4' },
  emerald: { label: 'Sage Emerald', swatch: '#146c2e' },
  rose: { label: 'Pixel Berry', swatch: '#b3261e' },
};

export const CLASS_LIST = [
  'Class 1', 'Class 2', 'Class 3', 'Class 4',
  'Class 5', 'Class 6', 'Class 7', 'Class 8',
  'Class 9', 'Class 10',
  'Class 11 (Science)', 'Class 11 (Commerce)', 'Class 11 (Arts)',
  'Class 12 (Science)', 'Class 12 (Commerce)', 'Class 12 (Arts)'
];

export const SUBJECT_LIST = [
  'English', 'Marathi', 'Hindi', 'Sanskrit',
  'Mathematics', 'Algebra (Maths I)', 'Geometry (Maths II)', 'Mathematics & Statistics',
  'General Science', 'Science & Technology (Part 1)', 'Science & Technology (Part 2)',
  'Physics', 'Chemistry', 'Biology', 'Environmental Studies (EVS)',
  'Social Science', 'History & Political Science', 'Geography & Economics',
  'Book-Keeping & Accountancy (BK)', 'Organization of Commerce (OCM)', 'Secretarial Practice (SP)',
  'Economics', 'Computer Science', 'Information Technology (IT)'
];

export function applyM3Theme(themeKey = 'blue') {
  const valid = M3_THEMES[themeKey] ? themeKey : 'blue';
  document.documentElement.setAttribute('data-m3-theme', valid);
  try { localStorage.setItem('vidyasphere_m3_theme', valid); } catch { /* ignore */ }
  const metaTheme = document.querySelector('meta[name="theme-color"]');
  if (metaTheme) metaTheme.setAttribute('content', M3_THEMES[valid].swatch);
  document.querySelectorAll('[data-m3-dot]').forEach(btn => {
    const isActive = btn.dataset.m3Dot === valid;
    btn.classList.toggle('ring-2', isActive);
    btn.classList.toggle('ring-offset-2', isActive);
    btn.classList.toggle('ring-slate-800', isActive);
    btn.classList.toggle('scale-110', isActive);
  });
  return valid;
}

export function initM3Theme() {
  let saved = 'blue';
  try { saved = localStorage.getItem('vidyasphere_m3_theme') || 'blue'; } catch { /* ignore */ }
  return applyM3Theme(saved);
}

export function renderThemePickerHtml() {
  let current = 'blue';
  try { current = localStorage.getItem('vidyasphere_m3_theme') || 'blue'; } catch { /* ignore */ }
  return `
    <div class="flex items-center gap-2" title="Material You Dynamic Color">
      ${Object.entries(M3_THEMES).map(([key, cfg]) => `
        <button type="button" data-m3-dot="${key}" aria-label="${cfg.label}" title="${cfg.label}"
          class="w-5 h-5 rounded-full transition-transform cursor-pointer border-2 border-white shadow-sm ${current === key ? 'ring-2 ring-offset-2 ring-slate-800 scale-110' : 'opacity-80 hover:opacity-100'}"
          style="background-color: ${cfg.swatch};"></button>
      `).join('')}
    </div>
  `;
}

export function bindThemePicker(rootEl = document) {
  rootEl.querySelectorAll('[data-m3-dot]').forEach(btn => {
    if (btn.dataset.m3Bound) return;
    btn.dataset.m3Bound = '1';
    btn.addEventListener('click', () => applyM3Theme(btn.dataset.m3Dot));
  });
}

export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function safeUrl(url) {
  if (!url) return '';
  try {
    const parsed = new URL(String(url).trim(), window.location.origin);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.href;
    }
  } catch { /* invalid url */ }
  return '';
}

export function extractYouTubeId(url) {
  const safe = safeUrl(url);
  if (!safe) return null;
  try {
    const u = new URL(safe);
    if (u.hostname.includes('youtu.be')) {
      const id = u.pathname.replace('/', '').trim();
      return /^[a-zA-Z0-9_-]{11}$/.test(id) ? id : null;
    }
    if (u.hostname.includes('youtube.com') || u.hostname.includes('youtube-nocookie.com')) {
      const v = u.searchParams.get('v');
      if (v && /^[a-zA-Z0-9_-]{11}$/.test(v)) return v;
      const parts = u.pathname.split('/').filter(Boolean);
      const idx = parts.findIndex(p => p === 'embed' || p === 'shorts' || p === 'live');
      if (idx !== -1 && parts[idx + 1] && /^[a-zA-Z0-9_-]{11}$/.test(parts[idx + 1])) {
        return parts[idx + 1];
      }
    }
  } catch { /* ignore */ }
  return null;
}

export function isRootUser(user) {
  if (!user) return false;
  return user.isRootAdmin === true || user.is_root_admin === 1 || user.is_root_admin === true || user.username === 'admin';
}

export function parseArrayField(val) {
  if (Array.isArray(val)) return val.filter(Boolean);
  if (typeof val === 'string') {
    try {
      const parsed = JSON.parse(val || '[]');
      return Array.isArray(parsed) ? parsed.filter(Boolean) : [];
    } catch { return []; }
  }
  return [];
}

/**
 * Formats a clean, concise subline for any member:
 * - Root Admin / Admins: "Admin" (NO class, NO division, NO roll number)
 * - Teachers: Designation or concise subject/class summary
 * - Students: Class • Div • Roll #
 */
export function formatMemberSubline(member) {
  if (!member) return '';
  if (isRootUser(member) || member.role === 'admin') {
    return 'Admin';
  }
  if (member.role === 'teacher') {
    const desig = (member.teacher_designation || member.teacherDesignation || '').trim();
    const subs = parseArrayField(member.assigned_subjects || member.assignedSubjects);
    const clss = parseArrayField(member.assigned_classes || member.assignedClasses);
    if (desig) return desig;
    const subHint = subs.length > 1 ? `${subs[0]} +${subs.length - 1}` : (subs[0] || 'Faculty');
    const clsHint = clss.length > 1 ? `${clss[0]} +${clss.length - 1}` : (clss[0] || member.class_name || member.className || '');
    return [subHint, clsHint].filter(Boolean).join(' • ') || 'Teacher';
  }
  const cls = member.class_name || member.className || '';
  const div = member.division || '';
  const roll = member.roll_number || member.rollNumber || '';
  return [
    cls ? `${cls}${div ? ' (' + div + ')' : ''}` : '',
    roll ? `Roll #${roll}` : ''
  ].filter(Boolean).join(' • ');
}

export function renderRoleBadgeHtml(role, teacherType = null, isRootAdmin = false) {
  if (isRootAdmin) {
    return `<span title="Lead Admin (Student, Teacher & Admin Access)" class="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[10px] font-bold bg-amber-100 text-amber-900 border border-amber-200/80">Admin</span>`;
  }
  if (role === 'admin') {
    return `<span class="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[10px] font-bold bg-rose-100 text-rose-800 border border-rose-200/80">Admin</span>`;
  }
  if (role === 'teacher') {
    const label = teacherType === 'class' ? 'Class Teacher' : 'Teacher';
    return `<span class="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[10px] font-bold bg-[var(--md-primary-container)] text-[var(--md-on-primary-container)]">${label}</span>`;
  }
  return '';
}

export function renderSkeletonCards(count = 3, { grid = false } = {}) {
  return Array.from({ length: count }).map(() => `
    <div class="m3-card p-3.5 sm:p-5 space-y-2.5 ${grid ? '' : 'w-full'}">
      <div class="flex items-center justify-between gap-2">
        <div class="vs-skeleton h-4 w-24 rounded-full"></div>
        <div class="vs-skeleton h-3.5 w-16 rounded-full"></div>
      </div>
      <div class="vs-skeleton h-4 w-3/4 rounded-xl"></div>
      <div class="vs-skeleton h-3 w-full rounded-lg"></div>
      <div class="vs-skeleton h-3 w-2/3 rounded-lg"></div>
    </div>
  `).join('');
}

export function showToast(message, type = 'info') {
  let toastContainer = document.getElementById('toast-container');
  if (!toastContainer) {
    toastContainer = document.createElement('div');
    toastContainer.id = 'toast-container';
    toastContainer.className = 'fixed bottom-[calc(4.25rem+env(safe-area-inset-bottom,0px))] md:bottom-5 right-3 left-3 md:left-auto z-[80] flex flex-col gap-1.5 md:max-w-sm pointer-events-none';
    document.body.appendChild(toastContainer);
  }

  const styles = {
    success: 'bg-slate-900/95 backdrop-blur-md text-white border-emerald-400/35',
    error: 'bg-[#b3261e]/95 backdrop-blur-md text-white border-rose-300/35',
    info: 'bg-slate-900/95 backdrop-blur-md text-white border-sky-400/35',
    warning: 'bg-amber-400/95 backdrop-blur-md text-slate-950 border-amber-500/45',
  };
  const dotColors = {
    success: 'bg-emerald-400',
    error: 'bg-rose-200',
    info: 'bg-sky-400',
    warning: 'bg-amber-950',
  };

  const toast = document.createElement('div');
  toast.className = `${styles[type] || styles.info} border px-3.5 py-2 rounded-2xl shadow-xl shadow-slate-900/20 flex items-center gap-2.5 text-xs font-medium toast-enter pointer-events-auto min-h-[36px]`;

  const dot = document.createElement('span');
  dot.className = `w-2.5 h-2.5 rounded-full shrink-0 ${dotColors[type] || dotColors.info}`;

  const textSpan = document.createElement('span');
  textSpan.className = 'flex-1 leading-snug min-w-0 break-words';
  textSpan.textContent = String(message ?? '');

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.ariaLabel = 'Close notification';
  closeBtn.className = 'opacity-75 hover:opacity-100 text-lg leading-none px-2 py-1 rounded-full shrink-0';
  closeBtn.textContent = '×';
  closeBtn.addEventListener('click', () => toast.remove());

  toast.append(dot, textSpan, closeBtn);
  toastContainer.appendChild(toast);

  setTimeout(() => {
    toast.style.opacity = '0';
    toast.style.transition = 'opacity 0.25s ease';
    setTimeout(() => toast.remove(), 250);
  }, 4000);
}

export function parseUtcDate(dateString) {
  if (!dateString) return null;
  if (dateString instanceof Date) return dateString;
  let str = String(dateString).trim();
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(str)) {
    str = str.replace(' ', 'T') + 'Z';
  } else if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(str) && !str.endsWith('Z') && !/[+-]\d{2}:?\d{2}$/.test(str)) {
    str = str + 'Z';
  }
  const d = new Date(str);
  return isNaN(d.getTime()) ? new Date(dateString) : d;
}

export function formatDate(dateString) {
  const date = parseUtcDate(dateString);
  if (!date || isNaN(date.getTime())) return dateString || '';
  return date.toLocaleDateString(undefined, {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });
}

export function formatDateTime(dateString) {
  const date = parseUtcDate(dateString);
  if (!date || isNaN(date.getTime())) return dateString || '';

  const now = new Date();
  const isToday = date.toDateString() === now.toDateString();

  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  const isYesterday = date.toDateString() === yesterday.toDateString();

  const timeStr = date.toLocaleTimeString(undefined, {
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  });

  if (isToday) return timeStr;
  if (isYesterday) return `Yesterday, ${timeStr}`;
  return `${date.toLocaleDateString(undefined, { day: 'numeric', month: 'short' })}, ${timeStr}`;
}

export function formatFileSize(bytes) {
  if (!bytes || bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
}

export function initIcons() {
  if (window.lucide && typeof window.lucide.createIcons === 'function') {
    window.lucide.createIcons();
  }
}

export function bindModalBackdropAndEsc(modalEl, onClose) {
  if (!modalEl) return;
  modalEl.addEventListener('click', (e) => {
    if (e.target === modalEl) onClose();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !modalEl.classList.contains('hidden')) {
      onClose();
    }
  });
}

// Auto-apply Material You color palette immediately on script load
initM3Theme();

// Purge stale service workers for zero-delay network loads
if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
  navigator.serviceWorker.getRegistrations().then((registrations) => {
    for (const reg of registrations) reg.unregister();
  }).catch(() => {});
}
