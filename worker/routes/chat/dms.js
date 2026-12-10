/**
 * WhatsApp-Style 1-on-1 Direct Message Routes
 * Instant intro messaging (up to 5 messages), Save / Block controls, and Invitation Gate.
 */

import { errorResponse, successResponse, safeDecodeParam } from '../../utils/response.js';
import { generateId } from '../../auth/crypto.js';
import { authenticate } from '../../auth/middleware.js';
import { broadcastChatEvent } from './ws.js';
import { emitNotification } from '../../utils/webPush.js';

export const INTRO_MESSAGE_LIMIT = 5;

export function parseDmId(channel) {
  if (!channel) return null;
  let clean = String(channel);
  while (clean.startsWith('dm_')) {
    clean = clean.substring(3);
  }
  return clean ? `dm_${clean}` : null;
}

export function normalizeDmStatus(status) {
  if (status === 'pending') return 'unverified';
  if (status === 'accepted') return 'saved';
  if (status === 'rejected') return 'blocked';
  return status || 'unverified';
}

export function resolveEffectiveBlocker(dm) {
  if (!dm) return null;
  if (dm.blocked_by) return dm.blocked_by;
  if (dm.status === 'rejected' || dm.status === 'blocked') {
    return dm.requested_by === dm.user1_id ? dm.user2_id : dm.user1_id;
  }
  return null;
}

function formatPartner(row, prefix = '') {
  const isRoot = (prefix ? row[`${prefix}root`] : row.is_root_admin) === 1 ||
    (prefix ? row[`${prefix}username`] : row.username) === 'admin';
  const role = prefix ? row[`${prefix}role`] : row.role;
  const hideAcademic = isRoot || role === 'admin';
  return {
    id: prefix ? row[`${prefix}id`] : row.id,
    username: prefix ? row[`${prefix}username`] : row.username,
    fullName: prefix ? row[`${prefix}name`] : row.full_name,
    className: hideAcademic ? '' : ((prefix ? row[`${prefix}class`] : row.class_name) || ''),
    division: hideAcademic ? '' : ((prefix ? row[`${prefix}division`] : row.division) || ''),
    rollNumber: hideAcademic ? '' : ((prefix ? row[`${prefix}roll`] : row.roll_number) || ''),
    role,
    teacherType: (prefix ? row[`${prefix}teacher_type`] : row.teacher_type) || null,
    teacherDesignation: (prefix ? row[`${prefix}teacher_designation`] : row.teacher_designation) || '',
    isRootAdmin: isRoot,
  };
}

function buildDmStatePayload(dm, userId, partner = null) {
  const status = normalizeDmStatus(dm.status);
  const blockerId = (status === 'blocked' || status === 'invite_pending')
    ? resolveEffectiveBlocker(dm)
    : (dm.blocked_by || null);
  const unverifiedCount = Number(dm.unverified_count || 0);
  return {
    id: dm.id,
    ...(partner ? { partner } : {}),
    status,
    requestedByMe: dm.requested_by === userId,
    blockedByMe: Boolean(blockerId && blockerId === userId),
    blockedBy: blockerId,
    unverifiedCount,
    introLimit: INTRO_MESSAGE_LIMIT,
    introRemaining: status === 'unverified'
      ? Math.max(0, INTRO_MESSAGE_LIMIT - unverifiedCount)
      : (status === 'saved' ? INTRO_MESSAGE_LIMIT : 0),
    savedAt: dm.saved_at || null,
  };
}

async function lookupTargetProfile(env, { targetUserId, targetUsername, query }) {
  const selectCols = `id, username, full_name, class_name, division, roll_number, role, teacher_type, teacher_designation, is_root_admin, allow_student_dms`;
  if (targetUserId) {
    return await env.DB.prepare(
      `SELECT ${selectCols} FROM profiles WHERE id = ? AND account_status = 'active'`
    ).bind(String(targetUserId).trim()).first();
  }

  const cleanQuery = String(targetUsername || query || '').trim();
  if (!cleanQuery) return null;

  const cleanHandle = cleanQuery.replace(/^@/, '').toLowerCase();
  if (cleanHandle) {
    const byUsername = await env.DB.prepare(
      `SELECT ${selectCols} FROM profiles WHERE LOWER(username) = ? AND account_status = 'active'`
    ).bind(cleanHandle).first();
    if (byUsername) return byUsername;
  }

  if (/^\d+$/.test(cleanQuery)) {
    const byRoll = await env.DB.prepare(
      `SELECT ${selectCols} FROM profiles WHERE roll_number = ? AND account_status = 'active'`
    ).bind(cleanQuery).first();
    if (byRoll) return byRoll;
  }

  return await env.DB.prepare(
    `SELECT ${selectCols} FROM profiles WHERE id = ? AND account_status = 'active'`
  ).bind(cleanQuery).first();
}

