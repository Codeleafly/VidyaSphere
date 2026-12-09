/**
 * Teacher Studio: Chapter-Wise Lessons & Verified Notes Module
 */

import { apiRequest } from '/js/api.js';
import { getToken } from '/js/auth.js';
import { fetchNoteBlob, openBlobPreview, triggerBlobDownload } from '/js/crypto.js';
import { escapeHtml, safeUrl, formatDate, formatFileSize, initIcons, showToast, bindModalBackdropAndEsc } from '/js/ui.js';

let lessonsCache = [];
let teacherNotesCache = [];
let editingNoteOrigType = null;
let onRefreshOverview = () => {};
let teacherUser = null;

function ensureSelectOption(selectEl, val) {
  if (!selectEl || !val) return;
  if (!Array.from(selectEl.options).some(o => o.value === val)) {
    const opt = document.createElement('option');
    opt.value = val;
    opt.textContent = val;
    selectEl.appendChild(opt);
  }
  selectEl.value = val;
}

export function openLessonModal(lesson = null) {
  const modal = document.getElementById('lesson-modal');
  document.getElementById('les-id').value = lesson?.id || '';
  document.getElementById('les-title').value = lesson?.title || '';
  ensureSelectOption(document.getElementById('les-class'), lesson?.class_name);
  ensureSelectOption(document.getElementById('les-subject'), lesson?.subject);
  document.getElementById('les-chapter').value = lesson?.chapter || '';
  document.getElementById('les-video').value = lesson?.video_url || '';
  document.getElementById('les-resource').value = lesson?.resource_url || '';
  document.getElementById('les-summary').value = lesson?.summary || '';
  document.getElementById('lesson-modal-title').textContent = lesson ? 'Edit Chapter Lesson' : 'Publish Chapter Lesson';
  modal.classList.remove('hidden');
  modal.classList.add('flex');
}

function closeLessonModal() {
  const modal = document.getElementById('lesson-modal');
  modal.classList.add('hidden');
  modal.classList.remove('flex');
}

function setTeacherNoteMode(isDrive) {
  const driveCard = document.getElementById('tn-card-drive');
  const fileCard = document.getElementById('tn-card-file');
  document.getElementById('tn-drive-wrap')?.classList.toggle('hidden', !isDrive);
  document.getElementById('tn-file-wrap')?.classList.toggle('hidden', isDrive);
  if (driveCard) driveCard.className = `cursor-pointer ${isDrive ? 'border-2 border-[var(--md-primary)] bg-[var(--md-surface-container)]' : 'border border-[var(--md-outline)] bg-white'} p-2.5 rounded-2xl flex items-center gap-2 transition`;
  if (fileCard) fileCard.className = `cursor-pointer ${!isDrive ? 'border-2 border-[var(--md-primary)] bg-[var(--md-surface-container)]' : 'border border-[var(--md-outline)] bg-white'} p-2.5 rounded-2xl flex items-center gap-2 transition`;
  const r = document.querySelector(`input[name="tn-mode"][value="${isDrive ? 'drive_link' : 'file'}"]`);
  if (r) r.checked = true;
}

function openTeacherNoteModal(note = null) {
  const modal = document.getElementById('t-note-modal');
  editingNoteOrigType = note ? (note.note_type || 'drive_link') : null;
  document.getElementById('tn-edit-id').value = note?.id || '';
  document.getElementById('tn-title').value = note?.title || '';
  ensureSelectOption(document.getElementById('tn-class'), note?.class_name);
  ensureSelectOption(document.getElementById('tn-subject'), note?.subject);
  document.getElementById('tn-chapter').value = note?.chapter || '';
  document.getElementById('tn-desc').value = note?.description || '';
  document.getElementById('tn-drive').value = note?.drive_url || '';
  const fileEl = document.getElementById('tn-file');
  if (fileEl) fileEl.value = '';
  document.getElementById('tn-file-edit-hint')?.classList.toggle('hidden', editingNoteOrigType !== 'file');
  setTeacherNoteMode(!note || note.note_type === 'drive_link');
  document.getElementById('t-note-modal-title').textContent = note ? 'Edit Verified Note' : 'Upload Verified Note';
  document.getElementById('tn-submit-btn').textContent = note ? 'Save Changes' : 'Publish Verified Note';
  modal.classList.remove('hidden');
  modal.classList.add('flex');
}

function closeNoteModal() {
  const modal = document.getElementById('t-note-modal');
  modal.classList.add('hidden');
  modal.classList.remove('flex');
  editingNoteOrigType = null;
  document.getElementById('tn-edit-id').value = '';
  document.getElementById('tn-file-edit-hint')?.classList.add('hidden');
}

