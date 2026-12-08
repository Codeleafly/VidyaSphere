/**
 * Realtime Notification Feed Route
 * Aggregates recent class-scoped and role-scoped academic & chat events
 * with zero extra D1 tables or D1 writes.
 */

import { errorResponse, successResponse } from '../utils/response.js';
import { authenticate } from '../auth/middleware.js';
import { getTeacherAllowedClasses, normalizeClassChannel } from '../utils/teacherScope.js';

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

    // 1. Announcements
    const annCls = buildClassFilter(isAdmin, allowedClasses, 'a.target_class', ['all', 'All Classes']);
    const annPromise = env.DB.prepare(`
      SELECT a.id, a.title, a.content, a.priority, a.target_class, a.author_id,
             strftime('%Y-%m-%dT%H:%M:%SZ', a.created_at) as created_at
      FROM announcements a
      WHERE ((a.expires_at IS NOT NULL AND datetime(a.expires_at) > datetime('now'))
             OR (a.expires_at IS NULL AND datetime(a.created_at) >= datetime('now', '-30 days')))
        ${annCls.clause}
        ${sinceClause('a.created_at')}
      ORDER BY a.created_at DESC
      LIMIT 10
    `).bind(...annCls.params, ...sinceParam).all().catch(() => ({ results: [] }));

    // 2. Exams & Unit Tests
    const examCls = buildClassFilter(isAdmin, allowedClasses, 'e.class_name', ['all', 'All Classes']);
    const examPromise = env.DB.prepare(`
      SELECT e.id, e.title, e.subject, e.class_name, e.exam_date, e.start_time, e.exam_type, e.created_by,
             strftime('%Y-%m-%dT%H:%M:%SZ', e.created_at) as created_at
      FROM exams e
      WHERE (e.exam_date >= date('now') OR datetime(e.created_at) >= datetime('now', '-14 days'))
        ${examCls.clause}
        ${sinceClause('e.created_at')}
      ORDER BY e.created_at DESC
      LIMIT 10
    `).bind(...examCls.params, ...sinceParam).all().catch(() => ({ results: [] }));

    // 3. Homework
    const hwCls = buildClassFilter(isAdmin, allowedClasses, 'h.class_name', []);
    const hwPromise = env.DB.prepare(`
      SELECT h.id, h.title, h.subject, h.class_name, h.due_date, h.teacher_id,
             strftime('%Y-%m-%dT%H:%M:%SZ', h.created_at) as created_at
      FROM homework h
      WHERE 1=1
        ${hwCls.clause}
        ${sinceClause('h.created_at')}
      ORDER BY h.created_at DESC
      LIMIT 10
    `).bind(...hwCls.params, ...sinceParam).all().catch(() => ({ results: [] }));

    // 4. Lessons
    const lesCls = buildClassFilter(isAdmin, allowedClasses, 'l.class_name', []);
    const lesPromise = env.DB.prepare(`
      SELECT l.id, l.title, l.subject, l.class_name, l.chapter, l.teacher_id,
             strftime('%Y-%m-%dT%H:%M:%SZ', l.created_at) as created_at
      FROM lessons l
      WHERE 1=1
        ${lesCls.clause}
        ${sinceClause('l.created_at')}
      ORDER BY l.created_at DESC
      LIMIT 10
    `).bind(...lesCls.params, ...sinceParam).all().catch(() => ({ results: [] }));

    // 5. Published Quizzes
    const qzCls = buildClassFilter(isAdmin, allowedClasses, 'q.class_name', []);
    const qzPromise = env.DB.prepare(`
      SELECT q.id, q.title, q.subject, q.class_name, q.teacher_id,
             strftime('%Y-%m-%dT%H:%M:%SZ', q.created_at) as created_at
      FROM quizzes q
      WHERE q.is_published = 1
        ${qzCls.clause}
        ${sinceClause('q.created_at')}
      ORDER BY q.created_at DESC
      LIMIT 10
    `).bind(...qzCls.params, ...sinceParam).all().catch(() => ({ results: [] }));

    // 6. Approved Notes
    const noteCls = buildClassFilter(isAdmin, allowedClasses, 'n.class_name', []);
    const notePromise = env.DB.prepare(`
      SELECT n.id, n.title, n.subject, n.class_name, n.chapter, n.uploader_id,
             strftime('%Y-%m-%dT%H:%M:%SZ', n.created_at) as created_at
      FROM notes n
      WHERE n.moderation_status = 'approved'
        AND (n.expires_at IS NULL OR datetime(n.expires_at) > datetime('now'))
        ${noteCls.clause}
        ${sinceClause('n.created_at')}
      ORDER BY n.created_at DESC
      LIMIT 10
    `).bind(...noteCls.params, ...sinceParam).all().catch(() => ({ results: [] }));

    // 7. Q&A Answers (excluding self)
    const qaCls = buildClassFilter(isAdmin, allowedClasses, 'q.class_name', []);
    const qaPromise = env.DB.prepare(`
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
    `).bind(user.id, ...qaCls.params, ...sinceParam).all().catch(() => ({ results: [] }));

    // 8. Chat Messages (excluding self; scoped to public hubs, class hubs, accepted DMs & groups)
    let classChatClause = '';
    const classChatParams = [];
    if (isAdmin) {
      classChatClause = ` OR m.channel LIKE 'class_%'`;
    } else if (allowedClassChannels.length > 0) {
      const chPh = allowedClassChannels.map(() => '?').join(',');
      classChatClause = ` OR m.channel IN (${chPh})`;
      classChatParams.push(...allowedClassChannels);
    }

    const chatPromise = env.DB.prepare(`
      SELECT m.id, m.sender_id, m.channel, m.content,
             strftime('%Y-%m-%dT%H:%M:%SZ', m.created_at) as created_at,
             p.full_name as sender_name
      FROM messages m
      LEFT JOIN profiles p ON m.sender_id = p.id
      WHERE m.sender_id != ?
        AND (
          m.channel IN ('school', 'academics', 'sports')
          ${classChatClause}
          OR EXISTS (
            SELECT 1 FROM direct_chats dc
            WHERE (dc.user1_id = ? OR dc.user2_id = ?)
              AND dc.status = 'accepted'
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
      ORDER BY m.created_at DESC
      LIMIT 12
    `).bind(
      user.id,
      ...classChatParams,
      user.id,
      user.id,
      user.id,
      ...sinceParam
    ).all().catch(() => ({ results: [] }));

    const [annRes, examRes, hwRes, lesRes, qzRes, noteRes, qaRes, chatRes] = await Promise.all([
      annPromise,
      examPromise,
      hwPromise,
      lesPromise,
      qzPromise,
      notePromise,
      qaPromise,
      chatPromise,
    ]);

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
      const title = ch.startsWith('dm_')
        ? `DM from ${r.sender_name || 'Member'}`
        : (ch.startsWith('grp_') ? `Group • ${r.sender_name || 'Member'}` : `${r.sender_name || 'Member'} in #${ch}`);
      items.push({
        id: `notif_${r.id}`,
        category: 'chat',
        title,
        body: String(r.content || '').slice(0, 120),
        url: `/dashboard/chat.html?channel=${encodeURIComponent(ch)}`,
        channel: ch,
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

  return errorResponse('Notification route not found', 404);
}
