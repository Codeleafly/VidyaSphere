/**
 * Admin Routes: Approvals (Students & Teachers), Roster, Role Hierarchy, Teacher Protection & Audit Logs
 */

import { errorResponse, successResponse, corsHeaders } from '../utils/response.js';
import { generateId } from '../auth/crypto.js';
import { authenticate } from '../auth/middleware.js';
import { sendActivationEmail } from '../utils/email.js';
import { parseStringList, sanitizeProfileRow } from '../utils/teacherScope.js';
import { getStorageStats, migratePendingStorageToGitHub, archiveChatAndAuditToGitHub, streamRawRepoFile, deleteGitHubAsset, runBatchedStatements } from '../utils/githubStorage.js';

export async function handleAdminRoutes(request, env, path, method) {
  const auth = await authenticate(request, env, ['admin']);
  if (auth.error) return auth.error;

  const isCallerRoot = auth.user.isRootAdmin || auth.user.username === 'admin';

  // GET /api/admin/registrations or /api/admin/applications
  if ((path === '/api/admin/registrations' || path === '/api/admin/applications') && method === 'GET') {
    const url = new URL(request.url);
    let status = url.searchParams.get('status');
    const roleFilter = url.searchParams.get('role');
    if (status === 'approved') status = 'active';

    let query = `
      SELECT id, username, full_name, class_name, division, roll_number, email, role,
             teacher_type, assigned_classes, assigned_subjects, teacher_designation, teacher_info,
             allow_student_dms, account_status, account_status as review_status, rejection_reason, created_at
      FROM profiles
      WHERE is_root_admin = 0 AND username != 'admin'
    `;
    const params = [];

    if (status) {
      query += ` AND account_status = ?`;
      params.push(status);
    }
    if (roleFilter) {
      query += ` AND role = ?`;
      params.push(roleFilter);
    }

    query += ` ORDER BY created_at DESC`;

    const { results } = await env.DB.prepare(query).bind(...params).all();
    return successResponse({ registrations: results || [] });
  }

  // POST /api/admin/approve - 1-Click Approval for Students & Teachers (Lead & Secondary Admin)
  if (path === '/api/admin/approve' && method === 'POST') {
    try {
      const body = await request.json();
      const targetId = body.userId || body.trackingToken || body.id;
      if (!targetId) return errorResponse('userId is required', 400);

      const applicant = await env.DB.prepare(
        `SELECT id, username, full_name, email, role, account_status, class_name, division,
                teacher_type, assigned_classes, assigned_subjects, teacher_designation, teacher_info
         FROM profiles WHERE id = ? OR username = ?`
      ).bind(targetId, targetId).first();

      if (!applicant) return errorResponse('User record not found', 404);

      let targetRole = applicant.role === 'teacher' ? 'teacher' : 'student';
      if (body.role === 'admin') {
        if (!isCallerRoot) {
          return errorResponse('Forbidden: Only Lead Root Admin can approve users directly as Admin.', 403);
        }
        targetRole = 'admin';
      } else if (body.role === 'teacher' || body.role === 'student') {
        targetRole = body.role;
      }

      let nextTeacherType = body.teacherType !== undefined ? body.teacherType : applicant.teacher_type;
      let nextClasses = body.assignedClasses !== undefined
        ? parseStringList(body.assignedClasses)
        : parseStringList(applicant.assigned_classes);
      let nextSubjects = body.assignedSubjects !== undefined
        ? parseStringList(body.assignedSubjects)
        : parseStringList(applicant.assigned_subjects);
      let nextClassName = body.className !== undefined ? String(body.className).trim() : applicant.class_name;
      let nextDivision = body.division !== undefined ? String(body.division).trim().toUpperCase() : applicant.division;

      if (targetRole === 'student') {
        nextClasses = [];
        nextSubjects = [];
        nextTeacherType = null;
      } else if (targetRole === 'admin') {
        nextTeacherType = null;
      } else if (targetRole === 'teacher') {
        if (!['subject', 'class'].includes(nextTeacherType)) {
          nextTeacherType = 'subject';
        }
        if (nextTeacherType === 'class' && nextClassName && !nextClasses.includes(nextClassName)) {
          nextClasses.unshift(nextClassName);
        }
        if (!nextClassName && nextClasses.length > 0) {
          nextClassName = nextClasses[0];
        }
      }

      await env.DB.batch([
        env.DB.prepare(
          `UPDATE profiles
           SET account_status = 'active',
               role = ?,
               class_name = ?,
               division = ?,
               teacher_type = ?,
               assigned_classes = ?,
               assigned_subjects = ?,
               updated_at = CURRENT_TIMESTAMP
           WHERE id = ?`
        ).bind(
          targetRole,
          nextClassName,
          nextDivision,
          targetRole === 'teacher' ? nextTeacherType : null,
          JSON.stringify(nextClasses),
          JSON.stringify(nextSubjects),
          applicant.id
        ),
        env.DB.prepare(
          `INSERT INTO audit_logs (id, action, actor_id, details)
           VALUES (?, 'APPROVE_USER', ?, ?)`
        ).bind(generateId('log', 8), auth.user.id, `Approved ${applicant.full_name} (@${applicant.username}) with role ${targetRole}`),
      ]);

      let emailResult = null;
      if (applicant.email) {
        try {
          emailResult = await sendActivationEmail(env, {
            email: applicant.email,
            fullName: applicant.full_name,
            username: applicant.username,
            code: 'APPROVED',
            trackingToken: applicant.id,
          });
        } catch (mailErr) {
          console.error('Email dispatch error on approve:', mailErr);
        }
      }

      return successResponse({
        id: applicant.id,
        username: applicant.username,
        accountStatus: 'active',
        role: targetRole,
        teacherType: targetRole === 'teacher' ? nextTeacherType : null,
        assignedClasses: nextClasses,
        assignedSubjects: nextSubjects,
        email: applicant.email || null,
        emailDispatched: emailResult ? emailResult.success : false,
      }, `User @${applicant.username} approved as ${targetRole}! Portal is now unlocked.`);
    } catch (err) {
      return errorResponse(`Approve error: ${err.message}`, 500);
    }
  }

  // POST /api/admin/reject - Reject pending registration with reason
  if (path === '/api/admin/reject' && method === 'POST') {
    try {
      const body = await request.json();
      const targetId = body.userId || body.trackingToken || body.id;
      const reason = body.reason || 'Application details did not match school records';

      if (!targetId) return errorResponse('userId is required', 400);

      const target = await env.DB.prepare(
        `SELECT id, role, account_status, is_root_admin, username FROM profiles WHERE id = ? OR username = ?`
      ).bind(targetId, targetId).first();

      if (!target) return errorResponse('User not found', 404);
      if (target.is_root_admin === 1 || target.username === 'admin') {
        return errorResponse('Forbidden: Root Admin cannot be rejected.', 403);
      }
      if (target.account_status === 'active' && target.role === 'teacher' && !isCallerRoot) {
        return errorResponse('Forbidden: Only Lead Root Admin can disable an active Teacher.', 403);
      }
      if (target.role === 'admin' && !isCallerRoot) {
        return errorResponse('Forbidden: Only Lead Root Admin can modify another Admin.', 403);
      }

      await env.DB.batch([
        env.DB.prepare(
          `UPDATE profiles SET account_status = 'rejected', rejection_reason = ?, updated_at = CURRENT_TIMESTAMP
           WHERE id = ?`
        ).bind(reason, target.id),
        env.DB.prepare(
          `INSERT INTO audit_logs (id, action, actor_id, details)
           VALUES (?, 'REJECT_USER', ?, ?)`
        ).bind(generateId('log', 8), auth.user.id, `Rejected ${targetId}: ${reason}`),
      ]);

      return successResponse({}, 'Verification request marked as rejected');
    } catch (err) {
      return errorResponse(`Reject error: ${err.message}`, 500);
    }
  }

  // POST /api/admin/teacher-profile - Lead & Secondary Admins can adjust Teacher assignments
  if (path === '/api/admin/teacher-profile' && method === 'POST') {
    try {
      const body = await request.json();
      const { userId, teacherType, assignedClasses, assignedSubjects, className, division, teacherDesignation, teacherInfo } = body;
      if (!userId) return errorResponse('userId is required', 400);

      const target = await env.DB.prepare(
        `SELECT id, username, role, class_name, division, teacher_type, assigned_classes, assigned_subjects, teacher_designation, teacher_info
         FROM profiles WHERE id = ? OR username = ?`
      ).bind(userId, userId).first();

      if (!target) return errorResponse('Teacher record not found', 404);
      if (target.role !== 'teacher') return errorResponse('Target user is not a teacher', 400);

      const nextType = ['subject', 'class'].includes(teacherType) ? teacherType : (target.teacher_type || 'subject');
      const nextClasses = assignedClasses !== undefined ? parseStringList(assignedClasses) : parseStringList(target.assigned_classes);
      const nextSubjects = assignedSubjects !== undefined ? parseStringList(assignedSubjects) : parseStringList(target.assigned_subjects);
      const nextClassName = className !== undefined ? String(className).trim() : (nextClasses[0] || target.class_name);
      const nextDivision = division !== undefined ? String(division).trim().toUpperCase() : target.division;
      const nextDesig = teacherDesignation !== undefined ? String(teacherDesignation || '').trim().slice(0, 140) : (target.teacher_designation || '');
      const nextInfo = teacherInfo !== undefined ? String(teacherInfo || '').trim().slice(0, 600) : (target.teacher_info || '');

      if (nextType === 'class' && nextClassName && !nextClasses.includes(nextClassName)) {
        nextClasses.unshift(nextClassName);
      }

      await env.DB.batch([
        env.DB.prepare(
          `UPDATE profiles
           SET teacher_type = ?, assigned_classes = ?, assigned_subjects = ?, class_name = ?, division = ?,
               teacher_designation = ?, teacher_info = ?, updated_at = CURRENT_TIMESTAMP
           WHERE id = ?`
        ).bind(nextType, JSON.stringify(nextClasses), JSON.stringify(nextSubjects), nextClassName, nextDivision, nextDesig, nextInfo, target.id),
        env.DB.prepare(
          `INSERT INTO audit_logs (id, action, actor_id, details) VALUES (?, 'UPDATE_TEACHER_ASSIGNMENT', ?, ?)`
        ).bind(generateId('log', 8), auth.user.id, `Updated assignments for teacher @${target.username}`),
      ]);

      return successResponse({
        userId: target.id,
        teacherType: nextType,
        assignedClasses: nextClasses,
        assignedSubjects: nextSubjects,
        className: nextClassName,
        division: nextDivision,
        teacherDesignation: nextDesig,
        teacherInfo: nextInfo,
      }, `Teacher @${target.username} assignments updated!`);
    } catch (err) {
      return errorResponse(`Update teacher profile error: ${err.message}`, 500);
    }
  }

  // GET /api/admin/students - Search & filter full school roster (students, teachers, admins)
  if (path === '/api/admin/students' && method === 'GET') {
    const url = new URL(request.url);
    const search = url.searchParams.get('search') || '';
    const className = url.searchParams.get('className') || '';
    const status = url.searchParams.get('status') || '';
    const roleFilter = url.searchParams.get('role') || '';

    let query = `
      SELECT id, username, full_name, class_name, division, roll_number, email, role,
             teacher_type, assigned_classes, assigned_subjects, teacher_designation, teacher_info,
             allow_student_dms, account_status, is_root_admin, created_at
      FROM profiles
      WHERE 1=1
    `;
    const params = [];

    if (search) {
      query += ` AND (full_name LIKE ? OR username LIKE ? OR roll_number LIKE ?)`;
      params.push(`%${search}%`, `%${search}%`, `%${search}%`);
    }
    if (className) {
      query += ` AND class_name = ?`;
      params.push(className);
    }
    if (status) {
      query += ` AND account_status = ?`;
      params.push(status);
    }
    if (roleFilter) {
      query += ` AND role = ?`;
      params.push(roleFilter);
    }

    query += ` ORDER BY is_root_admin DESC, (CASE role WHEN 'admin' THEN 0 WHEN 'teacher' THEN 1 ELSE 2 END), class_name ASC, division ASC, CAST(roll_number AS INTEGER) ASC`;

    const { results } = await env.DB.prepare(query).bind(...params).all();
    return successResponse({ students: (results || []).map(sanitizeProfileRow) });
  }

  // POST /api/admin/student-status - Suspend or reactivate (Root Admin & Active Teachers protected!)
  if (path === '/api/admin/student-status' && method === 'POST') {
    try {
      const body = await request.json();
      const { studentId, status } = body;

      if (!studentId || !['active', 'suspended'].includes(status)) {
        return errorResponse('Valid studentId and status (active|suspended) required', 400);
      }

      const target = await env.DB.prepare(
        `SELECT id, username, role, is_root_admin FROM profiles WHERE id = ?`
      ).bind(studentId).first();

      if (!target) return errorResponse('User not found', 404);

      if (target.id === auth.user.id) {
        return errorResponse('You cannot suspend or modify your own account status', 400);
      }

      if (target.is_root_admin === 1 || target.username === 'admin') {
        return errorResponse('Forbidden: Root Lead Admin is permanently protected and cannot be suspended or disabled.', 403);
      }
      if (target.role === 'admin' && !isCallerRoot) {
        return errorResponse('Forbidden: Only the Lead Root Admin can suspend or reactivate Secondary Admins.', 403);
      }
      if (target.role === 'teacher' && !isCallerRoot) {
        return errorResponse('Forbidden: Only the Lead Root Admin (@admin) can suspend or reactivate Teachers.', 403);
      }

      await env.DB.batch([
        env.DB.prepare(
          `UPDATE profiles SET account_status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`
        ).bind(status, studentId),
        env.DB.prepare(
          `INSERT INTO audit_logs (id, action, actor_id, details)
           VALUES (?, 'UPDATE_USER_STATUS', ?, ?)`
        ).bind(generateId('log', 8), auth.user.id, `Set status to ${status} for ${studentId} (@${target.username})`),
      ]);

      return successResponse({ studentId, status }, `Account status updated to ${status}`);
    } catch (err) {
      return errorResponse(`Status update error: ${err.message}`, 500);
    }
  }

  // POST /api/admin/change-role - Lead Root Admin ONLY (promote/demote student, teacher, admin)
  if (path === '/api/admin/change-role' && method === 'POST') {
    try {
      const body = await request.json();
      const { userId, newRole, teacherType, assignedClasses, assignedSubjects, className, division, teacherDesignation } = body;

      if (!userId || !['student', 'teacher', 'admin'].includes(newRole)) {
        return errorResponse('Valid userId and newRole (student|teacher|admin) are required', 400);
      }

      if (!isCallerRoot) {
        return errorResponse('Forbidden: Only the Lead Root Admin (@admin) has authority to modify or demote user roles.', 403);
      }

      const target = await env.DB.prepare(
        `SELECT id, username, class_name, division, is_root_admin, teacher_type, assigned_classes, assigned_subjects, teacher_designation FROM profiles WHERE id = ? OR username = ?`
      ).bind(userId, userId).first();

      if (!target) return errorResponse('Target user not found', 404);

      if (target.is_root_admin === 1 || target.username === 'admin') {
        return errorResponse('Forbidden: Lead Root Admin role cannot be modified or demoted.', 403);
      }

      const nextTeacherType = newRole === 'teacher'
        ? (['subject', 'class'].includes(teacherType) ? teacherType : (target.teacher_type || 'subject'))
        : null;
      const nextClassesList = newRole === 'teacher'
        ? (assignedClasses !== undefined ? parseStringList(assignedClasses) : parseStringList(target.assigned_classes))
        : [];
      const nextSubjectsList = newRole === 'teacher'
        ? (assignedSubjects !== undefined ? parseStringList(assignedSubjects) : parseStringList(target.assigned_subjects))
        : [];
      const nextClassName = className !== undefined ? String(className).trim() : target.class_name;
      const nextDivision = division !== undefined ? String(division).trim().toUpperCase() : target.division;
      const nextDesig = newRole === 'teacher' && teacherDesignation !== undefined
        ? String(teacherDesignation).trim().slice(0, 140)
        : (target.teacher_designation || '');

      await env.DB.batch([
        env.DB.prepare(
          `UPDATE profiles
           SET role = ?, teacher_type = ?, assigned_classes = ?, assigned_subjects = ?,
               class_name = ?, division = ?, teacher_designation = ?, updated_at = CURRENT_TIMESTAMP
           WHERE id = ?`
        ).bind(newRole, nextTeacherType, JSON.stringify(nextClassesList), JSON.stringify(nextSubjectsList), nextClassName, nextDivision, nextDesig, target.id),
        env.DB.prepare(
          `INSERT INTO audit_logs (id, action, actor_id, details)
           VALUES (?, 'ROLE_CHANGED', ?, ?)`
        ).bind(generateId('log', 8), auth.user.id, `Changed role of @${target.username} to ${newRole}`),
      ]);

      return successResponse({ userId: target.id, newRole }, `User @${target.username} has been updated to ${newRole}!`);
    } catch (err) {
      return errorResponse(`Change role error: ${err.message}`, 500);
    }
  }

  // DELETE /api/admin/users/:id - Delete account (Teachers & Admins protected for Root Admin only)
  if (path.startsWith('/api/admin/users/') && method === 'DELETE') {
    const targetId = path.replace('/api/admin/users/', '').trim();
    if (!targetId) return errorResponse('User ID is required', 400);

    const target = await env.DB.prepare(
      `SELECT id, username, role, is_root_admin FROM profiles WHERE id = ?`
    ).bind(targetId).first();

    if (!target) return errorResponse('User not found', 404);
    if (target.id === auth.user.id) return errorResponse('You cannot delete your own account', 400);
    if (target.is_root_admin === 1 || target.username === 'admin') {
      return errorResponse('Forbidden: Lead Root Admin cannot be deleted.', 403);
    }
    if ((target.role === 'teacher' || target.role === 'admin') && !isCallerRoot) {
      return errorResponse('Forbidden: Only the Lead Root Admin (@admin) can delete Teachers or Admins.', 403);
    }

    // Collect & clean GitHub Release assets owned by user's notes, messages, or created groups before cascade delete
    const [userNoteAssets, userMsgAssets, userGrpAssets] = await Promise.all([
      env.DB.prepare(`SELECT github_asset_id FROM notes WHERE uploader_id = ? AND github_asset_id IS NOT NULL`).bind(target.id).all(),
      env.DB.prepare(`SELECT github_asset_id FROM messages WHERE sender_id = ? AND github_asset_id IS NOT NULL`).bind(target.id).all(),
      env.DB.prepare(`SELECT cai.github_asset_id FROM chat_attachment_index cai JOIN chat_groups cg ON cai.channel = ('grp_' || cg.id) WHERE cg.creator_id = ? AND cai.github_asset_id IS NOT NULL`).bind(target.id).all().catch(() => ({ results: [] })),
    ]);
    for (const row of [...(userNoteAssets.results || []), ...(userMsgAssets.results || []), ...(userGrpAssets.results || [])]) {
      await deleteGitHubAsset(env, row.github_asset_id);
    }

    // Foreign-key-safe cleanup across all tables referencing profiles(id)
    const cleanupStmts = [
      env.DB.prepare(`DELETE FROM sessions WHERE user_id = ?`).bind(target.id),
      env.DB.prepare(`DELETE FROM note_reports WHERE reporter_id = ? OR note_id IN (SELECT id FROM notes WHERE uploader_id = ?)`).bind(target.id, target.id),
      env.DB.prepare(`DELETE FROM note_files WHERE note_id IN (SELECT id FROM notes WHERE uploader_id = ?)`).bind(target.id),
      env.DB.prepare(`DELETE FROM notes WHERE uploader_id = ?`).bind(target.id),
      env.DB.prepare(`DELETE FROM poll_votes WHERE user_id = ? OR poll_id IN (SELECT id FROM polls WHERE creator_id = ?)`).bind(target.id, target.id),
      env.DB.prepare(`DELETE FROM polls WHERE creator_id = ?`).bind(target.id),
      env.DB.prepare(`DELETE FROM answers WHERE author_id = ? OR question_id IN (SELECT id FROM questions WHERE author_id = ?)`).bind(target.id, target.id),
      env.DB.prepare(`DELETE FROM questions WHERE author_id = ?`).bind(target.id),
      env.DB.prepare(`UPDATE announcements SET author_id = ? WHERE author_id = ?`).bind(auth.user.id, target.id),
      env.DB.prepare(`UPDATE exams SET created_by = ? WHERE created_by = ?`).bind(auth.user.id, target.id),
      env.DB.prepare(`DELETE FROM message_attachment_chunks WHERE message_id IN (SELECT id FROM messages WHERE sender_id = ?)`).bind(target.id),
      env.DB.prepare(`DELETE FROM message_attachments WHERE message_id IN (SELECT id FROM messages WHERE sender_id = ?)`).bind(target.id),
      env.DB.prepare(`DELETE FROM messages WHERE sender_id = ?`).bind(target.id),
      env.DB.prepare(`DELETE FROM direct_chats WHERE user1_id = ? OR user2_id = ? OR requested_by = ?`).bind(target.id, target.id, target.id),
      env.DB.prepare(`DELETE FROM group_members WHERE user_id = ?`).bind(target.id),
      env.DB.prepare(`DELETE FROM chat_groups WHERE creator_id = ?`).bind(target.id),
      env.DB.prepare(`DELETE FROM quiz_attempts WHERE student_id = ? OR quiz_id IN (SELECT id FROM quizzes WHERE teacher_id = ?)`).bind(target.id, target.id),
      env.DB.prepare(`DELETE FROM quizzes WHERE teacher_id = ?`).bind(target.id),
      env.DB.prepare(`DELETE FROM lessons WHERE teacher_id = ?`).bind(target.id),
      env.DB.prepare(`DELETE FROM homework WHERE teacher_id = ?`).bind(target.id),
      env.DB.prepare(`DELETE FROM profiles WHERE id = ?`).bind(target.id),
      env.DB.prepare(
        `INSERT INTO audit_logs (id, action, actor_id, details) VALUES (?, 'DELETE_USER', ?, ?)`
      ).bind(generateId('log', 8), auth.user.id, `Deleted user @${target.username} (${target.role})`),
    ];
    await runBatchedStatements(env, cleanupStmts, 20);

    return successResponse({ id: target.id }, `User @${target.username} removed`);
  }

  // GET /api/admin/stats - Dashboard overview metrics
  if (path === '/api/admin/stats' && method === 'GET') {
    const [pendingAll, totalStudents, totalTeachers, totalNotes, totalQuestions, activePolls, totalExams, totalLessons, totalQuizzes] = await Promise.all([
      env.DB.prepare(`SELECT COUNT(*) as count FROM profiles WHERE account_status = 'pending'`).first(),
      env.DB.prepare(`SELECT COUNT(*) as count FROM profiles WHERE role = 'student' AND account_status = 'active'`).first(),
      env.DB.prepare(`SELECT COUNT(*) as count FROM profiles WHERE role = 'teacher' AND account_status = 'active'`).first().catch(() => ({ count: 0 })),
      env.DB.prepare(`SELECT COUNT(*) as count FROM notes`).first(),
      env.DB.prepare(`SELECT COUNT(*) as count FROM questions`).first(),
      env.DB.prepare(`SELECT COUNT(*) as count FROM polls`).first(),
      env.DB.prepare(`SELECT COUNT(*) as count FROM exams`).first().catch(() => ({ count: 0 })),
      env.DB.prepare(`SELECT COUNT(*) as count FROM lessons`).first().catch(() => ({ count: 0 })),
      env.DB.prepare(`SELECT COUNT(*) as count FROM quizzes`).first().catch(() => ({ count: 0 })),
    ]);

    return successResponse({
      stats: {
        pendingRegistrations: pendingAll ? pendingAll.count : 0,
        totalStudents: totalStudents ? totalStudents.count : 0,
        totalTeachers: totalTeachers ? totalTeachers.count : 0,
        totalNotes: totalNotes ? totalNotes.count : 0,
        totalQuestions: totalQuestions ? totalQuestions.count : 0,
        totalPolls: activePolls ? activePolls.count : 0,
        totalExams: totalExams ? totalExams.count : 0,
        totalLessons: totalLessons ? totalLessons.count : 0,
        totalQuizzes: totalQuizzes ? totalQuizzes.count : 0,
      }
    });
  }

  // GET /api/admin/audit-logs - Recent administrative & faculty actions + encrypted archive index
  if (path === '/api/admin/audit-logs' && method === 'GET') {
    const { results } = await env.DB.prepare(
      `SELECT l.id, l.action, l.actor_id, l.details,
              strftime('%Y-%m-%dT%H:%M:%SZ', l.created_at) as created_at,
              p.full_name as actor_name, p.username as actor_username, p.role as actor_role, p.is_root_admin as actor_is_root_admin
       FROM audit_logs l
       LEFT JOIN profiles p ON l.actor_id = p.id
       ORDER BY l.created_at DESC, l.rowid DESC
       LIMIT 80`
    ).all();
    let archives = [];
    try {
      const { results: archRows } = await env.DB.prepare(
        `SELECT id, archive_date as archiveDate, repo_path as repoPath, raw_url as rawUrl,
                enc_key as encKey, enc_iv as encIv, log_count as logCount,
                strftime('%Y-%m-%dT%H:%M:%SZ', created_at) as createdAt
         FROM audit_archives
         ORDER BY created_at DESC, rowid DESC
         LIMIT 25`
      ).all();
      archives = archRows || [];
    } catch { archives = []; }
    return successResponse({ logs: results || [], archives });
  }

  // GET /api/admin/audit-archives/:id/raw - Stream encrypted .enc.txt audit archive (Admin-only)
  if (path.startsWith('/api/admin/audit-archives/') && path.endsWith('/raw') && method === 'GET') {
    const archiveId = path.split('/')[4];
    const archive = await env.DB.prepare(`SELECT * FROM audit_archives WHERE id = ?`).bind(archiveId).first();
    if (!archive) return errorResponse('Audit archive not found', 404);
    try {
      const ghRes = await streamRawRepoFile(env, archive.raw_url, archive.repo_path);
      if (!ghRes.ok) {
        return errorResponse(`Failed to fetch audit archive (${ghRes.status})`, 502);
      }
      const txt = await ghRes.text();
      return new Response(txt, {
        headers: {
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'public, max-age=86400',
          ...corsHeaders(),
        },
      });
    } catch (err) {
      return errorResponse(`Audit archive stream error: ${err.message}`, 500);
    }
  }

  // GET /api/admin/settings
  if (path === '/api/admin/settings' && method === 'GET') {
    const { results } = await env.DB.prepare(`SELECT * FROM school_settings`).all();
    const settingsMap = {};
    (results || []).forEach(r => { settingsMap[r.key] = r.value; });
    return successResponse({ settings: settingsMap });
  }

  // POST /api/admin/settings
  if (path === '/api/admin/settings' && method === 'POST') {
    try {
      const body = await request.json();
      const { key, value } = body;
      const cleanKey = String(key || '').trim();
      const cleanVal = String(value || '').trim();
      if (!cleanKey || !cleanVal) return errorResponse('key and value are required');

      await env.DB.prepare(
        `INSERT INTO school_settings (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`
      ).bind(cleanKey, cleanVal).run();

      return successResponse({ key: cleanKey, value: cleanVal }, `Setting '${cleanKey}' updated to '${cleanVal}'`);
    } catch (err) {
      return errorResponse(`Settings error: ${err.message}`, 500);
    }
  }

  // GET /api/admin/storage/status - Phase 7 Zero-Bloat D1 vs GitHub Releases metrics
  if (path === '/api/admin/storage/status' && method === 'GET') {
    try {
      const storage = await getStorageStats(env);
      return successResponse({ storage });
    } catch (err) {
      return errorResponse(`Storage stats error: ${err.message}`, 500);
    }
  }

  // POST /api/admin/storage/migrate - Immediately migrate D1 files -> Releases & archive chat/audit -> GitHub repo
  if (path === '/api/admin/storage/migrate' && method === 'POST') {
    try {
      const fileMigration = await migratePendingStorageToGitHub(env, { maxItems: 25, includeLegacy: true });
      const repoArchive = await archiveChatAndAuditToGitHub(env, { forceAll: true });
      const storage = await getStorageStats(env);
      const skipped = fileMigration.skipped && repoArchive.skipped;
      return successResponse(
        { migration: fileMigration, archive: repoArchive, storage },
        skipped ? fileMigration.reason : 'Full storage migration & encrypted archive complete'
      );
    } catch (err) {
      return errorResponse(`Storage migration error: ${err.message}`, 500);
    }
  }

  return errorResponse('Admin route not found', 404);
}