export async function handleDmRoutes(request, env, path, method, ctx = null) {
  // GET /api/chat/dms - List all direct chats for current user
  if (path === '/api/chat/dms' && method === 'GET') {
    const auth = await authenticate(request, env);
    if (auth.error) return auth.error;

    const { results } = await env.DB.prepare(`
      SELECT dc.id, dc.user1_id, dc.user2_id, dc.status, dc.requested_by, dc.blocked_by,
             dc.unverified_count, dc.saved_at, dc.created_at, dc.updated_at,
             p1.id as u1_id, p1.username as u1_username, p1.full_name as u1_name, p1.class_name as u1_class,
             p1.division as u1_division, p1.roll_number as u1_roll, p1.role as u1_role,
             p1.teacher_type as u1_teacher_type, p1.teacher_designation as u1_teacher_designation, p1.is_root_admin as u1_root,
             p2.id as u2_id, p2.username as u2_username, p2.full_name as u2_name, p2.class_name as u2_class,
             p2.division as u2_division, p2.roll_number as u2_roll, p2.role as u2_role,
             p2.teacher_type as u2_teacher_type, p2.teacher_designation as u2_teacher_designation, p2.is_root_admin as u2_root,
             (SELECT content FROM messages WHERE channel IN (dc.id, 'dm_' || dc.id) ORDER BY created_at DESC, rowid DESC LIMIT 1) as last_message,
             (SELECT strftime('%Y-%m-%dT%H:%M:%SZ', created_at) FROM messages WHERE channel IN (dc.id, 'dm_' || dc.id) ORDER BY created_at DESC, rowid DESC LIMIT 1) as last_message_time
      FROM direct_chats dc
      JOIN profiles p1 ON dc.user1_id = p1.id
      JOIN profiles p2 ON dc.user2_id = p2.id
      WHERE dc.user1_id = ? OR dc.user2_id = ?
      ORDER BY dc.updated_at DESC
    `).bind(auth.user.id, auth.user.id).all();

    const dms = (results || []).map(r => {
      const isUser1 = r.user1_id === auth.user.id;
      const partner = formatPartner(r, isUser1 ? 'u2_' : 'u1_');
      return {
        ...buildDmStatePayload(r, auth.user.id, partner),
        lastMessage: r.last_message || null,
        lastMessageTime: r.last_message_time || r.created_at,
        updatedAt: r.updated_at,
      };
    });

    return successResponse({ dms });
  }

  // POST /api/chat/dms/request & alias /api/chat/dms/start - Start or open direct 1-on-1 chat immediately
  if ((path === '/api/chat/dms/request' || path === '/api/chat/dms/start') && method === 'POST') {
    const auth = await authenticate(request, env);
    if (auth.error) return auth.error;

    let body = {};
    try {
      body = await request.json();
    } catch {
      return errorResponse('Invalid JSON payload', 400);
    }

    try {
      const target = await lookupTargetProfile(env, body || {});

      if (!target) {
        return errorResponse('User not found in school directory', 404);
      }
      if (target.id === auth.user.id) {
        return errorResponse('You cannot start a direct chat with yourself', 400);
      }
      if (target.role === 'teacher' && target.allow_student_dms === 0 && auth.user.role === 'student') {
        return errorResponse('This teacher has disabled student direct messages in their privacy settings.', 403);
      }

      const partnerObj = formatPartner(target);
      const [u1, u2] = [auth.user.id, target.id].sort();
      const existing = await env.DB.prepare(
        `SELECT * FROM direct_chats WHERE user1_id = ? AND user2_id = ?`
      ).bind(u1, u2).first();

      if (existing) {
        if (existing.status === 'pending') {
          await env.DB.prepare(
            `UPDATE direct_chats
             SET status = 'unverified', blocked_by = NULL, unverified_count = 0, updated_at = CURRENT_TIMESTAMP
             WHERE id = ? AND status = 'pending'`
          ).bind(existing.id).run();
          existing.status = 'unverified';
          existing.blocked_by = null;
          existing.unverified_count = 0;

          broadcastChatEvent({
            type: 'dm_updated',
            dmId: existing.id,
            channel: parseDmId(existing.id),
            status: 'unverified',
            requestedBy: existing.requested_by,
            blockedBy: null,
            unverifiedCount: 0,
            actorId: auth.user.id,
          }, new Set([auth.user.id, target.id]));
        }
        const payload = buildDmStatePayload(existing, auth.user.id, partnerObj);
        const msgMap = {
          saved: 'Direct chat is saved and active.',
          unverified: `Direct chat with ${target.full_name} is open (${payload.introRemaining}/${INTRO_MESSAGE_LIMIT} intro messages left).`,
          blocked: payload.blockedByMe
            ? `You blocked ${target.full_name}. Unblock to resume messaging.`
            : `${target.full_name} blocked this chat. Send an invitation to reconnect.`,
          invite_pending: 'Chat invitation is awaiting approval.',
        };
        return successResponse(payload, msgMap[payload.status] || 'Direct chat opened');
      }

      const dmId = generateId('dm', 8);
      await env.DB.prepare(
        `INSERT INTO direct_chats (id, user1_id, user2_id, status, requested_by, blocked_by, unverified_count)
         VALUES (?, ?, ?, 'unverified', ?, NULL, 0)`
      ).bind(dmId, u1, u2, auth.user.id).run();

      broadcastChatEvent({
        type: 'dm_updated',
        dmId,
        channel: parseDmId(dmId),
        status: 'unverified',
        requestedBy: auth.user.id,
        blockedBy: null,
        unverifiedCount: 0,
        actorId: auth.user.id,
      }, new Set([auth.user.id, target.id]));

      return successResponse({
        id: dmId,
        status: 'unverified',
        requestedByMe: true,
        blockedByMe: false,
        blockedBy: null,
        unverifiedCount: 0,
        introLimit: INTRO_MESSAGE_LIMIT,
        introRemaining: INTRO_MESSAGE_LIMIT,
        savedAt: null,
        partner: partnerObj,
      }, `Direct chat started with ${target.full_name}. You can message immediately.`, 201);
    } catch (err) {
      return errorResponse(`Direct chat error: ${err.message}`, 500);
    }
  }

  // POST /api/chat/dms/:id/{save|accept|block|reject|decline|unblock|invite}
  const cleanPath = path.replace(/\/+$/, '');
  const parts = cleanPath.split('/');
  if (path.startsWith('/api/chat/dms/') && parts.length === 6 && method === 'POST') {
    const auth = await authenticate(request, env);
    if (auth.error) return auth.error;

    const dmIdParam = safeDecodeParam(parts[4]);
    const action = parts[5];
    const supportedActions = new Set(['save', 'accept', 'block', 'reject', 'decline', 'unblock', 'invite']);
    if (!supportedActions.has(action)) {
      return null;
    }
    if (!dmIdParam || !parseDmId(dmIdParam)) {
      return errorResponse('Invalid direct chat ID', 400);
    }

    const canonicalParam = parseDmId(dmIdParam) || dmIdParam;
    const dm = await env.DB.prepare(
      `SELECT * FROM direct_chats WHERE id = ? OR id = ?`
    ).bind(dmIdParam, canonicalParam).first();
    if (!dm) return errorResponse('Direct chat conversation not found', 404);

    if (dm.user1_id !== auth.user.id && dm.user2_id !== auth.user.id) {
      return errorResponse('Forbidden: You are not a participant in this conversation', 403);
    }

    const otherUserId = dm.user1_id === auth.user.id ? dm.user2_id : dm.user1_id;
    const targetUsers = new Set([dm.user1_id, dm.user2_id]);
    const status = normalizeDmStatus(dm.status);
    const effectiveBlocker = resolveEffectiveBlocker(dm);
    const channel = parseDmId(dm.id);

    if (action === 'save' || action === 'accept') {
      if (status === 'saved') {
        return successResponse({
          id: dm.id,
          status: 'saved',
          requestedByMe: dm.requested_by === auth.user.id,
          blockedBy: null,
          blockedByMe: false,
          unverifiedCount: 0,
          introLimit: INTRO_MESSAGE_LIMIT,
          introRemaining: INTRO_MESSAGE_LIMIT,
          savedAt: dm.saved_at || null,
        }, 'Chat is already saved.');
      }

      if (status === 'unverified') {
        if (dm.requested_by === auth.user.id) {
          return errorResponse('Forbidden: Only the recipient can save or accept an incoming chat.', 403);
        }
      } else if (status === 'blocked' || status === 'invite_pending') {
        if (effectiveBlocker !== auth.user.id) {
          return errorResponse('Forbidden: Only the user who blocked this chat can accept or unblock it.', 403);
        }
      }

      await env.DB.prepare(
        `UPDATE direct_chats
         SET status = 'saved', blocked_by = NULL, unverified_count = 0,
             saved_at = COALESCE(saved_at, CURRENT_TIMESTAMP), updated_at = CURRENT_TIMESTAMP
         WHERE id = ?`
      ).bind(dm.id).run();

      broadcastChatEvent({
        type: 'dm_updated',
        dmId: dm.id,
        channel,
        status: 'saved',
        requestedBy: dm.requested_by,
        blockedBy: null,
        unverifiedCount: 0,
        actorId: auth.user.id,
      }, targetUsers);

      await emitNotification(env, ctx, {
        id: `notif_dmsave_${dm.id}_${Date.now()}`,
        category: 'chat',
        title: `Direct Chat Saved • ${auth.user.fullName}`,
        body: `${auth.user.fullName} (@${auth.user.username}) saved your direct chat`,
        url: `/dashboard/chat.html?dm=${encodeURIComponent(dm.id)}`,
        channel,
        targetClass: null,
        actorId: auth.user.id,
        createdAt: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
      }, { targetUsers: new Set([otherUserId]), excludeUserId: auth.user.id });

      return successResponse({
        id: dm.id,
        status: 'saved',
        blockedBy: null,
        blockedByMe: false,
        unverifiedCount: 0,
        introLimit: INTRO_MESSAGE_LIMIT,
        introRemaining: INTRO_MESSAGE_LIMIT,
      }, 'Chat saved! Permanent direct messaging is now active.');
    }

    if (action === 'block' || action === 'reject' || action === 'decline') {
      if ((status === 'blocked' || status === 'invite_pending') && effectiveBlocker && effectiveBlocker !== auth.user.id) {
        return errorResponse('Forbidden: This chat is already blocked by the other participant.', 403);
      }

      await env.DB.prepare(
        `UPDATE direct_chats
         SET status = 'blocked', blocked_by = ?, unverified_count = 0, updated_at = CURRENT_TIMESTAMP
         WHERE id = ?`
      ).bind(auth.user.id, dm.id).run();

      broadcastChatEvent({
        type: 'dm_updated',
        dmId: dm.id,
        channel,
        status: 'blocked',
        requestedBy: dm.requested_by,
        blockedBy: auth.user.id,
        unverifiedCount: 0,
        actorId: auth.user.id,
      }, targetUsers);

      return successResponse({
        id: dm.id,
        status: 'blocked',
        blockedBy: auth.user.id,
        blockedByMe: true,
        unverifiedCount: 0,
      }, 'Chat blocked. No new messages can be sent until an invitation is accepted.');
    }

    if (action === 'unblock') {
      if (status === 'saved') {
        return successResponse({
          id: dm.id,
          status: 'saved',
          blockedBy: null,
          blockedByMe: false,
          unverifiedCount: 0,
          introLimit: INTRO_MESSAGE_LIMIT,
          introRemaining: INTRO_MESSAGE_LIMIT,
        }, 'Chat is already active.');
      }
      if (status !== 'blocked' && status !== 'invite_pending') {
        return errorResponse('Chat is not blocked.', 400);
      }
      if (effectiveBlocker !== auth.user.id) {
        return errorResponse('Forbidden: Only the user who blocked this chat can unblock it.', 403);
      }

      await env.DB.prepare(
        `UPDATE direct_chats
         SET status = 'saved', blocked_by = NULL, unverified_count = 0,
             saved_at = COALESCE(saved_at, CURRENT_TIMESTAMP), updated_at = CURRENT_TIMESTAMP
         WHERE id = ?`
      ).bind(dm.id).run();

      broadcastChatEvent({
        type: 'dm_updated',
        dmId: dm.id,
        channel,
        status: 'saved',
        requestedBy: dm.requested_by,
        blockedBy: null,
        unverifiedCount: 0,
        actorId: auth.user.id,
      }, targetUsers);

      await emitNotification(env, ctx, {
        id: `notif_dmunblock_${dm.id}_${Date.now()}`,
        category: 'chat',
        title: `Chat Unlocked • ${auth.user.fullName}`,
        body: `${auth.user.fullName} (@${auth.user.username}) unblocked and saved your chat`,
        url: `/dashboard/chat.html?dm=${encodeURIComponent(dm.id)}`,
        channel,
        targetClass: null,
        actorId: auth.user.id,
        createdAt: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
      }, { targetUsers: new Set([otherUserId]), excludeUserId: auth.user.id });

      return successResponse({
        id: dm.id,
        status: 'saved',
        blockedBy: null,
        blockedByMe: false,
        unverifiedCount: 0,
        introLimit: INTRO_MESSAGE_LIMIT,
        introRemaining: INTRO_MESSAGE_LIMIT,
      }, 'Chat unblocked and saved! Permanent messaging resumed.');
    }

    if (action === 'invite') {
      if (status === 'invite_pending') {
        return errorResponse('An invitation is already pending approval.', 409);
      }
      if (status !== 'blocked') {
        return errorResponse('Invitations can only be sent when a chat is blocked.', 400);
      }
      if (effectiveBlocker === auth.user.id) {
        return errorResponse('You blocked this chat. Use Unblock & Save to resume messaging.', 400);
      }

      const partnerProf = await env.DB.prepare(
        `SELECT role, allow_student_dms FROM profiles WHERE id = ?`
      ).bind(otherUserId).first();
      if (partnerProf && partnerProf.role === 'teacher' && partnerProf.allow_student_dms === 0 && auth.user.role === 'student') {
        return errorResponse('This teacher has disabled student direct messages in their privacy settings.', 403);
      }

      const invRes = await env.DB.prepare(
        `UPDATE direct_chats
         SET status = 'invite_pending', requested_by = ?, blocked_by = ?, updated_at = CURRENT_TIMESTAMP
         WHERE id = ? AND status IN ('blocked', 'rejected')`
      ).bind(auth.user.id, effectiveBlocker, dm.id).run();
      const invChanges = invRes?.meta?.changes ?? invRes?.changes ?? 0;
      if (invChanges === 0) {
        return errorResponse('Chat state changed; invitation could not be sent.', 409);
      }

      broadcastChatEvent({
        type: 'dm_updated',
        dmId: dm.id,
        channel,
        status: 'invite_pending',
        requestedBy: auth.user.id,
        blockedBy: effectiveBlocker,
        unverifiedCount: 0,
        actorId: auth.user.id,
      }, targetUsers);

      await emitNotification(env, ctx, {
        id: `notif_dminv_${dm.id}_${Date.now()}`,
        category: 'chat',
        title: `Chat Invitation • ${auth.user.fullName}`,
        body: `${auth.user.fullName} (@${auth.user.username}) sent a chat invitation`,
        url: `/dashboard/chat.html?dm=${encodeURIComponent(dm.id)}`,
        channel,
        targetClass: null,
        actorId: auth.user.id,
        createdAt: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
      }, { targetUsers: new Set([effectiveBlocker]), excludeUserId: auth.user.id });

      return successResponse({
        id: dm.id,
        status: 'invite_pending',
        requestedByMe: true,
        blockedBy: effectiveBlocker,
        blockedByMe: false,
      }, 'Invitation sent! Messaging will resume once accepted.');
    }
  }

  return null;
}
