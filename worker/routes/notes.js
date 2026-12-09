/**
 * Phase 2 & Phase 7: Academic Notes & Study Material Library
 * - Phase 7: Client-side gzip + AES-256-GCM encrypted binary staging in D1 (d1_pending)
 *   with periodic Cron batch migration to Public GitHub Releases (github_release)
 * - Preserves legacy compressed BLOB & Google Drive link compatibility
 */

import { errorResponse, successResponse, corsHeaders, safeDecodeParam } from '../utils/response.js';
import { compressData, decompressData, toUint8Array, validateHttpUrl, decodeBase64Strict, extensionForMime, buildContentDisposition } from '../utils/compression.js';
import {
  validateEncryptedMetadata,
  assembleNoteChunks,
  storeBinaryChunks,
  deleteGitHubAsset,
  streamGitHubReleaseAsset,
} from '../utils/githubStorage.js';
import { generateId } from '../auth/crypto.js';
import { authenticate } from '../auth/middleware.js';
import { getTeacherAllowedClasses, canTeacherManageClass } from '../utils/teacherScope.js';
import { emitNotification } from '../utils/webPush.js';

function getNotesClassScope(user) {
  if (!user) return { unrestricted: false, classes: [] };
  if (user.role === 'admin') return { unrestricted: true, classes: [] };
  if (user.role === 'teacher') {
    return { unrestricted: false, classes: getTeacherAllowedClasses(user) };
  }
  const cls = String(user.className || '').trim();
  return { unrestricted: false, classes: cls ? [cls] : [] };
}

function canUserAccessNoteClass(user, noteClassName) {
  const scope = getNotesClassScope(user);
  if (scope.unrestricted) return true;
  return scope.classes.includes(String(noteClassName || '').trim());
}

function validateUploadClassScope(user, targetClass) {
  const cleanTarget = String(targetClass || '').trim();
  if (!user) return 'Authentication required';
  if (user.role === 'admin') return null;
  if (user.role === 'teacher') {
    if (!canTeacherManageClass(user, cleanTarget)) {
      return 'Forbidden: Teachers can only publish notes for their assigned classes.';
    }
    return null;
  }
  const studentClass = String(user.className || '').trim();
  if (!studentClass || cleanTarget !== studentClass) {
    return `Forbidden: Students can only upload notes for their own standard (${studentClass || 'unassigned'}).`;
  }
  return null;
}

async function storeNoteChunks(env, noteId, rawBytes) {
  await storeBinaryChunks(env, 'note_files', 'note_id', noteId, rawBytes);
}

