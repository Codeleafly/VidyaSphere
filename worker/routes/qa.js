/**
 * Phase 3 & 6: Academic Q&A Forum
 * Peer homework help with Accepted Solution + Teacher Verified & Faculty Endorsed Authority
 */

import { errorResponse, successResponse, safeDecodeParam } from '../utils/response.js';
import { generateId } from '../auth/crypto.js';
import { authenticate } from '../auth/middleware.js';
import { emitNotification } from '../utils/webPush.js';

export async function handleQARoutes(request, env, path, method, ctx = null) {
  // GET /api/qa/questions - List questions with answer count, search & class/subject filters
  if (path === '/api/qa/questions' && method === 'GET') {
    const url = new URL(request.url);
    const subject = url.searchParams.get('subject') || '';
    const className = url.searchParams.get('className') || '';
    const status = url.searchParams.get('status') || '';
    const search = (url.searchParams.get('search') || '').trim();

    let query = `
      SELECT q.*, p.full_name as author_name, p.role as author_role, p.teacher_type as author_teacher_type, p.is_root_admin as author_is_root_admin,
             (SELECT COUNT(*) FROM answers a WHERE a.question_id = q.id) as answer_count
      FROM questions q
      LEFT JOIN profiles p ON q.author_id = p.id
      WHERE 1=1
    `;
    const params = [];

    if (subject) {
      query += ` AND q.subject = ?`;
      params.push(subject);
    }
    if (className) {
      query += ` AND q.class_name = ?`;
      params.push(className);
    }
    if (search) {
      query += ` AND (q.title LIKE ? OR q.description LIKE ? OR q.subject LIKE ?)`;
      params.push(`%${search}%`, `%${search}%`, `%${search}%`);
    }
    if (status === 'resolved') {
      query += ` AND q.is_resolved = 1`;
    } else if (status === 'unanswered') {
      query += ` AND (SELECT COUNT(*) FROM answers a WHERE a.question_id = q.id) = 0`;
    }

    query += ` ORDER BY q.created_at DESC LIMIT 60`;

    const { results } = await env.DB.prepare(query).bind(...params).all();
    return successResponse({ questions: results || [] });
  }

  // GET /api/qa/questions/:id - Detail view with all answers
  if (path.startsWith('/api/qa/questions/') && !path.includes('/answers') && method === 'GET') {
    const id = path.replace('/api/qa/questions/', '').trim();

    const question = await env.DB.prepare(
      `SELECT q.*, p.full_name as author_name, p.role as author_role, p.teacher_type as author_teacher_type, p.is_root_admin as author_is_root_admin
       FROM questions q
       LEFT JOIN profiles p ON q.author_id = p.id
       WHERE q.id = ?`
    ).bind(id).first();

    if (!question) return errorResponse('Question not found', 404);

    const { results: answers } = await env.DB.prepare(
      `SELECT a.*, p.full_name as author_name, p.role as author_role, p.teacher_type as author_teacher_type, p.is_root_admin as author_is_root_admin,
              ep.full_name as endorsed_by_name
       FROM answers a
       LEFT JOIN profiles p ON a.author_id = p.id
       LEFT JOIN profiles ep ON a.endorsed_by = ep.id
       WHERE a.question_id = ?
       ORDER BY a.is_accepted DESC, a.is_faculty_endorsed DESC, a.created_at ASC`
    ).bind(id).all();

    return successResponse({
      question,
      answers: answers || [],
    });
  }

  // POST /api/qa/questions - Ask a new question
  if (path === '/api/qa/questions' && method === 'POST') {
    const auth = await authenticate(request, env);
    if (auth.error) return auth.error;

    try {
      const body = await request.json();
      const { title, description, subject, className } = body;

      const cleanTitle = String(title || '').trim();
      const cleanDesc = String(description || '').trim();
      const cleanSubject = String(subject || '').trim();
      const cleanClass = String(className || '').trim();
      if (!cleanTitle || !cleanDesc || !cleanSubject || !cleanClass) {
        return errorResponse('Title, description, subject, and class are required');
      }

      const id = generateId('q', 8);

      await env.DB.prepare(
        `INSERT INTO questions (id, author_id, title, description, subject, class_name)
         VALUES (?, ?, ?, ?, ?, ?)`
      ).bind(id, auth.user.id, cleanTitle, cleanDesc, cleanSubject, cleanClass).run();

      return successResponse({ id }, 'Question posted successfully', 201);
    } catch (err) {
      return errorResponse(`Question error: ${err.message}`, 500);
    }
  }

  // PUT / PATCH /api/qa/questions/:id - Author or Admin edits question
  if (path.startsWith('/api/qa/questions/') && !path.includes('/answers') && (method === 'PUT' || method === 'PATCH')) {
    const auth = await authenticate(request, env);
    if (auth.error) return auth.error;

    const id = safeDecodeParam(path.replace('/api/qa/questions/', '').replace(/\/+$/, '').trim());
    if (!id || id.includes('/')) return errorResponse('Invalid question ID', 400);
    const existing = await env.DB.prepare(`SELECT * FROM questions WHERE id = ?`).bind(id).first();
    if (!existing) return errorResponse('Question not found', 404);

    if (existing.author_id !== auth.user.id && auth.user.role !== 'admin') {
      return errorResponse('Forbidden: You can only edit your own questions', 403);
    }

    try {
      const body = await request.json();
      const cleanTitle = String(body.title !== undefined ? body.title : existing.title).trim();
      const cleanDesc = String(body.description !== undefined ? body.description : existing.description).trim();
      const cleanSubject = String(body.subject !== undefined ? body.subject : existing.subject).trim();
      const cleanClass = String(body.className !== undefined ? body.className : existing.class_name).trim();

      if (!cleanTitle || !cleanDesc || !cleanSubject || !cleanClass) {
        return errorResponse('Title, description, subject, and class are required', 400);
      }

      await env.DB.prepare(
        `UPDATE questions SET title = ?, description = ?, subject = ?, class_name = ? WHERE id = ?`
      ).bind(cleanTitle, cleanDesc, cleanSubject, cleanClass, id).run();

      return successResponse({ id, title: cleanTitle }, 'Question updated successfully');
    } catch (err) {
      return errorResponse(`Question update error: ${err.message}`, 500);
    }
  }

  // DELETE /api/qa/questions/:id - Author or Admin deletes question and its answers
  if (path.startsWith('/api/qa/questions/') && !path.includes('/answers') && method === 'DELETE') {
    const auth = await authenticate(request, env);
    if (auth.error) return auth.error;

    const id = path.replace('/api/qa/questions/', '').trim();
    const existing = await env.DB.prepare(`SELECT * FROM questions WHERE id = ?`).bind(id).first();
    if (!existing) return errorResponse('Question not found', 404);

    if (existing.author_id !== auth.user.id && auth.user.role !== 'admin') {
      return errorResponse('Forbidden: You can only delete your own questions', 403);
    }

    await env.DB.batch([
      env.DB.prepare(`DELETE FROM answers WHERE question_id = ?`).bind(id),
      env.DB.prepare(`DELETE FROM questions WHERE id = ?`).bind(id),
    ]);

    return successResponse({ id }, 'Question deleted successfully');
  }

  // POST /api/qa/questions/:id/answers - Submit an answer
  if (path.startsWith('/api/qa/questions/') && path.endsWith('/answers') && method === 'POST') {
    const auth = await authenticate(request, env);
    if (auth.error) return auth.error;

    const parts = path.split('/');
    const questionId = parts[4];

    try {
      const body = await request.json();
      const { answerText } = body;

      if (!answerText || answerText.trim().length === 0) {
        return errorResponse('Answer text cannot be empty');
      }

      const questionExists = await env.DB.prepare(`SELECT id, title, class_name, subject, author_id FROM questions WHERE id = ?`).bind(questionId).first();
      if (!questionExists) {
        return errorResponse('Question not found', 404);
      }

      const answerId = generateId('ans', 8);

      await env.DB.prepare(
        `INSERT INTO answers (id, question_id, author_id, answer_text, is_accepted, is_faculty_endorsed)
         VALUES (?, ?, ?, ?, 0, 0)`
      ).bind(answerId, questionId, auth.user.id, answerText.trim()).run();

      await emitNotification(env, ctx, {
        id: `notif_${answerId}`,
        category: 'qa',
        title: `New Answer: ${questionExists.title}`,
        body: `${auth.user.fullName || auth.user.username}: ${answerText.trim().slice(0, 100)}`,
        url: '/dashboard/qa.html',
        targetClass: questionExists.class_name,
        actorId: auth.user.id,
        createdAt: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
      }, { targetClass: questionExists.class_name, excludeUserId: auth.user.id });

      return successResponse({ id: answerId }, 'Answer submitted successfully', 201);
    } catch (err) {
      return errorResponse(`Answer error: ${err.message}`, 500);
    }
  }

  // PUT / PATCH /api/qa/answers/:id - Author or Admin edits an answer
  if (path.startsWith('/api/qa/answers/') && !path.endsWith('/accept') && !path.endsWith('/endorse') && (method === 'PUT' || method === 'PATCH')) {
    const auth = await authenticate(request, env);
    if (auth.error) return auth.error;

    const answerId = safeDecodeParam(path.replace('/api/qa/answers/', '').replace(/\/+$/, '').trim());
    if (!answerId || answerId.includes('/')) return errorResponse('Invalid answer ID', 400);
    const existing = await env.DB.prepare(`SELECT * FROM answers WHERE id = ?`).bind(answerId).first();
    if (!existing) return errorResponse('Answer not found', 404);

    if (existing.author_id !== auth.user.id && auth.user.role !== 'admin') {
      return errorResponse('Forbidden: You can only edit your own answers', 403);
    }

    try {
      const body = await request.json();
      const cleanText = String(body.answerText ?? body.text ?? '').trim();
      if (!cleanText) {
        return errorResponse('Answer text cannot be empty', 400);
      }

      await env.DB.prepare(`UPDATE answers SET answer_text = ? WHERE id = ?`).bind(cleanText, answerId).run();
      return successResponse({ id: answerId, answerText: cleanText }, 'Answer updated successfully');
    } catch (err) {
      return errorResponse(`Answer update error: ${err.message}`, 500);
    }
  }

  // DELETE /api/qa/answers/:id - Author or Admin deletes an answer
  if (path.startsWith('/api/qa/answers/') && !path.endsWith('/accept') && !path.endsWith('/endorse') && method === 'DELETE') {
    const auth = await authenticate(request, env);
    if (auth.error) return auth.error;

    const answerId = path.replace('/api/qa/answers/', '').trim();
    const existing = await env.DB.prepare(`SELECT * FROM answers WHERE id = ?`).bind(answerId).first();
    if (!existing) return errorResponse('Answer not found', 404);

    if (existing.author_id !== auth.user.id && auth.user.role !== 'admin') {
      return errorResponse('Forbidden: You can only delete your own answers', 403);
    }

    await env.DB.prepare(`DELETE FROM answers WHERE id = ?`).bind(answerId).run();
    if (existing.is_accepted === 1) {
      await env.DB.prepare(`UPDATE questions SET is_resolved = 0 WHERE id = ?`).bind(existing.question_id).run();
    }

    return successResponse({ id: answerId }, 'Answer deleted successfully');
  }

  // POST /api/qa/answers/:id/accept - Author or Admin marks an answer as accepted
  if (path.startsWith('/api/qa/answers/') && path.endsWith('/accept') && method === 'POST') {
    const auth = await authenticate(request, env);
    if (auth.error) return auth.error;

    const parts = path.split('/');
    const answerId = parts[4];

    const answer = await env.DB.prepare(
      `SELECT a.*, q.author_id as question_author_id
       FROM answers a
       JOIN questions q ON a.question_id = q.id
       WHERE a.id = ?`
    ).bind(answerId).first();

    if (!answer) return errorResponse('Answer not found', 404);

    if (answer.question_author_id !== auth.user.id && auth.user.role !== 'admin') {
      return errorResponse('Forbidden: Only the question author can accept this answer', 403);
    }

    await env.DB.batch([
      env.DB.prepare(`UPDATE answers SET is_accepted = 0 WHERE question_id = ?`).bind(answer.question_id),
      env.DB.prepare(`UPDATE answers SET is_accepted = 1 WHERE id = ?`).bind(answerId),
      env.DB.prepare(`UPDATE questions SET is_resolved = 1 WHERE id = ?`).bind(answer.question_id),
    ]);

    return successResponse({}, 'Answer accepted as the verified solution!');
  }

  // POST /api/qa/answers/:id/endorse - Teachers & Admins toggle Faculty Endorsed
  if (path.startsWith('/api/qa/answers/') && path.endsWith('/endorse') && method === 'POST') {
    const auth = await authenticate(request, env, ['teacher', 'admin']);
    if (auth.error) return auth.error;

    const parts = path.split('/');
    const answerId = parts[4];

    const answer = await env.DB.prepare(`SELECT id, is_faculty_endorsed FROM answers WHERE id = ?`).bind(answerId).first();
    if (!answer) return errorResponse('Answer not found', 404);

    let nextState = 1;
    try {
      const body = await request.json().catch(() => ({}));
      if (body && body.endorsed === false) nextState = 0;
    } catch { /* default 1 */ }

    await env.DB.prepare(
      `UPDATE answers SET is_faculty_endorsed = ?, endorsed_by = ? WHERE id = ?`
    ).bind(nextState, nextState === 1 ? auth.user.id : null, answerId).run();

    return successResponse(
      { answerId, isFacultyEndorsed: nextState === 1 },
      nextState === 1 ? 'Answer marked as Faculty Endorsed!' : 'Faculty endorsement removed'
    );
  }

  return errorResponse('Q&A route not found', 404);
}