export async function loadTeacherLessons(user) {
  teacherUser = user;
  const listEl = document.getElementById('teacher-lessons-list');
  try {
    const res = await apiRequest(`/lessons?teacherId=${encodeURIComponent(user.id)}`);
    lessonsCache = res.lessons || [];
    if (lessonsCache.length === 0) {
      listEl.innerHTML = `<div class="col-span-full m3-card p-8 text-center text-xs text-slate-400">No lessons published yet. Tap "Add Lesson" to share YouTube classes or Drive PDFs.</div>`;
      return;
    }

    listEl.innerHTML = lessonsCache.map(les => {
      const videoHref = safeUrl(les.video_url);
      const resHref = safeUrl(les.resource_url);
      return `
        <article class="m3-card p-4 space-y-2.5 flex flex-col justify-between">
          <div class="space-y-1.5">
            <div class="flex items-center justify-between gap-2 flex-wrap">
              <div class="flex items-center gap-1.5">
                <span class="px-2.5 py-0.5 rounded-full text-[10px] font-bold bg-[var(--md-primary-container)] text-[var(--md-on-primary-container)]">${escapeHtml(les.class_name)}</span>
                <span class="px-2.5 py-0.5 rounded-full text-[10px] font-bold bg-slate-100 text-slate-700">${escapeHtml(les.subject)}</span>
              </div>
              <span class="text-[10px] text-slate-400 tabular-nums">${escapeHtml(formatDate(les.created_at))}</span>
            </div>
            <h4 class="font-extrabold text-sm">${escapeHtml(les.title)}</h4>
            ${les.chapter ? `<p class="text-[11px] font-semibold text-[var(--md-primary)]">${escapeHtml(les.chapter)}</p>` : ''}
            ${les.summary ? `<p class="text-xs text-[var(--md-on-surface-variant)] line-clamp-2">${escapeHtml(les.summary)}</p>` : ''}
          </div>
          <div class="pt-2.5 border-t border-slate-100 flex items-center justify-between gap-2">
            <div class="flex items-center gap-2 text-[11px] font-bold">
              ${videoHref ? `<a href="${escapeHtml(videoHref)}" target="_blank" rel="noopener noreferrer" class="text-rose-600 hover:underline flex items-center gap-1"><i data-lucide="youtube" class="w-3.5 h-3.5"></i> Video</a>` : ''}
              ${resHref ? `<a href="${escapeHtml(resHref)}" target="_blank" rel="noopener noreferrer" class="text-emerald-700 hover:underline flex items-center gap-1"><i data-lucide="file-text" class="w-3.5 h-3.5"></i> PDF</a>` : ''}
            </div>
            <div class="flex items-center gap-1.5">
              <button class="edit-les-btn min-h-[28px] px-2.5 py-0.5 rounded-full bg-slate-100 hover:bg-slate-200 text-[11px] font-bold" data-id="${escapeHtml(les.id)}">Edit</button>
              <button class="del-les-btn min-h-[28px] px-2.5 py-0.5 rounded-full bg-rose-50 hover:bg-rose-100 text-rose-700 text-[11px] font-bold" data-id="${escapeHtml(les.id)}">Delete</button>
            </div>
          </div>
        </article>
      `;
    }).join('');

    initIcons();
    listEl.querySelectorAll('.edit-les-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const les = lessonsCache.find(l => l.id === btn.dataset.id);
        if (les) openLessonModal(les);
      });
    });
    listEl.querySelectorAll('.del-les-btn').forEach(btn => {
      btn.addEventListener('click', async () => {
        if (!confirm('Delete this lesson?')) return;
        try {
          await apiRequest(`/lessons/${encodeURIComponent(btn.dataset.id)}`, { method: 'DELETE' });
          showToast('Lesson deleted', 'info');
          loadTeacherLessons(teacherUser);
          onRefreshOverview();
        } catch (err) {
          showToast(err.message, 'error');
        }
      });
    });
  } catch (err) {
    listEl.innerHTML = `<div class="col-span-full m3-card p-4 text-rose-600 text-xs">${escapeHtml(err.message)}</div>`;
  }
}