export async function handleNotesRoutes(request, env, path, method, ctx = null) {
  // GET /api/notes - Filter and search active approved notes (scoped to user's standard/classes; Admin sees all)
  if (path === '/api/notes' && method === 'GET') {
    const auth = await authenticate(request, env);
    if (auth.error) return auth.error;

    const url = new URL(request.url);
    const search = url.searchParams.get('search') || '';
    const className = (url.searchParams.get('className') || '').trim();
    const subject = url.searchParams.get('subject') || '';
    const sortBy = url.searchParams.get('sort') || 'newest';
    const verifiedOnly = url.searchParams.get('verified') === '1' || url.searchParams.get('verified') === 'true';
    const uploaderId = (url.searchParams.get('uploaderId') || '').trim();

    const scope = getNotesClassScope(auth.user);
    if (!scope.unrestricted && scope.classes.length === 0) {
      return successResponse({ notes: [] });
    }
    if (!scope.unrestricted && className && !scope.classes.includes(className)) {
      return successResponse({ notes: [] });
    }

    let query = `
      SELECT n.id, n.uploader_id, n.title, n.description, n.class_name, n.subject, n.chapter,
             n.note_type, n.drive_url, n.academic_year, n.expires_at, n.r2_key,
             n.file_type, n.file_size, n.moderation_status, n.is_teacher_verified, n.download_count,
             n.is_encrypted, n.storage_state, n.release_asset_url, n.created_at,
             p.full_name as uploader_name, p.role as uploader_role, p.teacher_type as uploader_teacher_type, p.is_root_admin as uploader_is_root_admin
      FROM notes n
      LEFT JOIN profiles p ON n.uploader_id = p.id
      WHERE n.moderation_status = 'approved'
        AND (n.expires_at IS NULL OR datetime(n.expires_at) > datetime('now'))
    `;
    const params = [];

    if (!scope.unrestricted) {
      if (className) {
        query += ` AND n.class_name = ?`;
        params.push(className);
      } else {
        const ph = scope.classes.map(() => '?').join(',');
        query += ` AND n.class_name IN (${ph})`;
        params.push(...scope.classes);
      }
    } else if (className) {
      query += ` AND n.class_name = ?`;
      params.push(className);
    }

    if (search) {
      query += ` AND (n.title LIKE ? OR n.chapter LIKE ? OR n.description LIKE ?)`;
      params.push(`%${search}%`, `%${search}%`, `%${search}%`);
    }
    if (subject) {
      query += ` AND n.subject = ?`;
      params.push(subject);
    }
    if (verifiedOnly) {
      query += ` AND (n.is_teacher_verified = 1 OR p.role IN ('teacher', 'admin'))`;
    }
    if (uploaderId) {
      query += ` AND n.uploader_id = ?`;
      params.push(uploaderId);
    }

    query += sortBy === 'downloads'
      ? ` ORDER BY n.download_count DESC, n.created_at DESC`
      : ` ORDER BY n.created_at DESC`;

    const { results } = await env.DB.prepare(query).bind(...params).all();
    return successResponse({ notes: results || [] });
  }

  // POST /api/notes/upload - Upload study note (Stage 1 D1 staging buffer for encrypted blobs)
  if (path === '/api/notes/upload' && method === 'POST') {
    const auth = await authenticate(request, env);
    if (auth.error) return auth.error;

    try {
      const contentType = request.headers.get('content-type') || '';
      let title, description, className, subject, chapter, noteType, driveUrl;
      let fileBuffer = null, fileType = 'application/pdf', fileName = 'document.pdf', fileSize = 0;
      let isEncrypted = false, encKey = null, encIv = null, originalSize = 0;

      let activeAcademicYear = '2026-2027';
      try {
        const yearRow = await env.DB.prepare(`SELECT value FROM school_settings WHERE key = 'academic_year'`).first();
        if (yearRow?.value) activeAcademicYear = yearRow.value;
      } catch { /* ignore */ }

      if (contentType.includes('multipart/form-data')) {
        const formData = await request.formData();
        title = String(formData.get('title') || '').trim();
        description = String(formData.get('description') || '').trim();
        className = String(formData.get('className') || '').trim();
        subject = String(formData.get('subject') || '').trim();
        chapter = String(formData.get('chapter') || '').trim();
        noteType = String(formData.get('noteType') || 'file').trim();
        driveUrl = String(formData.get('driveUrl') || '').trim();
        const file = formData.get('file');

        isEncrypted = formData.get('isEncrypted') === '1' || formData.get('isEncrypted') === 'true';
        encKey = formData.get('encKey') || null;
        encIv = formData.get('encIv') || null;
        originalSize = Number(formData.get('originalSize') || 0);
        const origName = formData.get('originalName');
        const origType = formData.get('originalType');

        if (!title || !className || !subject) {
          return errorResponse('Title, Class, and Subject are required');
        }

        if (noteType !== 'drive_link') {
          if (!file || typeof file !== 'object' || typeof file.arrayBuffer !== 'function') {
            return errorResponse('File is required for direct upload');
          }
          fileName = (origName && String(origName).trim()) || file.name || 'document.pdf';
          fileType = (origType && String(origType).trim()) || file.type || 'application/pdf';
          fileBuffer = await file.arrayBuffer();
          fileSize = originalSize > 0 ? originalSize : fileBuffer.byteLength;
        }
      } else {
        const body = await request.json();
        title = String(body.title || '').trim();
        description = String(body.description || '').trim();
        className = String(body.className || '').trim();
        subject = String(body.subject || '').trim();
        chapter = String(body.chapter || '').trim();
        noteType = String(body.noteType || (body.driveUrl ? 'drive_link' : 'file')).trim();
        driveUrl = String(body.driveUrl || '').trim();
        fileName = String(body.originalName || body.fileName || 'note.pdf').trim();
        fileType = String(body.originalType || body.fileType || 'application/pdf').trim();
        isEncrypted = body.isEncrypted === true || body.isEncrypted === 1 || body.isEncrypted === '1';
        encKey = body.encKey || null;
        encIv = body.encIv || null;
        originalSize = Number(body.originalSize || 0);

        if (!title || !className || !subject) {
          return errorResponse('Title, Class, and Subject are required');
        }

        if (noteType !== 'drive_link') {
          if (typeof body.fileBase64 === 'string') {
            try {
              fileBuffer = decodeBase64Strict(body.fileBase64);
            } catch {
              return errorResponse('Malformed base64 file payload', 400);
            }
            fileSize = originalSize > 0 ? originalSize : fileBuffer.byteLength;
          } else {
            fileBuffer = new TextEncoder().encode(`VidyaSphere Note: ${title}\nClass: ${className}\nSubject: ${subject}\n\n[Study material content]`);
            fileSize = fileBuffer.byteLength;
          }
        }
      }

      let cleanDriveUrl = null;
      if (noteType === 'drive_link') {
        const urlCheck = validateHttpUrl(driveUrl);
        if (!urlCheck || urlCheck.error) {
          return errorResponse(urlCheck?.error || 'A valid public Google Drive / cloud URL is required');
        }
        cleanDriveUrl = urlCheck.url;
        isEncrypted = false;
        encKey = null;
        encIv = null;
      }

      if (noteType === 'file' && isEncrypted) {
        const keyCheck = validateEncryptedMetadata(encKey, encIv);
        if (keyCheck.error) return errorResponse(keyCheck.error, 400);
        encKey = keyCheck.encKey;
        encIv = keyCheck.encIv;
      } else {
        isEncrypted = false;
        encKey = null;
        encIv = null;
      }

      const scopeErr = validateUploadClassScope(auth.user, className);
      if (scopeErr) return errorResponse(scopeErr, 403);

      // Daily upload limit for direct files: Teachers 20/24h, Students 10/24h
      if (noteType === 'file' && auth.user.role !== 'admin') {
        const dailyLimit = auth.user.role === 'teacher' ? 20 : 10;
        const uploadCountRow = await env.DB.prepare(
          `SELECT COUNT(*) as count FROM notes
           WHERE uploader_id = ? AND note_type = 'file' AND datetime(created_at) >= datetime('now', '-1 day')`
        ).bind(auth.user.id).first();

        if (uploadCountRow && uploadCountRow.count >= dailyLimit) {
          return errorResponse(
            `Daily upload limit reached (${dailyLimit} files / 24 hours). You can still share unlimited Google Drive links.`,
            429
          );
        }
      }

      const rawByteLen = fileBuffer ? fileBuffer.byteLength : 0;
      const maxAllowedRaw = isEncrypted ? (25 * 1024 * 1024 + 65536) : (25 * 1024 * 1024);
      if (fileSize > 25 * 1024 * 1024 || rawByteLen > maxAllowedRaw) {
        return errorResponse('File size exceeds the 25MB limit. Please compress the file or share via a Google Drive link.');
      }

      const noteId = generateId('note', 8);
      const r2Key = noteType === 'drive_link' ? null : `notes/${noteId}_${fileName.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
      const expiresAt = null;
      const isTeacherVerified = (auth.user.role === 'teacher' || auth.user.role === 'admin') ? 1 : 0;
      const storageState = noteType === 'drive_link' ? 'none' : 'd1_pending';

      await env.DB.prepare(
        `INSERT INTO notes (
           id, uploader_id, title, description, class_name, subject, chapter,
           note_type, drive_url, academic_year, expires_at, r2_key,
           file_type, file_size, moderation_status, is_teacher_verified,
           is_encrypted, enc_key, enc_iv, storage_state
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'approved', ?, ?, ?, ?, ?)`
      ).bind(
        noteId,
        auth.user.id,
        title.trim(),
        description.trim(),
        className.trim(),
        subject.trim(),
        chapter.trim(),
        noteType,
        cleanDriveUrl,
        activeAcademicYear,
        expiresAt,
        r2Key,
        fileType,
        fileSize,
        isTeacherVerified,
        isEncrypted ? 1 : 0,
        encKey,
        encIv,
        storageState
      ).run();

      if (fileBuffer && noteType === 'file') {
        try {
          // Phase 7: Client-encrypted blobs are already gzipped + AES-GCM encrypted (0 Worker compression)
          const bytesToStore = isEncrypted
            ? toUint8Array(fileBuffer)
            : new Uint8Array(await compressData(fileBuffer));
          await storeNoteChunks(env, noteId, bytesToStore);
        } catch (err) {
          await env.DB.prepare(`DELETE FROM notes WHERE id = ?`).bind(noteId).run().catch(() => {});
          return errorResponse(`Failed to store note file chunks: ${err.message}`, 500);
        }

        if (env.STORAGE && r2Key && !isEncrypted) {
          try {
            await env.STORAGE.put(r2Key, fileBuffer, {
              httpMetadata: { contentType: fileType },
              customMetadata: { uploaderId: auth.user.id, title: title.trim() },
            });
          } catch { /* ignore optional R2 errors */ }
        }
      }

      await emitNotification(env, ctx, {
        id: `notif_${noteId}`,
        category: 'note',
        title: `New Study Note: ${title.trim()}`,
        body: `${subject.trim()} • ${className.trim()}${chapter ? ' • ' + chapter.trim() : ''}`,
        url: '/dashboard/notes.html',
        targetClass: className.trim(),
        actorId: auth.user.id,
        createdAt: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
      }, { targetClass: className.trim(), excludeUserId: auth.user.id });

      return successResponse({
        id: noteId,
        title,
        noteType,
        driveUrl: cleanDriveUrl,
        academicYear: activeAcademicYear,
        expiresAt,
        isTeacherVerified: isTeacherVerified === 1,
        isEncrypted,
        storageState,
      }, noteType === 'drive_link'
        ? 'Google Drive material linked successfully (Permanent for Academic Year)!'
        : 'Note uploaded to VidyaSphere Cloud (Valid for full Academic Year)!', 201);
    } catch (err) {
      return errorResponse(`Upload error: ${err.message}`, 500);
    }
  }

  // GET /api/notes/:id/access - Model A key retrieval (Authenticated & Standard-Scoped)
  if (path.startsWith('/api/notes/') && path.endsWith('/access') && method === 'GET') {
    const auth = await authenticate(request, env);
    if (auth.error) return auth.error;

    const noteId = safeDecodeParam(path.split('/')[3] || '');
    if (!noteId) return errorResponse('Invalid note ID', 400);
    const note = await env.DB.prepare(
      `SELECT id, title, class_name, note_type, drive_url, r2_key, file_type, file_size, is_encrypted, enc_key, enc_iv, storage_state, release_asset_url
       FROM notes
       WHERE id = ? AND moderation_status = 'approved'
         AND (expires_at IS NULL OR datetime(expires_at) > datetime('now'))`
    ).bind(noteId).first();

    if (!note) return errorResponse('Note not found or expired', 404);
    if (!canUserAccessNoteClass(auth.user, note.class_name)) {
      return errorResponse('Forbidden: Notes are restricted to your assigned standard/class.', 403);
    }

    const ext = extensionForMime(note.file_type, note.r2_key || '');
    const baseTitle = String(note.title || 'note').replace(/[\\/]/g, '_').trim() || 'note';
    const cleanFilename = `${baseTitle.replace(/[^a-zA-Z0-9._-]/g, '_')}.${ext}`;

    return successResponse({
      id: note.id,
      title: note.title,
      fileName: cleanFilename,
      downloadName: `${baseTitle}.${ext}`,
      noteType: note.note_type,
      fileType: note.file_type || 'application/pdf',
      fileSize: note.file_size || 0,
      isEncrypted: note.is_encrypted === 1,
      encKey: note.is_encrypted === 1 ? note.enc_key : null,
      encIv: note.is_encrypted === 1 ? note.enc_iv : null,
      storageState: note.storage_state || 'd1_pending',
      releaseAssetUrl: note.release_asset_url || null,
      driveUrl: note.drive_url || null,
    });
  }

  // GET /api/notes/:id/file - Stream encrypted/compressed file or redirect to Google Drive
  if (path.startsWith('/api/notes/') && path.endsWith('/file') && method === 'GET') {
    const noteId = safeDecodeParam(path.split('/')[3] || '');
    if (!noteId) return errorResponse('Invalid note ID', 400);

    const note = await env.DB.prepare(
      `SELECT * FROM notes
       WHERE id = ? AND moderation_status = 'approved'
         AND (expires_at IS NULL OR datetime(expires_at) > datetime('now'))`
    ).bind(noteId).first();

    if (!note) return errorResponse('Note file not found or expired', 404);

    if (request.headers.get('Authorization')) {
      const auth = await authenticate(request, env);
      if (auth.error) return auth.error;
      if (!canUserAccessNoteClass(auth.user, note.class_name)) {
        return errorResponse('Forbidden: Notes are restricted to your assigned standard/class.', 403);
      }
    } else if (note.is_encrypted === 1) {
      return errorResponse('Authentication required to download this file', 401);
    }

    await env.DB.prepare(`UPDATE notes SET download_count = download_count + 1 WHERE id = ?`).bind(noteId).run();

    if (note.note_type === 'drive_link' && note.drive_url) {
      return Response.redirect(note.drive_url, 302);
    }

    const ext = extensionForMime(note.file_type, note.r2_key || '');
    const rawDownloadName = `${String(note.title || 'note').replace(/[\\/]/g, '_').trim() || 'note'}.${ext}`;
    const reqUrl = new URL(request.url);
    const forceDownload = reqUrl.searchParams.get('download') === '1' ||
      reqUrl.searchParams.get('download') === 'true' ||
      reqUrl.searchParams.get('disposition') === 'attachment';
    const noteDisposition = forceDownload ? 'attachment' : 'inline';
    const rawMime = String(note.file_type || 'application/pdf');
    const safeMime = /^(text\/html|application\/xhtml\+xml)/i.test(rawMime)
      ? 'text/plain; charset=utf-8'
      : rawMime;

    // Phase 7: Encrypted notes serve raw ciphertext (.enc) from GitHub Release or D1 staging
    if (note.is_encrypted === 1) {
      let ghFailedStatus = null;
      if (note.storage_state === 'github_release' && (note.release_asset_url || note.github_asset_id)) {
        try {
          const ghRes = await streamGitHubReleaseAsset(env, note.release_asset_url, note.github_asset_id);
          if (ghRes.ok && ghRes.body) {
            return new Response(ghRes.body, {
              headers: {
                'Content-Type': 'application/octet-stream',
                'Content-Disposition': buildContentDisposition('attachment', rawDownloadName, '.enc'),
                'X-VS-Encrypted': '1',
                'X-VS-Storage-State': 'github_release',
                'Cache-Control': 'public, max-age=86400',
                ...corsHeaders(),
              },
            });
          }
          ghFailedStatus = ghRes.status || 502;
        } catch (ghErr) {
          ghFailedStatus = 502;
          console.error('GitHub Release note stream error:', ghErr);
        }
      }

      const encBytes = await assembleNoteChunks(env, noteId);
      if (encBytes && encBytes.byteLength > 0) {
        return new Response(encBytes, {
          headers: {
            'Content-Type': 'application/octet-stream',
            'Content-Disposition': buildContentDisposition('attachment', rawDownloadName, '.enc'),
            'X-VS-Encrypted': '1',
            'X-VS-Storage-State': note.storage_state || 'd1_pending',
            ...corsHeaders(),
          },
        });
      }

      if (note.storage_state === 'github_release' && ghFailedStatus && ghFailedStatus !== 404) {
        return errorResponse(`Cloud storage temporarily unavailable (${ghFailedStatus})`, 502);
      }
      return errorResponse('Encrypted note binary not found', 404);
    }

    // Notes (unencrypted): serve from GitHub Release (streaming gunzip) or D1 chunks
    let ghUnencFailedStatus = null;
    if (note.storage_state === 'github_release' && (note.release_asset_url || note.github_asset_id)) {
      try {
        const ghRes = await streamGitHubReleaseAsset(env, note.release_asset_url, note.github_asset_id);
        if (ghRes.ok && ghRes.body) {
          const isGzAsset = String(note.release_asset_url || '').toLowerCase().endsWith('.gz');
          if (isGzAsset && typeof DecompressionStream !== 'undefined') {
            return new Response(ghRes.body.pipeThrough(new DecompressionStream('gzip')), {
              headers: {
                'Content-Type': safeMime,
                'Content-Disposition': buildContentDisposition(noteDisposition, rawDownloadName),
                'X-Content-Type-Options': 'nosniff',
                'X-VS-Storage-State': 'github_release',
                ...corsHeaders(),
              },
            });
          }
          const rawBuf = new Uint8Array(await ghRes.arrayBuffer());
          const isGzip = rawBuf.length >= 2 && rawBuf[0] === 0x1f && rawBuf[1] === 0x8b;
          const outputBytes = isGzip ? new Uint8Array(await decompressData(rawBuf)) : rawBuf;
          return new Response(outputBytes, {
            headers: {
              'Content-Type': safeMime,
              'Content-Disposition': buildContentDisposition(noteDisposition, rawDownloadName),
              'X-Content-Type-Options': 'nosniff',
              'X-VS-Storage-State': 'github_release',
              ...corsHeaders(),
            },
          });
        }
        ghUnencFailedStatus = ghRes.status || 502;
      } catch (ghErr) {
        ghUnencFailedStatus = 502;
        console.error('GitHub Release unencrypted note stream error:', ghErr);
      }
    }

    // D1 staging compressed notes
    try {
      const fullBuffer = await assembleNoteChunks(env, noteId);
      if (fullBuffer && fullBuffer.length > 0) {
        const isGzip = fullBuffer.length >= 2 && fullBuffer[0] === 0x1f && fullBuffer[1] === 0x8b;
        const outputBytes = isGzip ? new Uint8Array(await decompressData(fullBuffer)) : fullBuffer;

        return new Response(outputBytes, {
          headers: {
            'Content-Type': safeMime,
            'Content-Disposition': buildContentDisposition(noteDisposition, rawDownloadName),
            'X-Content-Type-Options': 'nosniff',
            ...corsHeaders(),
          },
        });
      }
    } catch (dbErr) {
      console.error('Error reading note chunks from D1:', dbErr);
    }

    if (env.STORAGE && note.r2_key) {
      const object = await env.STORAGE.get(note.r2_key);
      if (object) {
        const headers = new Headers();
        object.writeHttpMetadata(headers);
        headers.set('etag', object.httpEtag);
        headers.set('Content-Disposition', buildContentDisposition(noteDisposition, rawDownloadName));
        Object.entries(corsHeaders()).forEach(([k, v]) => headers.set(k, v));
        return new Response(object.body, { headers });
      }
    }

    if (note.storage_state === 'github_release') {
      const code = (ghUnencFailedStatus && ghUnencFailedStatus !== 404) ? 502 : 404;
      return errorResponse(
        code === 502 ? `Cloud storage temporarily unavailable (${ghUnencFailedStatus})` : 'Note file not found in cloud storage',
        code
      );
    }

    const sampleContent = `VidyaSphere Note: ${note.title}\nClass: ${note.class_name} | Subject: ${note.subject} | Chapter: ${note.chapter}\nDescription: ${note.description}\n\n[End of study document]`;
    return new Response(sampleContent, {
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Disposition': buildContentDisposition(noteDisposition, `${note.title || 'note'}.txt`),
        ...corsHeaders(),
      },
    });
  }

  // PUT / PATCH /api/notes/:id - Edit note metadata (D1 only) or replace attachment (cleans old GitHub asset)
  if (path.startsWith('/api/notes/') && !path.endsWith('/report') && !path.endsWith('/file') && !path.endsWith('/access') && (method === 'PUT' || method === 'PATCH')) {
    const auth = await authenticate(request, env);
    if (auth.error) return auth.error;

    const noteId = safeDecodeParam(path.replace('/api/notes/', '').replace(/\/+$/, '').trim());
    if (!noteId || noteId.includes('/')) return errorResponse('Invalid note ID', 400);

    const existing = await env.DB.prepare(`SELECT * FROM notes WHERE id = ?`).bind(noteId).first();
    if (!existing) return errorResponse('Note not found', 404);
    if (existing.uploader_id !== auth.user.id && auth.user.role !== 'admin') {
      return errorResponse('Forbidden: You can only edit your own notes', 403);
    }

    try {
      const contentType = request.headers.get('content-type') || '';
      let title = existing.title;
      let description = existing.description || '';
      let className = existing.class_name;
      let subject = existing.subject;
      let chapter = existing.chapter || '';
      let noteType = existing.note_type;
      let driveUrl = existing.drive_url || '';
      let fileBuffer = null, fileType = existing.file_type, fileName = 'document.pdf', fileSize = existing.file_size;
      let isEncrypted = existing.is_encrypted === 1, encKey = existing.enc_key, encIv = existing.enc_iv;
      let replacingAttachment = false;

      if (contentType.includes('multipart/form-data')) {
        const formData = await request.formData();
        if (formData.get('title')) title = String(formData.get('title')).trim();
        if (formData.has('description')) description = String(formData.get('description') || '').trim();
        if (formData.get('className')) className = String(formData.get('className')).trim();
        if (formData.get('subject')) subject = String(formData.get('subject')).trim();
        if (formData.has('chapter')) chapter = String(formData.get('chapter') || '').trim();
        if (formData.get('noteType')) noteType = String(formData.get('noteType')).trim();
        if (formData.has('driveUrl')) driveUrl = String(formData.get('driveUrl') || '').trim();

        const file = formData.get('file');
        if (file && typeof file === 'object' && typeof file.arrayBuffer === 'function' && (file.size > 0 || file.name)) {
          replacingAttachment = true;
          isEncrypted = formData.get('isEncrypted') === '1' || formData.get('isEncrypted') === 'true';
          encKey = formData.get('encKey') || null;
          encIv = formData.get('encIv') || null;
          const originalSize = Number(formData.get('originalSize') || 0);
          fileName = String(formData.get('originalName') || file.name || 'document.pdf').trim();
          fileType = String(formData.get('originalType') || file.type || 'application/pdf').trim();
          fileBuffer = await file.arrayBuffer();
          fileSize = originalSize > 0 ? originalSize : fileBuffer.byteLength;
        }
      } else {
        const body = await request.json();
        if (body.title !== undefined) title = String(body.title).trim();
        if (body.description !== undefined) description = String(body.description || '').trim();
        if (body.className !== undefined) className = String(body.className).trim();
        if (body.subject !== undefined) subject = String(body.subject).trim();
        if (body.chapter !== undefined) chapter = String(body.chapter || '').trim();
        if (body.noteType !== undefined) noteType = String(body.noteType).trim();
        if (body.driveUrl !== undefined) driveUrl = String(body.driveUrl || '').trim();

        if (typeof body.fileBase64 === 'string') {
          replacingAttachment = true;
          isEncrypted = body.isEncrypted === true || body.isEncrypted === 1 || body.isEncrypted === '1';
          encKey = body.encKey || null;
          encIv = body.encIv || null;
          const originalSize = Number(body.originalSize || 0);
          fileName = String(body.originalName || body.fileName || 'note.pdf').trim();
          fileType = String(body.originalType || body.fileType || 'application/pdf').trim();
          try {
            fileBuffer = decodeBase64Strict(body.fileBase64);
          } catch {
            return errorResponse('Malformed base64 file payload', 400);
          }
          fileSize = originalSize > 0 ? originalSize : fileBuffer.byteLength;
        }
      }

      if (!title || !className || !subject) {
        return errorResponse('Title, Class, and Subject are required', 400);
      }
      if (noteType !== 'file' && noteType !== 'drive_link') {
        return errorResponse('Invalid noteType (must be file or drive_link)', 400);
      }

      const scopeErr = validateUploadClassScope(auth.user, className);
      if (scopeErr) return errorResponse(scopeErr, 403);

      let cleanDriveUrl = noteType === 'drive_link' ? driveUrl : null;
      if (noteType === 'drive_link') {
        const urlCheck = validateHttpUrl(driveUrl);
        if (!urlCheck || urlCheck.error) {
          return errorResponse(urlCheck?.error || 'A valid public Google Drive / cloud URL is required', 400);
        }
        cleanDriveUrl = urlCheck.url;
      }

      if (replacingAttachment) {
        const rawLen = fileBuffer ? fileBuffer.byteLength : 0;
        const maxRaw = isEncrypted ? (25 * 1024 * 1024 + 65536) : (25 * 1024 * 1024);
        if (fileSize > 25 * 1024 * 1024 || rawLen > maxRaw) {
          return errorResponse('File size exceeds the 25MB limit.', 400);
        }
        if (isEncrypted) {
          const keyCheck = validateEncryptedMetadata(encKey, encIv);
          if (keyCheck.error) return errorResponse(keyCheck.error, 400);
          encKey = keyCheck.encKey;
          encIv = keyCheck.encIv;
        } else {
          encKey = null;
          encIv = null;
        }
      }

      if (noteType === 'file' && existing.note_type !== 'file' && !replacingAttachment) {
        return errorResponse('Please select a PDF or image file when switching from Drive link to Direct File.', 400);
      }

      // Text-only edit updates ONLY D1 (preserves existing GitHub asset & key untouched)
      if (!replacingAttachment && noteType === existing.note_type) {
        await env.DB.prepare(
          `UPDATE notes
           SET title = ?, description = ?, class_name = ?, subject = ?, chapter = ?, drive_url = ?
           WHERE id = ?`
        ).bind(title, description, className, subject, chapter, cleanDriveUrl, noteId).run();

        return successResponse({ id: noteId, title, metadataOnly: true }, 'Note details updated');
      }

      if (noteType === 'drive_link') {
        await env.DB.batch([
          env.DB.prepare(`DELETE FROM note_files WHERE note_id = ?`).bind(noteId),
          env.DB.prepare(
            `UPDATE notes
             SET title = ?, description = ?, class_name = ?, subject = ?, chapter = ?,
                 note_type = 'drive_link', drive_url = ?, r2_key = NULL, expires_at = NULL,
                 is_encrypted = 0, enc_key = NULL, enc_iv = NULL,
                 storage_state = 'none', github_asset_id = NULL, release_asset_url = NULL, github_release_tag = NULL
             WHERE id = ?`
          ).bind(title, description, className, subject, chapter, cleanDriveUrl, noteId),
        ]);
        if (existing.github_asset_id) {
          await deleteGitHubAsset(env, existing.github_asset_id);
        }
        if (env.STORAGE && existing.r2_key) {
          try { await env.STORAGE.delete(existing.r2_key); } catch { /* ignore */ }
        }
        return successResponse({ id: noteId, title, storageState: 'none' }, 'Note switched to Drive link');
      }

      // Store replacement file into D1 staging buffer (Stage 1) BEFORE removing old cloud asset
      const bytesToStore = isEncrypted
        ? toUint8Array(fileBuffer)
        : new Uint8Array(await compressData(fileBuffer));

      const nextR2Key = `notes/${noteId}_${fileName.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
      await env.DB.prepare(`DELETE FROM note_files WHERE note_id = ?`).bind(noteId).run();
      await storeNoteChunks(env, noteId, bytesToStore);

      await env.DB.prepare(
        `UPDATE notes
         SET title = ?, description = ?, class_name = ?, subject = ?, chapter = ?,
             note_type = 'file', drive_url = NULL, r2_key = ?, file_type = ?, file_size = ?,
             is_encrypted = ?, enc_key = ?, enc_iv = ?,
             storage_state = 'd1_pending', github_asset_id = NULL, release_asset_url = NULL, github_release_tag = NULL
         WHERE id = ?`
      ).bind(
        title, description, className, subject, chapter,
        nextR2Key, fileType, fileSize, isEncrypted ? 1 : 0, encKey, encIv, noteId
      ).run();

      if (existing.github_asset_id) {
        await deleteGitHubAsset(env, existing.github_asset_id);
      }
      if (env.STORAGE && existing.r2_key && existing.r2_key !== nextR2Key) {
        try { await env.STORAGE.delete(existing.r2_key); } catch { /* ignore */ }
      }
      if (env.STORAGE && nextR2Key && !isEncrypted) {
        try {
          await env.STORAGE.put(nextR2Key, fileBuffer, {
            httpMetadata: { contentType: fileType },
            customMetadata: { uploaderId: auth.user.id, title },
          });
        } catch { /* ignore */ }
      }

      return successResponse({
        id: noteId,
        title,
        isEncrypted,
        storageState: 'd1_pending',
        oldGithubAssetDeleted: Boolean(existing.github_asset_id),
      }, 'Note attachment replaced cleanly');
    } catch (err) {
      return errorResponse(`Update error: ${err.message}`, 500);
    }
  }

  // DELETE /api/notes/:id - Delete note (uploader or admin) + cleanup GitHub Release asset
  if (path.startsWith('/api/notes/') && !path.endsWith('/report') && !path.endsWith('/file') && !path.endsWith('/access') && method === 'DELETE') {
    const auth = await authenticate(request, env);
    if (auth.error) return auth.error;

    const noteId = safeDecodeParam(path.replace('/api/notes/', '').replace(/\/+$/, '').trim());
    if (!noteId || noteId.includes('/')) return errorResponse('Invalid note ID', 400);
    const note = await env.DB.prepare(`SELECT * FROM notes WHERE id = ?`).bind(noteId).first();

    if (!note) return errorResponse('Note not found', 404);
    if (note.uploader_id !== auth.user.id && auth.user.role !== 'admin') {
      return errorResponse('Forbidden: You can only delete your own notes', 403);
    }

    if (note.github_asset_id) {
      await deleteGitHubAsset(env, note.github_asset_id);
    }

    if (env.STORAGE && note.r2_key) {
      try { await env.STORAGE.delete(note.r2_key); } catch { /* ignore */ }
    }

    await env.DB.batch([
      env.DB.prepare(`DELETE FROM note_reports WHERE note_id = ?`).bind(noteId),
      env.DB.prepare(`DELETE FROM note_files WHERE note_id = ?`).bind(noteId),
      env.DB.prepare(`DELETE FROM notes WHERE id = ?`).bind(noteId)
    ]);

    return successResponse({}, 'Note deleted successfully');
  }

  // POST /api/notes/:id/report - Student reporting
  if (path.startsWith('/api/notes/') && path.endsWith('/report') && method === 'POST') {
    const auth = await authenticate(request, env);
    if (auth.error) return auth.error;

    const noteId = safeDecodeParam(path.split('/')[3] || '');
    if (!noteId) return errorResponse('Invalid note ID', 400);

    try {
      const body = await request.json();
      const { reason } = body;
      if (!reason || !String(reason).trim()) return errorResponse('Report reason is required');

      const noteExists = await env.DB.prepare(`SELECT id FROM notes WHERE id = ?`).bind(noteId).first();
      if (!noteExists) return errorResponse('Note not found', 404);

      const reportId = generateId('rep', 8);
      await env.DB.prepare(
        `INSERT INTO note_reports (id, note_id, reporter_id, reason) VALUES (?, ?, ?, ?)`
      ).bind(reportId, noteId, auth.user.id, String(reason).trim()).run();

      return successResponse({}, 'Report submitted. School moderators will review it.');
    } catch (err) {
      return errorResponse(`Report error: ${err.message}`, 500);
    }
  }

  return errorResponse('Notes route not found', 404);
}
