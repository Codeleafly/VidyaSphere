/**
 * Realtime Notification Feed Route
 * Aggregates recent class-scoped and role-scoped academic & chat events
 * with zero extra D1 tables or D1 writes.
 */

import { errorResponse, successResponse } from '../utils/response.js';
import { authenticate } from '../auth/middleware.js';
import { generateId } from '../auth/crypto.js';
import { getTeacherAllowedClasses, normalizeClassChannel } from '../utils/teacherScope.js';
import {
  base64UrlDecode,
  ensurePushSubscriptionsTable,
  getOrCreateVapidConfig,
  sendWebPushToSubscription,
} from '../utils/webPush.js';

const PUSH_VERSION = 'v2_webpush';

function buildClassFilter(isAdmin, allowedClasses, column, globalValues = []) {
  if (isAdmin) return { clause: '', params: [] };
  const vals = [...globalValues, ...allowedClasses].filter(Boolean);
  if (vals.length === 0) return { clause: ' AND 1=0', params: [] };
  const placeholders = vals.map(() => '?').join(',');
  return { clause: ` AND ${column} IN (${placeholders})`, params: vals };
}

export async function handleNotificationRoutes(request, env, path, method) {
  if (path === '/api/notifications/feed' && method === 'GET') {
    const auth = await authenticate(request, env);
    if (auth.error) return auth.error;

    const url = new URL(request.url);
    const sinceRaw = (url.searchParams.get('since') || '').trim();
    let sinceIso = null;
    if (sinceRaw) {
      const parsed = new Date(sinceRaw);
      if (isNaN(parsed.getTime())) {
        return errorResponse('Invalid since timestamp', 400);
      }
      sinceIso = parsed.toISOString();
    }

    const rawLimit = url.searchParams.get('limit');
    const reqLimit = rawLimit === null || rawLimit.trim() === '' ? 30 : Number(rawLimit);
    const limit = Number.isFinite(reqLimit) ? Math.min(Math.max(Math.trunc(reqLimit), 1), 50) : 30;

    const user = auth.user;
    const isAdmin = user.role === 'admin';
    const isTeacher = user.role === 'teacher';
    const allowedClasses = isAdmin
      ? []
      : (isTeacher
        ? getTeacherAllowedClasses(user)
        : (user.className ? [String(user.className).trim()] : []));
    const allowedClassChannels = allowedClasses.map(normalizeClassChannel).filter(Boolean);

    const sinceClause = (col) => (sinceIso ? ` AND datetime(${col}) > datetime(?)` : '');
    const sinceParam = sinceIso ? [sinceIso] : [];

    const annCls = buildClassFilter(isAdmin, allowedClasses, 'a.target_class', ['all', 'All Classes']);
    const examCls = buildClassFilter(isAdmin, allowedClasses, 'e.class_name', ['all', 'All Classes']);
    const hwCls = buildClassFilter(isAdmin, allowedClasses, 'h.class_name', []);
    const lesCls = buildClassFilter(isAdmin, allowedClasses, 'l.class_name', []);
    const qzCls = buildClassFilter(isAdmin, allowedClasses, 'q.class_name', []);
    const noteCls = buildClassFilter(isAdmin, allowedClasses, 'n.class_name', []);
    const qaCls = buildClassFilter(isAdmin, allowedClasses, 'q.class_name', []);

    let classChatClause = '';
    const classChatParams = [];
    if (isAdmin) {
      classChatClause = ` OR m.channel LIKE 'class_%'`;
    } else if (allowedClassChannels.length > 0) {
      const chPh = allowedClassChannels.map(() => '?').join(',');
      classChatClause = ` OR m.channel IN (${chPh})`;
      classChatParams.push(...allowedClassChannels);
    }

    // Use env.DB.batch (1 Worker->D1 roundtrip) instead of compound UNION ALL to avoid Cloudflare D1 compound SELECT limits
    const feedStatements = [
      // 0: Announcements
      env.DB.prepare(`
        SELECT a.id, a.title, a.content, a.target_class, a.author_id,
               strftime('%Y-%m-%dT%H:%M:%SZ', a.created_at) as created_at
        FROM announcements a
        WHERE ((a.expires_at IS NOT NULL AND datetime(a.expires_at) > datetime('now'))
               OR (a.expires_at IS NULL AND datetime(a.created_at) >= datetime('now', '-30 days')))
          ${annCls.clause}
          ${sinceClause('a.created_at')}
        ORDER BY a.created_at DESC
        LIMIT 10
      `).bind(...annCls.params, ...sinceParam),

      // 1: Exams & Unit Tests
      env.DB.prepare(`
        SELECT e.id, e.title, e.subject, e.class_name, e.exam_date, e.start_time, e.exam_type, e.created_by,
               strftime('%Y-%m-%dT%H:%M:%SZ', e.created_at) as created_at
        FROM exams e
        WHERE (e.exam_date >= date('now') OR datetime(e.created_at) >= datetime('now', '-14 days'))
          ${examCls.clause}
          ${sinceClause('e.created_at')}
        ORDER BY e.created_at DESC
        LIMIT 10
      `).bind(...examCls.params, ...sinceParam),

      // 2: Homework
      env.DB.prepare(`
        SELECT h.id, h.title, h.subject, h.class_name, h.due_date, h.teacher_id,
               strftime('%Y-%m-%dT%H:%M:%SZ', h.created_at) as created_at
        FROM homework h
        WHERE 1=1
          ${hwCls.clause}
          ${sinceClause('h.created_at')}
        ORDER BY h.created_at DESC
        LIMIT 10
      `).bind(...hwCls.params, ...sinceParam),

      // 3: Lessons
      env.DB.prepare(`
        SELECT l.id, l.title, l.subject, l.class_name, l.chapter, l.teacher_id,
               strftime('%Y-%m-%dT%H:%M:%SZ', l.created_at) as created_at
        FROM lessons l
        WHERE 1=1
          ${lesCls.clause}
          ${sinceClause('l.created_at')}
        ORDER BY l.created_at DESC
        LIMIT 10
      `).bind(...lesCls.params, ...sinceParam),

      // 4: Published Quizzes
      env.DB.prepare(`
        SELECT q.id, q.title, q.subject, q.class_name, q.teacher_id,
               strftime('%Y-%m-%dT%H:%M:%SZ', q.created_at) as created_at
        FROM quizzes q
        WHERE q.is_published = 1
          ${qzCls.clause}
          ${sinceClause('q.created_at')}
        ORDER BY q.created_at DESC
        LIMIT 10
      `).bind(...qzCls.params, ...sinceParam),

      // 5: Approved Notes
      env.DB.prepare(`
        SELECT n.id, n.title, n.subject, n.class_name, n.chapter, n.uploader_id,
               strftime('%Y-%m-%dT%H:%M:%SZ', n.created_at) as created_at
        FROM notes n
        WHERE n.moderation_status = 'approved'
          AND (n.expires_at IS NULL OR datetime(n.expires_at) > datetime('now'))
          ${noteCls.clause}
          ${sinceClause('n.created_at')}
        ORDER BY n.created_at DESC
        LIMIT 10
      `).bind(...noteCls.params, ...sinceParam),

      // 6: Q&A Answers (excluding self)
      env.DB.prepare(`
        SELECT a.id, a.answer_text, a.author_id, q.title as question_title, q.class_name,
               strftime('%Y-%m-%dT%H:%M:%SZ', a.created_at) as created_at,
               p.full_name as author_name
        FROM answers a
        JOIN questions q ON a.question_id = q.id
        LEFT JOIN profiles p ON a.author_id = p.id
        WHERE a.author_id != ?
          ${qaCls.clause}
          ${sinceClause('a.created_at')}
        ORDER BY a.created_at DESC
        LIMIT 8
      `).bind(user.id, ...qaCls.params, ...sinceParam),

      // 7: Chat Messages (excluding self; scoped to public hubs, class hubs, unverified/saved DMs & accepted groups)
      env.DB.prepare(`
        SELECT m.id, m.sender_id, m.channel, m.content,
               strftime('%Y-%m-%dT%H:%M:%SZ', m.created_at) as created_at,
               p.full_name as sender_name, p.username as sender_username
        FROM messages m
        LEFT JOIN profiles p ON m.sender_id = p.id
        WHERE m.sender_id != ?
          AND (
            m.channel IN ('school', 'academics', 'sports')
            ${classChatClause}
            OR EXISTS (
              SELECT 1 FROM direct_chats dc
              WHERE (dc.user1_id = ? OR dc.user2_id = ?)
                AND dc.status IN ('unverified', 'saved', 'accepted')
                AND (m.channel = dc.id OR m.channel = 'dm_' || dc.id)
            )
            OR EXISTS (
              SELECT 1 FROM group_members gm
              WHERE gm.user_id = ?
                AND gm.invite_status = 'accepted'
                AND m.channel = 'grp_' || gm.group_id
            )
          )
          ${sinceClause('m.created_at')}
        ORDER BY m.created_at DESC, m.rowid DESC
        LIMIT 12
      `).bind(
        user.id,
        ...classChatParams,
        user.id,
        user.id,
        user.id,
        ...sinceParam
      ),
    ];

    let batchResults;
    try {
      batchResults = await env.DB.batch(feedStatements);
      if (!Array.isArray(batchResults) || batchResults.some(r => !r || !Array.isArray(r.results))) {
        throw new Error('Batch did not return result sets');
      }
    } catch {
      batchResults = await Promise.all(feedStatements.map(s => s.all().catch(() => ({ results: [] }))));
    }

    const [annRes, examRes, hwRes, lesRes, qzRes, noteRes, qaRes, chatRes] = batchResults;

    const items = [];

    for (const r of (annRes.results || [])) {
      items.push({
        id: `notif_${r.id}`,
        category: 'announcement',
        title: `Notice: ${r.title}`,
        body: String(r.content || '').slice(0, 120),
        url: '/dashboard/index.html',
        targetClass: r.target_class,
        actorId: r.author_id,
        createdAt: r.created_at,
      });
    }

    for (const r of (examRes.results || [])) {
      items.push({
        id: `notif_${r.id}`,
        category: 'exam',
        title: `${r.exam_type === 'unit_test' ? 'Class Test' : 'Exam'}: ${r.title}`,
        body: `${r.subject} • ${r.exam_date}${r.start_time ? ' at ' + r.start_time : ''}`,
        url: '/dashboard/exams.html',
        targetClass: r.class_name,
        actorId: r.created_by,
        createdAt: r.created_at,
      });
    }

    for (const r of (hwRes.results || [])) {
      items.push({
        id: `notif_${r.id}`,
        category: 'homework',
        title: `Homework: ${r.title}`,
        body: `${r.subject} • ${r.class_name}${r.due_date ? ' (Due ' + r.due_date + ')' : ''}`,
        url: '/dashboard/homework.html',
        targetClass: r.class_name,
        actorId: r.teacher_id,
        createdAt: r.created_at,
      });
    }

    for (const r of (lesRes.results || [])) {
      items.push({
        id: `notif_${r.id}`,
        category: 'lesson',
        title: `Lesson: ${r.title}`,
        body: `${r.subject} • ${r.class_name}${r.chapter ? ' • ' + r.chapter : ''}`,
        url: '/dashboard/lessons.html?tab=quizzes',
        targetClass: r.class_name,
        actorId: r.teacher_id,
        createdAt: r.created_at,
      });
    }

    for (const r of (qzRes.results || [])) {
      items.push({
        id: `notif_${r.id}`,
        category: 'quiz',
        title: `MCQ Quiz: ${r.title}`,
        body: `${r.subject} • ${r.class_name}`,
        url: '/dashboard/lessons.html?tab=quizzes',
        targetClass: r.class_name,
        actorId: r.teacher_id,
        createdAt: r.created_at,
      });
    }

    for (const r of (noteRes.results || [])) {
      items.push({
        id: `notif_${r.id}`,
        category: 'note',
        title: `Study Note: ${r.title}`,
        body: `${r.subject} • ${r.class_name}${r.chapter ? ' • ' + r.chapter : ''}`,
        url: '/dashboard/notes.html',
        targetClass: r.class_name,
        actorId: r.uploader_id,
        createdAt: r.created_at,
      });
    }

    for (const r of (qaRes.results || [])) {
      items.push({
        id: `notif_${r.id}`,
        category: 'qa',
        title: `Q&A Answer: ${r.question_title}`,
        body: `${r.author_name || 'Member'}: ${String(r.answer_text || '').slice(0, 100)}`,
        url: '/dashboard/qa.html',
        targetClass: r.class_name,
        actorId: r.author_id,
        createdAt: r.created_at,
      });
    }

    for (const r of (chatRes.results || [])) {
      const ch = String(r.channel || 'school');
      const isDm = ch.startsWith('dm_');
      const title = isDm
        ? `DM from ${r.sender_name || 'Member'}${r.sender_username ? ` (@${r.sender_username})` : ''}`
        : (ch.startsWith('grp_') ? `Group • ${r.sender_name || 'Member'}` : `${r.sender_name || 'Member'} in #${ch}`);
      items.push({
        id: `notif_${r.id}`,
        category: 'chat',
        title,
        body: String(r.content || '').slice(0, 120),
        url: `/dashboard/chat.html?channel=${encodeURIComponent(ch)}`,
        channel: ch,
        ...(isDm ? { partnerName: r.sender_name || 'Member', senderUsername: r.sender_username || '' } : {}),
        targetClass: null,
        actorId: r.sender_id,
        createdAt: r.created_at,
      });
    }

    items.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

    return successResponse({
      notifications: items.slice(0, limit),
      serverTime: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    });
  }

  // GET /api/notifications/vapid-key - Return active VAPID public key for browser PushManager
  if (path === '/api/notifications/vapid-key' && method === 'GET') {
    const auth = await authenticate(request, env);
    if (auth.error) return auth.error;
    try {
      const vapid = await getOrCreateVapidConfig(env);
      return successResponse({
        publicKey: vapid.publicKey,
        pushVersion: PUSH_VERSION,
      });
    } catch (err) {
      return errorResponse(`Push configuration error: ${err.message}`, 500);
    }
  }

  // POST /api/notifications/subscribe - Persist browser Web Push subscription in D1
  if (path === '/api/notifications/subscribe' && method === 'POST') {
    const auth = await authenticate(request, env);
    if (auth.error) return auth.error;

    try {
      const body = await request.json();
      const endpoint = String(body?.endpoint || '').trim();
      const p256dh = String(body?.keys?.p256dh || body?.p256dh || '').trim();
      const authSecret = String(body?.keys?.auth || body?.auth || '').trim();
      const pushVersion = String(body?.pushVersion || PUSH_VERSION).trim().slice(0, 32) || PUSH_VERSION;

      if (!endpoint || endpoint.length > 2048) {
        return errorResponse('Valid push endpoint is required', 400);
      }
      let parsedEndpoint;
      try {
        parsedEndpoint = new URL(endpoint);
      } catch {
        return errorResponse('Invalid push endpoint URL', 400);
      }
      if (parsedEndpoint.protocol !== 'https:') {
        return errorResponse('Push endpoint must use HTTPS', 400);
      }

      const p256dhBytes = base64UrlDecode(p256dh);
      const authBytes = base64UrlDecode(authSecret);
      if (p256dhBytes.length !== 65 || p256dhBytes[0] !== 0x04) {
        return errorResponse('Invalid Web Push p256dh public key', 400);
      }
      if (authBytes.length !== 16) {
        return errorResponse('Invalid Web Push auth secret', 400);
      }

      await ensurePushSubscriptionsTable(env);
      const subId = generateId('psub', 10);
      const ua = String(request.headers.get('User-Agent') || '').slice(0, 200);

      await env.DB.prepare(`
        INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth, push_version, user_agent, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
        ON CONFLICT(endpoint) DO UPDATE SET
          user_id = excluded.user_id,
          p256dh = excluded.p256dh,
          auth = excluded.auth,
          push_version = excluded.push_version,
          user_agent = excluded.user_agent,
          updated_at = CURRENT_TIMESTAMP
      `).bind(subId, auth.user.id, endpoint, p256dh, authSecret, pushVersion, ua).run();

      return successResponse({
        subscribed: true,
        endpoint,
        pushVersion,
      }, 'Push notifications enabled');
    } catch (err) {
      return errorResponse(`Push subscription error: ${err.message}`, 500);
    }
  }

  // POST /api/notifications/unsubscribe - Remove push subscription on reset/logout/opt-out
  if (path === '/api/notifications/unsubscribe' && method === 'POST') {
    const auth = await authenticate(request, env);
    if (auth.error) return auth.error;

    try {
      await ensurePushSubscriptionsTable(env);
      const body = await request.json().catch(() => ({}));
      const endpoint = String(body?.endpoint || '').trim();
      if (endpoint) {
        await env.DB.prepare(`DELETE FROM push_subscriptions WHERE endpoint = ? AND user_id = ?`)
          .bind(endpoint, auth.user.id).run();
      } else {
        await env.DB.prepare(`DELETE FROM push_subscriptions WHERE user_id = ?`)
          .bind(auth.user.id).run();
      }
      return successResponse({ unsubscribed: true });
    } catch (err) {
      return errorResponse(`Push unsubscribe error: ${err.message}`, 500);
    }
  }

  // POST /api/notifications/test - Dispatch an immediate test Web Push to current user's active devices
  if (path === '/api/notifications/test' && method === 'POST') {
    const auth = await authenticate(request, env);
    if (auth.error) return auth.error;

    try {
      await ensurePushSubscriptionsTable(env);
      const { results } = await env.DB.prepare(
        `SELECT id, user_id, endpoint, p256dh, auth FROM push_subscriptions WHERE user_id = ?`
      ).bind(auth.user.id).all();
      const subs = results || [];
      if (subs.length === 0) {
        return successResponse({ total: 0, sent: 0, failed: 0, removed: 0, errors: [] }, 'No active push devices registered yet');
      }

      const vapid = await getOrCreateVapidConfig(env);
      const homeUrl = auth.user.role === 'admin'
        ? '/admin/index.html'
        : (auth.user.role === 'teacher' ? '/teacher/index.html' : '/dashboard/index.html');
      const testPayload = {
        id: `notif_test_${Date.now()}`,
        category: 'announcement',
        title: 'VidyaSphere Alerts Active',
        body: `Push verified for ${auth.user.fullName || auth.user.username}. Realtime & background alerts are working!`,
        url: homeUrl,
        createdAt: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
      };

      const outcomes = await Promise.all(
        subs.map((sub) => sendWebPushToSubscription(env, sub, testPayload, vapid))
      );
      let sent = 0;
      let failed = 0;
      let removed = 0;
      const errors = [];
      for (const o of outcomes) {
        if (o.ok) sent++;
        else {
          failed++;
          if (o.removed) removed++;
          if (o.error) errors.push(o.error);
        }
      }

      return successResponse({ total: subs.length, sent, failed, removed, errors });
    } catch (err) {
      return errorResponse(`Test push error: ${err.message}`, 500);
    }
  }

  return errorResponse('Notification route not found', 404);
}