export async function loadTeacherNotes(user) {
  teacherUser = user;
  const listEl = document.getElementById('teacher-notes-list');
  if (!listEl) return;
  try {
    const res = await apiRequest(`/notes?uploaderId=${encodeURIComponent(user.id)}`);
    const notes = res.notes || [];
    teacherNotesCache = notes;
    if (notes.length === 0) {
      listEl.innerHTML = `<div class="col-span-full m3-card p-6 text-center text-xs text-slate-400">No verified notes uploaded yet.</div>`;
      return;
    }

    listEl.innerHTML = notes.map(n => {
      const isDrive = n.note_type === 'drive_link';
      const driveHref = safeUrl(n.drive_url);
      return `
        <article class="m3-card p-4 space-y-2 flex flex-col justify-between">
          <div class="space-y-1">
            <div class="flex items-center justify-between gap-2 flex-wrap">
              <span class="px-2.5 py-0.5 rounded-full text-[10px] font-bold bg-[var(--md-primary-container)] text-[var(--md-on-primary-container)]">${escapeHtml(n.class_name)} • ${escapeHtml(n.subject)}</span>
              <span class="text-[10px] font-bold text-slate-500 tabular-nums">${isDrive ? 'Drive' : formatFileSize(n.file_size)} • ${n.download_count} views</span>
            </div>
            <h4 class="font-extrabold text-sm">${escapeHtml(n.title)}</h4>
            ${n.chapter ? `<p class="text-[11px] font-semibold text-[var(--md-primary)]">${escapeHtml(n.chapter)}</p>` : ''}
            ${n.description ? `<p class="text-xs text-[var(--md-on-surface-variant)] line-clamp-2">${escapeHtml(n.description)}</p>` : ''}
          </div>
          <div class="pt-2.5 border-t border-[var(--md-outline)] flex items-center justify-between text-[11px] gap-2 flex-wrap">
            ${isDrive && driveHref
              ? `<a href="${escapeHtml(driveHref)}" target="_blank" rel="noopener noreferrer" class="font-bold text-emerald-700 hover:underline py-1">Open Drive</a>`
              : `<div class="flex items-center gap-1.5">
                   <button type="button" class="preview-tnote-btn min-h-[28px] px-2.5 py-0.5 rounded-full bg-[var(--md-secondary-container)] text-[var(--md-on-secondary-container)] font-bold" data-id="${escapeHtml(n.id)}" data-title="${escapeHtml(n.title)}" data-file-type="${escapeHtml(n.file_type || 'application/pdf')}" data-encrypted="${n.is_encrypted === 1 ? '1' : '0'}">Preview</button>
                   <button type="button" class="download-tnote-btn min-h-[28px] px-2.5 py-0.5 rounded-full bg-[var(--md-primary-container)] text-[var(--md-on-primary-container)] font-bold" data-id="${escapeHtml(n.id)}" data-title="${escapeHtml(n.title)}" data-file-type="${escapeHtml(n.file_type || 'application/pdf')}" data-encrypted="${n.is_encrypted === 1 ? '1' : '0'}">Download</button>
                 </div>`}
            <div class="flex items-center gap-1.5">
              <button type="button" class="edit-tnote-btn min-h-[28px] px-2.5 py-0.5 rounded-full bg-slate-100 hover:bg-slate-200 font-bold" data-id="${escapeHtml(n.id)}">Edit</button>
              <button type="button" class="del-tnote-btn min-h-[28px] px-2.5 py-0.5 rounded-full bg-rose-50 hover:bg-rose-100 text-rose-700 font-bold" data-id="${escapeHtml(n.id)}">Delete</button>
            </div>
          </div>
        </article>
      `;
    }).join('');

    listEl.querySelectorAll('.edit-tnote-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const note = teacherNotesCache.find(item => item.id === btn.dataset.id);
        if (note) openTeacherNoteModal(note);
      });
    });

    listEl.querySelectorAll('.preview-tnote-btn').forEach(btn => {
      btn.addEventListener('click', async () => {
        if (btn.disabled) return;
        const origText = btn.textContent;
        const previewWin = window.open('about:blank', '_blank');
        try { if (previewWin) previewWin.opener = null; } catch { /* ignore */ }
        try {
          btn.disabled = true;
          btn.textContent = 'Opening...';
          const { blob, fileName } = await fetchNoteBlob({
            noteId: btn.dataset.id,
            token: getToken(),
            isEncrypted: btn.dataset.encrypted === '1',
            fallbackTitle: btn.dataset.title || 'note',
            fallbackType: btn.dataset.fileType || 'application/pdf',
            download: false,
          });
          await openBlobPreview(blob, {
            title: btn.dataset.title || 'Study Note',
            fileName,
            mimeType: blob.type || btn.dataset.fileType || 'application/pdf',
            previewWin,
          });
        } catch (err) {
          try { if (previewWin && !previewWin.closed) previewWin.close(); } catch { /* ignore */ }
          showToast(err.message || 'Preview failed', 'error');
        } finally {
          btn.disabled = false;
          btn.textContent = origText;
        }
      });
    });

    listEl.querySelectorAll('.download-tnote-btn').forEach(btn => {
      btn.addEventListener('click', async () => {
        if (btn.disabled) return;
        const origText = btn.textContent;
        try {
          btn.disabled = true;
          btn.textContent = 'Downloading...';
          const { blob, fileName } = await fetchNoteBlob({
            noteId: btn.dataset.id,
            token: getToken(),
            isEncrypted: btn.dataset.encrypted === '1',
            fallbackTitle: btn.dataset.title || 'note',
            fallbackType: btn.dataset.fileType || 'application/pdf',
            download: true,
          });
          triggerBlobDownload(blob, fileName);
          showToast('Note downloaded!', 'success');
        } catch (err) {
          showToast(err.message || 'Download failed', 'error');
        } finally {
          btn.disabled = false;
          btn.textContent = origText;
        }
      });
    });

    listEl.querySelectorAll('.del-tnote-btn').forEach(btn => {
      btn.addEventListener('click', async () => {
        if (!confirm('Delete this note permanently?')) return;
        try {
          await apiRequest(`/notes/${encodeURIComponent(btn.dataset.id)}`, { method: 'DELETE' });
          showToast('Note deleted', 'info');
          loadTeacherNotes(teacherUser);
          onRefreshOverview();
        } catch (err) {
          showToast(err.message, 'error');
        }
      });
    });
  } catch (err) {
    listEl.innerHTML = `<div class="col-span-full m3-card p-4 text-rose-600 text-xs">${escapeHtml(err.message)}</div>`;
  }
}

