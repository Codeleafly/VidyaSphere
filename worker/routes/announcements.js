/**
 * Announcements / Official School Notice Board
 * - 30-day auto-expiry enforced in queries and cron
 * - Lead & Secondary Admins can post/delete any notice
 * - Teachers can post/delete notices scoped strictly to classes they teach/manage
 */

import { errorResponse, successResponse, safeDecodeParam } from '../utils/response.js';
import { generateId } from '../auth/crypto.js';
import { authenticate } from '../auth/middleware.js';
import { canTeacherManageClass } from '../utils/teacherScope.js';
import { emitNotification } from '../utils/webPush.js';

const THIRTY_DAYS_MS = 30 * 24 * 3600 * 1000;

export async function handleAnnouncementRoutes(request, env, path, method, ctx = null) {
  // GET /api/announcements - Fetch active (non-expired) school notices
  if (path === '/api/announcements' && method === 'GET') {
    const url = new URL(request.url);
    const targetClass = url.searchParams.get('class');

    let query = `
      SELECT a.*,
             strftime('%Y-%m-%dT%H:%M:%SZ', a.created_at) as created_at,
             COALESCE(strftime('%Y-%m-%dT%H:%M:%SZ', a.expires_at), strftime('%Y-%m-%dT%H:%M:%SZ', datetime(a.created_at, '+30 days'))) as expires_at,
             p.full_name as author_name,
             p.role as author_role,
             p.teacher_type as author_teacher_type,
             p.is_root_admin as author_is_root_admin
      FROM announcements a
      LEFT JOIN profiles p ON a.author_id = p.id
      WHERE ((a.expires_at IS NOT NULL AND datetime(a.expires_at) > datetime('now'))
             OR (a.expires_at IS NULL AND datetime(a.created_at) >= datetime('now', '-30 days')))
    `;
    const params = [];

    if (targetClass) {
      query += ` AND (a.target_class = 'all' OR a.target_class = ?)`;
      params.push(targetClass);
    }

    query += ` ORDER BY a.is_pinned DESC, a.created_at DESC LIMIT 50`;

    const { results } = await env.DB.prepare(query).bind(...params).all();
    return successResponse({ announcements: results || [] });
  }

  // POST /api/admin/announcements - Create new announcement (Admins or Scoped Teachers)
  if (path === '/api/admin/announcements' && method === 'POST') {
    const auth = await authenticate(request, env, ['admin', 'teacher']);
    if (auth.error) return auth.error;

    try {
      const body = await request.json();
      const { title, content, priority = 'general', targetClass = 'all', isPinned = false } = body;

      if (!title || !content) {
        return errorResponse('Announcement title and content are required');
      }

      if (auth.user.role === 'teacher' && !canTeacherManageClass(auth.user, targetClass)) {
        return errorResponse(`Forbidden: Teachers can only publish notices for their assigned classes (not "${targetClass}").`, 403);
      }

      const id = generateId('ann', 8);
      const expiresAt = new Date(Date.now() + THIRTY_DAYS_MS).toISOString();

      await env.DB.batch([
        env.DB.prepare(
          `INSERT INTO announcements (id, title, content, priority, target_class, author_id, is_pinned, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        ).bind(id, title.trim(), content.trim(), priority, targetClass, auth.user.id, isPinned ? 1 : 0, expiresAt),
        env.DB.prepare(
          `INSERT INTO audit_logs (id, action, actor_id, details)
           VALUES (?, 'ANNOUNCEMENT_CREATED', ?, ?)`
        ).bind(generateId('log', 8), auth.user.id, `Published notice "${title.trim()}" for ${targetClass} (auto-expires ${expiresAt})`),
      ]);

      await emitNotification(env, ctx, {
        id: `notif_${id}`,
        category: 'announcement',
        title: `New Notice: ${title.trim()}`,
        body: content.trim().slice(0, 120),
        url: '/dashboard/index.html',
        targetClass,
        actorId: auth.user.id,
        createdAt: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
      }, { targetClass, excludeUserId: auth.user.id });

      return successResponse({ id, expiresAt }, 'Announcement published (auto-deletes after 30 days)', 201);
    } catch (err) {
      return errorResponse(`Announcement creation error: ${err.message}`, 500);
    }
  }

  // PUT / PATCH /api/admin/announcements/:id - Edit existing announcement (Admins or Scoped Teachers)
  if (path.startsWith('/api/admin/announcements/') && (method === 'PUT' || method === 'PATCH')) {
    const auth = await authenticate(request, env, ['admin', 'teacher']);
    if (auth.error) return auth.error;

    const id = safeDecodeParam(path.replace('/api/admin/announcements/', '').replace(/\/+$/, '').trim());
    if (!id || id.includes('/')) return errorResponse('Announcement ID is required', 400);

    const existing = await env.DB.prepare(
      `SELECT a.*, p.role as author_role
       FROM announcements a
       LEFT JOIN profiles p ON a.author_id = p.id
       WHERE a.id = ?`
    ).bind(id).first();
    if (!existing) return errorResponse('Announcement not found', 404);

    if (auth.user.role === 'teacher') {
      if (!canTeacherManageClass(auth.user, existing.target_class)) {
        return errorResponse('Forbidden: Teachers can only edit notices in classes they teach or manage.', 403);
      }
      if (existing.author_role === 'admin' && existing.author_id !== auth.user.id) {
        return errorResponse('Forbidden: Teachers cannot edit official Administrator notices.', 403);
      }
    }

    try {
      const body = await request.json();
      const nextTitle = String(body.title !== undefined ? body.title : existing.title).trim();
      const nextContent = String(body.content !== undefined ? body.content : existing.content).trim();
      const nextPriority = String(body.priority !== undefined ? body.priority : existing.priority).trim();
      const nextTargetClass = String(body.targetClass !== undefined ? body.targetClass : existing.target_class).trim();
      const nextPinned = body.isPinned !== undefined ? (body.isPinned ? 1 : 0) : existing.is_pinned;

      if (!nextTitle || !nextContent) {
        return errorResponse('Announcement title and content are required', 400);
      }
      if (!['general', 'urgent', 'exam', 'holiday'].includes(nextPriority)) {
        return errorResponse('Invalid priority value', 400);
      }
      if (auth.user.role === 'teacher' && !canTeacherManageClass(auth.user, nextTargetClass)) {
        return errorResponse(`Forbidden: Teachers can only publish notices for their assigned classes (not "${nextTargetClass}").`, 403);
      }

      await env.DB.batch([
        env.DB.prepare(
          `UPDATE announcements
           SET title = ?, content = ?, priority = ?, target_class = ?, is_pinned = ?
           WHERE id = ?`
        ).bind(nextTitle, nextContent, nextPriority, nextTargetClass, nextPinned, id),
        env.DB.prepare(
          `INSERT INTO audit_logs (id, action, actor_id, details)
           VALUES (?, 'ANNOUNCEMENT_UPDATED', ?, ?)`
        ).bind(generateId('log', 8), auth.user.id, `Updated notice "${nextTitle}" (${id}) for ${nextTargetClass}`),
      ]);

      return successResponse({ id, title: nextTitle, targetClass: nextTargetClass }, 'Announcement updated successfully');
    } catch (err) {
      return errorResponse(`Announcement update error: ${err.message}`, 500);
    }
  }

  // DELETE /api/admin/announcements/:id - Admins (any) or Teachers (scoped to their taught classes & non-admin notices)
  if (path.startsWith('/api/admin/announcements/') && method === 'DELETE') {
    const auth = await authenticate(request, env, ['admin', 'teacher']);
    if (auth.error) return auth.error;

    const id = path.replace('/api/admin/announcements/', '').trim();
    if (!id) return errorResponse('Announcement ID is required', 400);

    const existing = await env.DB.prepare(
      `SELECT a.id, a.title, a.target_class, a.author_id, p.role as author_role
       FROM announcements a
       LEFT JOIN profiles p ON a.author_id = p.id
       WHERE a.id = ?`
    ).bind(id).first();
    if (!existing) return errorResponse('Announcement not found', 404);

    if (auth.user.role === 'teacher') {
      if (!canTeacherManageClass(auth.user, existing.target_class)) {
        return errorResponse('Forbidden: Teachers can only delete notices in classes they teach or manage.', 403);
      }
      if (existing.author_role === 'admin' && existing.author_id !== auth.user.id) {
        return errorResponse('Forbidden: Teachers cannot delete official Administrator notices.', 403);
      }
    }

    await env.DB.batch([
      env.DB.prepare(`DELETE FROM announcements WHERE id = ?`).bind(id),
      env.DB.prepare(
        `INSERT INTO audit_logs (id, action, actor_id, details)
         VALUES (?, 'ANNOUNCEMENT_DELETED', ?, ?)`
      ).bind(generateId('log', 8), auth.user.id, `Deleted notice "${existing.title}" (${id})`),
    ]);

    return successResponse({ id }, 'Announcement deleted successfully');
  }

  return errorResponse('Announcement route not found', 404);
}