export function initLessonsModule(user, refreshFn) {
  teacherUser = user;
  onRefreshOverview = refreshFn || (() => {});

  const lessonModal = document.getElementById('lesson-modal');
  const noteModal = document.getElementById('t-note-modal');
  document.getElementById('open-lesson-modal-btn')?.addEventListener('click', () => openLessonModal());
  document.getElementById('close-lesson-modal')?.addEventListener('click', closeLessonModal);
  bindModalBackdropAndEsc(lessonModal, closeLessonModal);

  document.getElementById('open-teacher-note-modal-btn')?.addEventListener('click', () => openTeacherNoteModal());
  document.getElementById('close-t-note-modal')?.addEventListener('click', closeNoteModal);
  bindModalBackdropAndEsc(noteModal, closeNoteModal);

  document.querySelectorAll('input[name="tn-mode"]').forEach(r => {
    r.addEventListener('change', (e) => setTeacherNoteMode(e.target.value === 'drive_link'));
  });

  document.getElementById('lesson-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const id = document.getElementById('les-id').value.trim();
    const payload = {
      title: document.getElementById('les-title').value.trim(),
      className: document.getElementById('les-class').value,
      subject: document.getElementById('les-subject').value,
      chapter: document.getElementById('les-chapter').value.trim(),
      videoUrl: document.getElementById('les-video').value.trim(),
      resourceUrl: document.getElementById('les-resource').value.trim(),
      summary: document.getElementById('les-summary').value.trim(),
    };
    try {
      if (id) {
        await apiRequest(`/lessons/${encodeURIComponent(id)}`, { method: 'PUT', body: payload });
        showToast('Lesson updated!', 'success');
      } else {
        await apiRequest('/lessons', { method: 'POST', body: payload });
        showToast('Chapter lesson published!', 'success');
      }
      closeLessonModal();
      loadTeacherLessons(teacherUser);
      onRefreshOverview();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  document.getElementById('t-note-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const editId = document.getElementById('tn-edit-id').value.trim();
    const mode = document.querySelector('input[name="tn-mode"]:checked')?.value || 'drive_link';
    const title = document.getElementById('tn-title').value.trim();
    const className = document.getElementById('tn-class').value;
    const subject = document.getElementById('tn-subject').value;
    const chapter = document.getElementById('tn-chapter')?.value.trim() || '';
    const description = document.getElementById('tn-desc')?.value.trim() || '';
    const endpoint = editId ? `/notes/${encodeURIComponent(editId)}` : '/notes/upload';
    const method = editId ? 'PUT' : 'POST';

    try {
      if (mode === 'file') {
        const file = document.getElementById('tn-file').files[0];
        const needsFile = !editId || editingNoteOrigType === 'drive_link';
        if (needsFile && !file) { showToast('Select a file first', 'warning'); return; }
        if (file && file.size > 25 * 1024 * 1024) { showToast('File exceeds 25MB limit', 'warning'); return; }
        if (file) {
          const fd = new FormData();
          fd.append('title', title);
          fd.append('className', className);
          fd.append('subject', subject);
          fd.append('chapter', chapter);
          fd.append('description', description);
          fd.append('noteType', 'file');
          fd.append('file', file);
          await apiRequest(endpoint, { method, body: fd });
        } else {
          await apiRequest(endpoint, {
            method,
            body: { title, className, subject, chapter, description, noteType: 'file' }
          });
        }
      } else {
        await apiRequest(endpoint, {
          method,
          body: {
            title,
            className,
            subject,
            chapter,
            description,
            noteType: 'drive_link',
            driveUrl: document.getElementById('tn-drive').value.trim(),
          }
        });
      }
      showToast(editId ? 'Verified Note updated!' : 'Verified Note published!', 'success');
      e.target.reset();
      closeNoteModal();
      loadTeacherNotes(teacherUser);
      onRefreshOverview();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });
}
