/**
 * Comprehensive Verification Suite: WhatsApp-Style Direct Messaging & Full Wiring
 */

import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { archiveChatAndAuditToGitHub, decryptRepoTxtArchive } from '../worker/utils/githubStorage.js';

async function api(worker, mockEnv, path, method = 'GET', token = null, body = null) {
  const headers = {};
  if (token) headers['Authorization'] = `Bearer ${token}`;
  if (body !== null) headers['Content-Type'] = 'application/json';
  return await worker.fetch(new Request(`http://localhost${path}`, {
    method,
    headers,
    body: body !== null ? JSON.stringify(body) : undefined,
  }), mockEnv);
}

export async function runWhatsappDmTests({ worker, mockEnv, db, adminToken }) {
  console.log('\n--- Running WhatsApp-Style Direct Messaging & Wiring Tests ---');

  const assertCheck = (label, condition) => {
    console.log(`✓ [${label}]:`, condition ? 'PASS' : 'FAIL');
    if (!condition) throw new Error(`WhatsApp DM test failed: ${label}`);
  };

  // Register three fresh students & one teacher for isolated deterministic testing
  let ipSeq = 10;
  const registerAndApprove = async (payload) => {
    const ip = `10.98.0.${ipSeq++}`;
    const rReg = await worker.fetch(new Request('http://localhost/api/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': ip },
      body: JSON.stringify(payload),
    }), mockEnv);
    const dReg = await rReg.json();
    const uid = dReg.user?.id || dReg.id;
    if (!uid) throw new Error(`Registration failed for ${payload.username}: ${JSON.stringify(dReg)}`);
    const rApp = await api(worker, mockEnv, '/api/admin/approve', 'POST', adminToken, { userId: uid });
    if (rApp.status !== 200) throw new Error(`Approve failed for ${payload.username}: ${rApp.status}`);
    const rLog = await worker.fetch(new Request('http://localhost/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': ip },
      body: JSON.stringify({ username: payload.username, password: payload.password }),
    }), mockEnv);
    const dLog = await rLog.json();
    return { id: uid, token: dLog.token, user: dLog.user };
  };

  const alice = await registerAndApprove({
    username: 'alice_wa_dm',
    password: 'waPassword123',
    fullName: 'Alice Sharma',
    className: 'Class 10',
    division: 'A',
    rollNumber: '9101',
    role: 'student',
  });
  const bob = await registerAndApprove({
    username: 'bob_wa_dm',
    password: 'waPassword123',
    fullName: 'Bob Deshmukh',
    className: 'Class 10',
    division: 'B',
    rollNumber: '9102',
    role: 'student',
  });
  const carol = await registerAndApprove({
    username: 'carol_wa_dm',
    password: 'waPassword123',
    fullName: 'Carol Patel',
    className: 'Class 9',
    division: 'A',
    rollNumber: '9103',
    role: 'student',
  });
  const teacher = await registerAndApprove({
    username: 'prof_wa_dm',
    password: 'waPassword123',
    fullName: 'Prof. Mehta',
    className: 'Class 10',
    division: 'A',
    rollNumber: '',
    role: 'teacher',
    teacherType: 'subject',
    assignedClasses: ['Class 10'],
    assignedSubjects: ['Mathematics'],
    teacherDesignation: 'Senior Maths Faculty',
  });

  // 1. Lookup & Start DM via @username, Roll Number, and userId -> returns original fullName & 'unverified'
  const rStartHandle = await api(worker, mockEnv, '/api/chat/dms/start', 'POST', alice.token, {
    query: '@bob_wa_dm',
  });
  const dStartHandle = await rStartHandle.json();
  const dmAbId = dStartHandle.id;

  const rStartRoll = await api(worker, mockEnv, '/api/chat/dms/request', 'POST', alice.token, {
    query: '9102',
  });
  const dStartRoll = await rStartRoll.json();

  const rStartUid = await api(worker, mockEnv, '/api/chat/dms/start', 'POST', alice.token, {
    targetUserId: bob.id,
  });
  const dStartUid = await rStartUid.json();

  assertCheck(
    'WA-DM 1 - Start via @handle, Roll #, & userId returns unverified + Original Name',
    rStartHandle.status === 201 &&
    dStartHandle.status === 'unverified' &&
    dStartHandle.partner?.fullName === 'Bob Deshmukh' &&
    dStartHandle.partner?.username === 'bob_wa_dm' &&
    dStartRoll.id === dmAbId &&
    dStartUid.id === dmAbId
  );

  // 2. Immediate messaging WITHOUT acceptance up to 5 intro messages; 6th returns 403
  const introStatuses = [];
  for (let i = 1; i <= 5; i++) {
    const r = await api(worker, mockEnv, '/api/chat/messages', 'POST', alice.token, {
      channel: `dm_${dmAbId}`,
      content: `Intro message #${i}`,
    });
    introStatuses.push(r.status);
  }
  const rSixth = await api(worker, mockEnv, '/api/chat/messages', 'POST', alice.token, {
    channel: `dm_${dmAbId}`,
    content: 'Intro message #6 should be gated',
  });
  const dSixth = await rSixth.json();

  assertCheck(
    'WA-DM 2 - Immediate Intro Messaging (1..5 Allowed 201, 6th Blocked 403)',
    introStatuses.every(s => s === 201) &&
    rSixth.status === 403 &&
    String(dSixth.error || '').includes('Bob Deshmukh')
  );

  // 3. History readable while unverified (for recipient to decide Save or Block)
  const rBobReadUnverified = await api(worker, mockEnv, `/api/chat/messages?channel=dm_${dmAbId}`, 'GET', bob.token);
  const dBobReadUnverified = await rBobReadUnverified.json();
  assertCheck(
    'WA-DM 3 - Recipient Can Read Unverified Context Before Save/Block',
    rBobReadUnverified.status === 200 && (dBobReadUnverified.messages || []).length === 5
  );

  // 4. Self-save / initiator save rejection (403); Recipient /save -> 'saved' & permanent messaging
  const rSelfSave = await api(worker, mockEnv, `/api/chat/dms/${dmAbId}/save`, 'POST', alice.token);
  const rBobSave = await api(worker, mockEnv, `/api/chat/dms/${dmAbId}/save`, 'POST', bob.token);
  const dBobSave = await rBobSave.json();
  const rAfterSave = await api(worker, mockEnv, '/api/chat/messages', 'POST', alice.token, {
    channel: `dm_${dmAbId}`,
    content: 'Permanent message #6 after Bob saved!',
  });

  assertCheck(
    'WA-DM 4 - Initiator Self-Save Rejected (403), Recipient Save Unlocks Unlimited Chat',
    rSelfSave.status === 403 &&
    rBobSave.status === 200 &&
    dBobSave.status === 'saved' &&
    rAfterSave.status === 201
  );

  // 5. Recipient reply on unverified DM automatically upgrades status -> 'saved'
  const rAc = await api(worker, mockEnv, '/api/chat/dms/start', 'POST', alice.token, { targetUsername: 'carol_wa_dm' });
  const dmAcId = (await rAc.json()).id;
  await api(worker, mockEnv, '/api/chat/messages', 'POST', alice.token, {
    channel: `dm_${dmAcId}`,
    content: 'Hi Carol, quick question!',
  });
  const rCarolReply = await api(worker, mockEnv, '/api/chat/messages', 'POST', carol.token, {
    channel: `dm_${dmAcId}`,
    content: 'Sure Alice, ask away!',
  });
  const dCarolReply = await rCarolReply.json();
  const rAliceListAfterReply = await api(worker, mockEnv, '/api/chat/dms', 'GET', alice.token);
  const acEntry = ((await rAliceListAfterReply.json()).dms || []).find(d => d.id === dmAcId);

  assertCheck(
    'WA-DM 5 - Recipient Reply Auto-Saves Unverified DM to Saved',
    rCarolReply.status === 201 &&
    dCarolReply.dmStatus === 'saved' &&
    acEntry?.status === 'saved'
  );

  // 6. Block locks both sides; start/request does NOT reset block; blocked user CANNOT self-unblock or hijack block
  const rBlock = await api(worker, mockEnv, `/api/chat/dms/${dmAbId}/block`, 'POST', bob.token);
  const dBlock = await rBlock.json();
  const rReStartBlocked = await api(worker, mockEnv, '/api/chat/dms/start', 'POST', alice.token, { targetUserId: bob.id });
  const dReStartBlocked = await rReStartBlocked.json();
  const rAliceSendBlocked = await api(worker, mockEnv, '/api/chat/messages', 'POST', alice.token, {
    channel: `dm_${dmAbId}`,
    content: 'Trying to message while blocked',
  });
  const rBobSendBlocked = await api(worker, mockEnv, '/api/chat/messages', 'POST', bob.token, {
    channel: `dm_${dmAbId}`,
    content: 'Blocker also locked until unblock',
  });
  const rAliceSelfUnblock = await api(worker, mockEnv, `/api/chat/dms/${dmAbId}/unblock`, 'POST', alice.token);
  const rAliceSelfSave = await api(worker, mockEnv, `/api/chat/dms/${dmAbId}/save`, 'POST', alice.token);
  const rAliceHijackBlock = await api(worker, mockEnv, `/api/chat/dms/${dmAbId}/block`, 'POST', alice.token);

  assertCheck(
    'WA-DM 6 - Block Locks Both Sides, Prevents Reset/Self-Unblock/Block-Hijack (403)',
    rBlock.status === 200 &&
    dBlock.status === 'blocked' &&
    dReStartBlocked.status === 'blocked' &&
    dReStartBlocked.blockedByMe === false &&
    rAliceSendBlocked.status === 403 &&
    rBobSendBlocked.status === 403 &&
    rAliceSelfUnblock.status === 403 &&
    rAliceSelfSave.status === 403 &&
    rAliceHijackBlock.status === 403
  );

  // 7. Blocked user sends Invitation -> 'invite_pending', duplicate -> 409, blocker accepts -> 'saved' & resumes!
  const rInvite1 = await api(worker, mockEnv, `/api/chat/dms/${dmAbId}/invite`, 'POST', alice.token);
  const dInvite1 = await rInvite1.json();
  const rInviteDup = await api(worker, mockEnv, `/api/chat/dms/${dmAbId}/invite`, 'POST', alice.token);
  const rSendWhileInvite = await api(worker, mockEnv, '/api/chat/messages', 'POST', alice.token, {
    channel: `dm_${dmAbId}`,
    content: 'Still waiting for invite acceptance',
  });
  const rAcceptInvite = await api(worker, mockEnv, `/api/chat/dms/${dmAbId}/accept`, 'POST', bob.token);
  const dAcceptInvite = await rAcceptInvite.json();
  const rResumeMsg = await api(worker, mockEnv, '/api/chat/messages', 'POST', alice.token, {
    channel: `dm_${dmAbId}`,
    content: 'Thanks for accepting my invitation!',
  });

  assertCheck(
    'WA-DM 7 - Blocked Invite Flow (invite_pending, 409 Dup, 403 Lock, Blocker Accept Resumes)',
    rInvite1.status === 200 &&
    dInvite1.status === 'invite_pending' &&
    rInviteDup.status === 409 &&
    rSendWhileInvite.status === 403 &&
    rAcceptInvite.status === 200 &&
    dAcceptInvite.status === 'saved' &&
    rResumeMsg.status === 201
  );

  // 8. Legacy /reject + /unblock + teacher allow_student_dms privacy guard
  const rAt = await api(worker, mockEnv, '/api/chat/dms/start', 'POST', alice.token, { targetUsername: 'prof_wa_dm' });
  const dmAtId = (await rAt.json()).id;
  const rTchReject = await api(worker, mockEnv, `/api/chat/dms/${dmAtId}/reject`, 'POST', teacher.token);
  await api(worker, mockEnv, '/api/teacher/settings', 'PUT', teacher.token, { allowStudentDms: false });
  const rAliceInviteBlockedTch = await api(worker, mockEnv, `/api/chat/dms/${dmAtId}/invite`, 'POST', alice.token);
  await api(worker, mockEnv, '/api/teacher/settings', 'PUT', teacher.token, { allowStudentDms: true });
  const rTchUnblock = await api(worker, mockEnv, `/api/chat/dms/${dmAtId}/unblock`, 'POST', teacher.token);

  assertCheck(
    'WA-DM 8 - Legacy /reject, Teacher DMs-Off Guard on Invite (403), & Blocker /unblock',
    rTchReject.status === 200 &&
    rAliceInviteBlockedTch.status === 403 &&
    rTchUnblock.status === 200 &&
    (await rTchUnblock.json()).status === 'saved'
  );

  // 9. Notifications feed includes 'unverified' & 'saved' DMs with original fullName + @username, excludes 'blocked'
  const rFeedBob = await api(worker, mockEnv, '/api/notifications/feed?limit=50', 'GET', bob.token);
  const bobNotifs = (await rFeedBob.json()).notifications || [];
  const aliceDmNotif = bobNotifs.find(n => n.channel === dmAbId);

  // Also create an unverified DM from Carol -> Bob and ensure notification appears with original name
  const rCb = await api(worker, mockEnv, '/api/chat/dms/start', 'POST', carol.token, { targetUserId: bob.id });
  const dmCbId = (await rCb.json()).id;
  const rCbMsg = await api(worker, mockEnv, '/api/chat/messages', 'POST', carol.token, {
    channel: `dm_${dmCbId}`,
    content: 'Hey Bob, here is my unverified intro!',
  });
  const cbMsgId = (await rCbMsg.json()).id;
  const rFeedBob2 = await api(worker, mockEnv, '/api/notifications/feed?limit=50', 'GET', bob.token);
  const bobNotifs2 = (await rFeedBob2.json()).notifications || [];
  const cbNotif = bobNotifs2.find(n => n.id === `notif_${cbMsgId}`);

  // Now Bob blocks Carol -> notification for dmCbId should no longer appear in Bob's feed
  await api(worker, mockEnv, `/api/chat/dms/${dmCbId}/block`, 'POST', bob.token);
  const rFeedBob3 = await api(worker, mockEnv, '/api/notifications/feed?limit=50', 'GET', bob.token);
  const bobNotifs3 = (await rFeedBob3.json()).notifications || [];

  assertCheck(
    'WA-DM 9 - Notifications Include Unverified & Saved DMs with Original Name, Exclude Blocked',
    Boolean(aliceDmNotif) &&
    String(aliceDmNotif.title || '').includes('Alice Sharma') &&
    String(aliceDmNotif.title || '').includes('@alice_wa_dm') &&
    Boolean(cbNotif) &&
    String(cbNotif.title || '').includes('Carol Patel') &&
    !bobNotifs3.some(n => n.id === `notif_${cbMsgId}`)
  );

  // 10. Archived message edit & delete works seamlessly on 'saved' DM
  const repoFiles = new Map();
  const ghMockFetch = async (url, init = {}) => {
    const method = (init.method || 'GET').toUpperCase();
    const parsed = new URL(url);
    if (parsed.hostname === 'api.github.com' && parsed.pathname.includes('/contents/') && method === 'GET') {
      const repoPath = decodeURIComponent(parsed.pathname.split('/contents/')[1]);
      const f = repoFiles.get(repoPath);
      if (!f) return new Response('Not Found', { status: 404 });
      const accept = new Headers(init.headers || {}).get('Accept') || '';
      if (accept.includes('vnd.github.raw')) {
        return new Response(f.contentText, { status: 200, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
      }
      return new Response(JSON.stringify({ sha: f.sha, path: repoPath }), { status: 200 });
    }
    if (parsed.hostname === 'api.github.com' && parsed.pathname.includes('/contents/') && method === 'PUT') {
      const repoPath = decodeURIComponent(parsed.pathname.split('/contents/')[1]);
      const body = JSON.parse(init.body);
      const existing = repoFiles.get(repoPath);
      if (existing && body.sha !== existing.sha) {
        return new Response(JSON.stringify({ message: 'SHA mismatch' }), { status: 409 });
      }
      const text = Buffer.from(body.content, 'base64').toString('utf8');
      const sha = `sha_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`;
      const rawUrl = `https://raw.githubusercontent.com/Codeleafly-Storage/vidyasphere-storage/main/${repoPath}`;
      repoFiles.set(repoPath, { sha, contentText: text, rawUrl });
      return new Response(JSON.stringify({ content: { path: repoPath, sha, download_url: rawUrl } }), { status: existing ? 200 : 201 });
    }
    if (parsed.hostname === 'raw.githubusercontent.com' && method === 'GET') {
      const parts = parsed.pathname.split('/').slice(4).map(decodeURIComponent).join('/');
      const f = repoFiles.get(parts);
      if (!f) return new Response('Not Found', { status: 404 });
      return new Response(f.contentText, { status: 200 });
    }
    return new Response('Not Found', { status: 404 });
  };
  const ghEnv = {
    ...mockEnv,
    GITHUB_PAT: 'pat_wa_test',
    GITHUB_REPO: 'Codeleafly-Storage/vidyasphere-storage',
    GITHUB_FETCH: ghMockFetch,
  };

  const rForArch = await api(worker, ghEnv, '/api/chat/messages', 'POST', alice.token, {
    channel: dmAbId,
    content: 'Saved DM message to archive',
  });
  const archMsgId = (await rForArch.json()).id;
  await archiveChatAndAuditToGitHub(ghEnv, { forceAll: true });

  const rArchEdit = await api(worker, ghEnv, `/api/chat/messages/${archMsgId}`, 'PUT', alice.token, {
    content: 'Edited archived DM message',
  });
  const dArchEdit = await rArchEdit.json();
  const archRowAfterEdit = db.prepare(`SELECT * FROM chat_archives WHERE channel = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`).get(dmAbId);
  const decAfterEdit = archRowAfterEdit
    ? await decryptRepoTxtArchive(repoFiles.get(archRowAfterEdit.repo_path).contentText, archRowAfterEdit.enc_key, archRowAfterEdit.enc_iv)
    : null;
  const editedInArch = (decAfterEdit?.messages || []).find(m => m.id === archMsgId);

  const rArchDel = await api(worker, ghEnv, `/api/chat/messages/${archMsgId}`, 'DELETE', alice.token);
  const archRowAfterDel = db.prepare(`SELECT * FROM chat_archives WHERE channel = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`).get(dmAbId);
  const decAfterDel = archRowAfterDel
    ? await decryptRepoTxtArchive(repoFiles.get(archRowAfterDel.repo_path).contentText, archRowAfterDel.enc_key, archRowAfterDel.enc_iv)
    : null;
  const deletedFromArch = !(decAfterDel?.messages || []).some(m => m.id === archMsgId);

  assertCheck(
    'WA-DM 10 - Archived DM Message Edit & Delete Works on Saved DM',
    rArchEdit.status === 200 &&
    dArchEdit.isEdited === 1 &&
    editedInArch?.content === 'Edited archived DM message' &&
    rArchDel.status === 200 &&
    deletedFromArch
  );

  // 11. Safe Legacy Table Rebuild Migration Check (old CHECK constraint -> new WhatsApp DM schema)
  const legacyDb = new DatabaseSync(':memory:');
  legacyDb.exec(`
    CREATE TABLE profiles (id TEXT PRIMARY KEY);
    INSERT INTO profiles (id) VALUES ('u1'), ('u2'), ('u3');
    CREATE TABLE direct_chats (
      id TEXT PRIMARY KEY,
      user1_id TEXT NOT NULL,
      user2_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'accepted', 'rejected')),
      requested_by TEXT NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(user1_id, user2_id)
    );
    INSERT INTO direct_chats (id, user1_id, user2_id, status, requested_by) VALUES
      ('dm_old_acc', 'u1', 'u2', 'accepted', 'u1'),
      ('dm_old_rej', 'u1', 'u3', 'rejected', 'u1');
  `);

  legacyDb.exec(`
    CREATE TABLE direct_chats_new (
      id TEXT PRIMARY KEY,
      user1_id TEXT NOT NULL,
      user2_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'unverified' CHECK(status IN ('unverified', 'saved', 'blocked', 'invite_pending', 'pending', 'accepted', 'rejected')),
      requested_by TEXT NOT NULL,
      blocked_by TEXT DEFAULT NULL,
      unverified_count INTEGER NOT NULL DEFAULT 0,
      saved_at DATETIME DEFAULT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(user1_id, user2_id)
    );
    INSERT INTO direct_chats_new (id, user1_id, user2_id, status, requested_by, blocked_by, unverified_count, saved_at, created_at, updated_at)
    SELECT id, user1_id, user2_id,
      CASE status WHEN 'accepted' THEN 'saved' WHEN 'rejected' THEN 'blocked' ELSE status END,
      requested_by,
      CASE WHEN status = 'rejected' THEN (CASE WHEN user1_id = requested_by THEN user2_id ELSE user1_id END) ELSE NULL END,
      0,
      CASE WHEN status = 'accepted' THEN COALESCE(updated_at, created_at) ELSE NULL END,
      created_at, updated_at
    FROM direct_chats;
    DROP TABLE direct_chats;
    ALTER TABLE direct_chats_new RENAME TO direct_chats;
  `);

  const migAcc = legacyDb.prepare(`SELECT * FROM direct_chats WHERE id = 'dm_old_acc'`).get();
  const migRej = legacyDb.prepare(`SELECT * FROM direct_chats WHERE id = 'dm_old_rej'`).get();
  legacyDb.exec(`INSERT INTO direct_chats (id, user1_id, user2_id, status, requested_by) VALUES ('dm_new_unv', 'u2', 'u3', 'unverified', 'u2')`);
  const migUnv = legacyDb.prepare(`SELECT * FROM direct_chats WHERE id = 'dm_new_unv'`).get();

  assertCheck(
    'WA-DM 11 - Legacy SQLite Table Rebuild Migration Maps accepted->saved & rejected->blocked',
    migAcc?.status === 'saved' &&
    Boolean(migAcc?.saved_at) &&
    migRej?.status === 'blocked' &&
    migRej?.blocked_by === 'u3' &&
    migUnv?.status === 'unverified'
  );

  // 12. Concurrent Intro Sends Race Condition & Attachment Cap Enforcement
  const dave = await registerAndApprove({
    username: 'dave_wa_dm',
    password: 'waPassword123',
    fullName: 'Dave Nair',
    className: 'Class 10',
    division: 'A',
    rollNumber: '9104',
    role: 'student',
  });
  const rDc = await api(worker, mockEnv, '/api/chat/dms/start', 'POST', dave.token, { targetUserId: carol.id });
  const dmBcId = (await rDc.json()).id;
  const attPayloadB64 = btoa('Intro attachment file bytes');
  const concurrentResults = await Promise.all(
    Array.from({ length: 8 }, (_, idx) => api(worker, mockEnv, '/api/chat/messages', 'POST', dave.token, idx === 0
      ? {
          channel: `dm_${dmBcId}`,
          content: 'Concurrent intro #0 with attachment',
          fileName: 'intro_doc.txt',
          fileType: 'text/plain',
          fileBase64: attPayloadB64,
        }
      : {
          channel: `dm_${dmBcId}`,
          content: `Concurrent intro #${idx}`,
        }
    ))
  );
  const okCount = concurrentResults.filter(r => r.status === 201).length;
  const forbiddenCount = concurrentResults.filter(r => r.status === 403).length;
  const bcDbRow = db.prepare(`SELECT status, unverified_count FROM direct_chats WHERE id = ?`).get(dmBcId);
  const bcMsgRows = db.prepare(`SELECT id, has_attachment FROM messages WHERE channel IN (?, ?)`).all(dmBcId, `dm_${dmBcId}`);
  const attMsgRow = bcMsgRows.find(m => m.has_attachment === 1);

  assertCheck(
    'WA-DM 12 - Concurrent Intro Sends Strictly Enforces 5-Message Cap (5x 201, 3x 403)',
    okCount === 5 &&
    forbiddenCount === 3 &&
    bcDbRow?.unverified_count === 5 &&
    bcMsgRows.length === 5 &&
    Boolean(attMsgRow)
  );

  // 13. Blocked User Cannot Bypass Block via /react, /pin, edit, attachments; Non-Participants Stay 403
  const anyBcMsgId = bcMsgRows[0].id;
  await api(worker, mockEnv, `/api/chat/dms/${dmBcId}/block`, 'POST', carol.token);

  const rBlockedAttUpload = await api(worker, mockEnv, '/api/chat/messages', 'POST', dave.token, {
    channel: `dm_${dmBcId}`,
    content: 'Attachment while blocked',
    fileName: 'blocked.txt',
    fileType: 'text/plain',
    fileBase64: attPayloadB64,
  });
  const rBlockedReact = await api(worker, mockEnv, `/api/chat/messages/${anyBcMsgId}/react`, 'POST', dave.token, { emoji: '👍' });
  const rBlockedPin = await api(worker, mockEnv, `/api/chat/messages/${anyBcMsgId}/pin`, 'POST', dave.token);
  const rBlockedEdit = await api(worker, mockEnv, `/api/chat/messages/${anyBcMsgId}`, 'PUT', dave.token, { content: 'Edited while blocked' });
  const rBlockedAttAccess = await api(worker, mockEnv, `/api/chat/attachments/${attMsgRow.id}/access`, 'GET', dave.token);
  const rBlockedAttGet = await api(worker, mockEnv, `/api/chat/attachments/${attMsgRow.id}`, 'GET', dave.token);

  const rNonPartRead = await api(worker, mockEnv, `/api/chat/messages?channel=dm_${dmBcId}`, 'GET', alice.token);
  const rNonPartSave = await api(worker, mockEnv, `/api/chat/dms/${dmBcId}/save`, 'POST', alice.token);
  const rNonPartInvite = await api(worker, mockEnv, `/api/chat/dms/${dmBcId}/invite`, 'POST', alice.token);
  const rNonPartReact = await api(worker, mockEnv, `/api/chat/messages/${anyBcMsgId}/react`, 'POST', alice.token, { emoji: '👍' });
  const rNonPartPin = await api(worker, mockEnv, `/api/chat/messages/${anyBcMsgId}/pin`, 'POST', alice.token);
  const rNonPartAtt = await api(worker, mockEnv, `/api/chat/attachments/${attMsgRow.id}`, 'GET', adminToken);

  assertCheck(
    'WA-DM 13 - Blocked User Locked Out of /react, /pin, Edit, & Attachments (403); Non-Participants 403',
    rBlockedAttUpload.status === 403 &&
    rBlockedReact.status === 403 &&
    rBlockedPin.status === 403 &&
    rBlockedEdit.status === 403 &&
    rBlockedAttAccess.status === 403 &&
    rBlockedAttGet.status === 403 &&
    rNonPartRead.status === 403 &&
    rNonPartSave.status === 403 &&
    rNonPartInvite.status === 403 &&
    rNonPartReact.status === 403 &&
    rNonPartPin.status === 403 &&
    rNonPartAtt.status === 403
  );

  // 14. Malformed % DM IDs Return 400, Empty dm_ Returns 400, Concurrent Double-Invite Returns 409
  const rBadPctSave = await api(worker, mockEnv, '/api/chat/dms/%E0%A4%A/save', 'POST', dave.token);
  const rBadPctBlock = await api(worker, mockEnv, '/api/chat/dms/%ZZ/block', 'POST', dave.token);
  const rEmptyDmRead = await api(worker, mockEnv, '/api/chat/messages?channel=dm_', 'GET', dave.token);
  const rEmptyDmSend = await api(worker, mockEnv, '/api/chat/messages', 'POST', dave.token, { channel: 'dm_', content: 'Invalid' });
  const [rConcInv1, rConcInv2] = await Promise.all([
    api(worker, mockEnv, `/api/chat/dms/${dmBcId}/invite`, 'POST', dave.token),
    api(worker, mockEnv, `/api/chat/dms/${dmBcId}/invite`, 'POST', dave.token),
  ]);
  const invStatuses = [rConcInv1.status, rConcInv2.status].sort();
  const bcAfterInv = db.prepare(`SELECT status, blocked_by, requested_by FROM direct_chats WHERE id = ?`).get(dmBcId);

  assertCheck(
    'WA-DM 14 - Malformed % DM IDs (400), Empty dm_ (400), Concurrent Double-Invite (200+409)',
    rBadPctSave.status === 400 &&
    rBadPctBlock.status === 400 &&
    rEmptyDmRead.status === 400 &&
    rEmptyDmSend.status === 400 &&
    invStatuses[0] === 200 &&
    invStatuses[1] === 409 &&
    bcAfterInv?.status === 'invite_pending' &&
    bcAfterInv?.blocked_by === carol.id &&
    bcAfterInv?.requested_by === dave.id
  );

  // 15. Verify migrations/006_whatsapp_dm_flow.sql with PRAGMA foreign_keys = ON & Legacy Statuses
  const fkLegacyDb = new DatabaseSync(':memory:');
  fkLegacyDb.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE profiles (id TEXT PRIMARY KEY);
    INSERT INTO profiles (id) VALUES ('u1'), ('u2'), ('u3'), ('u4');
    CREATE TABLE direct_chats (
      id TEXT PRIMARY KEY,
      user1_id TEXT NOT NULL,
      user2_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'accepted', 'rejected')),
      requested_by TEXT NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(user1_id, user2_id),
      FOREIGN KEY (user1_id) REFERENCES profiles(id) ON DELETE CASCADE,
      FOREIGN KEY (user2_id) REFERENCES profiles(id) ON DELETE CASCADE,
      FOREIGN KEY (requested_by) REFERENCES profiles(id) ON DELETE CASCADE
    );
    INSERT INTO direct_chats (id, user1_id, user2_id, status, requested_by) VALUES
      ('dm_fk_acc', 'u1', 'u2', 'accepted', 'u1'),
      ('dm_fk_rej', 'u1', 'u3', 'rejected', 'u1'),
      ('dm_fk_pen', 'u1', 'u4', 'pending', 'u4');
  `);
  const mig006Sql = fs.readFileSync('./migrations/006_whatsapp_dm_flow.sql', 'utf8');
  fkLegacyDb.exec('BEGIN;');
  fkLegacyDb.exec(mig006Sql);
  fkLegacyDb.exec('COMMIT;');

  const fkAcc = fkLegacyDb.prepare(`SELECT * FROM direct_chats WHERE id = 'dm_fk_acc'`).get();
  const fkRej = fkLegacyDb.prepare(`SELECT * FROM direct_chats WHERE id = 'dm_fk_rej'`).get();
  const fkPen = fkLegacyDb.prepare(`SELECT * FROM direct_chats WHERE id = 'dm_fk_pen'`).get();

  assertCheck(
    'WA-DM 15 - Migration 006 Safe Under Foreign Keys & Maps accepted->saved, rejected->blocked, pending->unverified',
    fkAcc?.status === 'saved' &&
    Boolean(fkAcc?.saved_at) &&
    fkRej?.status === 'blocked' &&
    fkRej?.blocked_by === 'u3' &&
    fkPen?.status === 'unverified' &&
    fkPen?.unverified_count === 0
  );

  // 16. Verify migrations/007_reset_pending_dms.sql is idempotent & resets legacy 'pending' while preserving other states
  const mig007Db = new DatabaseSync(':memory:');
  mig007Db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE profiles (id TEXT PRIMARY KEY);
    INSERT INTO profiles (id) VALUES ('u1'), ('u2'), ('u3'), ('u4'), ('u5');
    CREATE TABLE direct_chats (
      id TEXT PRIMARY KEY,
      user1_id TEXT NOT NULL,
      user2_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'unverified' CHECK(status IN ('unverified', 'saved', 'blocked', 'invite_pending', 'pending', 'accepted', 'rejected')),
      requested_by TEXT NOT NULL,
      blocked_by TEXT DEFAULT NULL,
      unverified_count INTEGER NOT NULL DEFAULT 0,
      saved_at DATETIME DEFAULT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(user1_id, user2_id),
      FOREIGN KEY (user1_id) REFERENCES profiles(id) ON DELETE CASCADE,
      FOREIGN KEY (user2_id) REFERENCES profiles(id) ON DELETE CASCADE,
      FOREIGN KEY (requested_by) REFERENCES profiles(id) ON DELETE CASCADE
    );
    INSERT INTO direct_chats (id, user1_id, user2_id, status, requested_by, blocked_by, unverified_count) VALUES
      ('dm_007_pen', 'u1', 'u2', 'pending', 'u1', NULL, 2),
      ('dm_007_sav', 'u1', 'u3', 'saved', 'u1', NULL, 0),
      ('dm_007_blk', 'u1', 'u4', 'blocked', 'u1', 'u4', 0),
      ('dm_007_inv', 'u1', 'u5', 'invite_pending', 'u1', 'u5', 0);
  `);
  const mig007Sql = fs.readFileSync('./migrations/007_reset_pending_dms.sql', 'utf8');
  mig007Db.exec(mig007Sql);
  mig007Db.exec(mig007Sql);

  const m7Pen = mig007Db.prepare(`SELECT * FROM direct_chats WHERE id = 'dm_007_pen'`).get();
  const m7Sav = mig007Db.prepare(`SELECT * FROM direct_chats WHERE id = 'dm_007_sav'`).get();
  const m7Blk = mig007Db.prepare(`SELECT * FROM direct_chats WHERE id = 'dm_007_blk'`).get();
  const m7Inv = mig007Db.prepare(`SELECT * FROM direct_chats WHERE id = 'dm_007_inv'`).get();

  assertCheck(
    'WA-DM 16 - Migration 007 Idempotent Reset (pending->unverified, Preserves saved/blocked/invite_pending)',
    m7Pen?.status === 'unverified' &&
    m7Pen?.unverified_count === 0 &&
    m7Pen?.blocked_by === null &&
    m7Sav?.status === 'saved' &&
    m7Blk?.status === 'blocked' &&
    m7Blk?.blocked_by === 'u4' &&
    m7Inv?.status === 'invite_pending' &&
    m7Inv?.blocked_by === 'u5'
  );

  // 17. Live API: legacy 'pending' DM auto-upgrades on /start and direct messaging, while 'invite_pending' remains gated
  const [btU1, btU2] = [bob.id, teacher.id].sort();
  const legacyPen1Id = 'dm_legpen1';
  db.prepare(`
    INSERT INTO direct_chats (id, user1_id, user2_id, status, requested_by, blocked_by, unverified_count)
    VALUES (?, ?, ?, 'pending', ?, NULL, 0)
  `).run(legacyPen1Id, btU1, btU2, bob.id);

  const rListLegacy = await api(worker, mockEnv, '/api/chat/dms', 'GET', bob.token);
  const dListLegacy = await rListLegacy.json();
  const listedLegacy = (dListLegacy.dms || []).find(d => d.id === legacyPen1Id);

  const rStartLegacy = await api(worker, mockEnv, '/api/chat/dms/start', 'POST', bob.token, { targetUserId: teacher.id });
  const dStartLegacy = await rStartLegacy.json();
  const dbAfterStartLegacy = db.prepare(`SELECT status, unverified_count FROM direct_chats WHERE id = ?`).get(legacyPen1Id);

  const rSendLegacy1 = await api(worker, mockEnv, '/api/chat/messages', 'POST', bob.token, {
    channel: `dm_${legacyPen1Id}`,
    content: 'Legacy pending unlocked immediately!',
  });
  const legacyMsgId = (await rSendLegacy1.json()).id;
  const rReactLegacy = await api(worker, mockEnv, `/api/chat/messages/${legacyMsgId}/react`, 'POST', teacher.token, { emoji: '👍' });
  const rReplyLegacy = await api(worker, mockEnv, '/api/chat/messages', 'POST', teacher.token, {
    channel: `dm_${legacyPen1Id}`,
    content: 'Replying auto-saves legacy DM!',
  });

  // Second legacy 'pending' DM: direct message send & /save without /start first
  const [ctU1, ctU2] = [carol.id, teacher.id].sort();
  const legacyPen2Id = 'dm_legpen2';
  db.prepare(`
    INSERT INTO direct_chats (id, user1_id, user2_id, status, requested_by, blocked_by, unverified_count)
    VALUES (?, ?, ?, 'pending', ?, NULL, 0)
  `).run(legacyPen2Id, ctU1, ctU2, carol.id);
  const rSendLegacy2 = await api(worker, mockEnv, '/api/chat/messages', 'POST', carol.token, {
    channel: `dm_${legacyPen2Id}`,
    content: 'Direct message on unmigrated pending row',
  });
  const dbAfterSendLegacy2 = db.prepare(`SELECT status, unverified_count FROM direct_chats WHERE id = ?`).get(legacyPen2Id);
  const rSaveLegacy2 = await api(worker, mockEnv, `/api/chat/dms/${legacyPen2Id}/save`, 'POST', teacher.token);

  // Blocked 'invite_pending' (dmBcId from WA-DM 14) must STILL be gated (403)
  const rStillInviteGated = await api(worker, mockEnv, '/api/chat/messages', 'POST', dave.token, {
    channel: `dm_${dmBcId}`,
    content: 'Should remain blocked during invite_pending',
  });

  assertCheck(
    'WA-DM 17 - Legacy pending Auto-Upgrades to unverified & Unlocks Messaging; invite_pending Still 403',
    rListLegacy.status === 200 &&
    listedLegacy?.status === 'unverified' &&
    rStartLegacy.status === 200 &&
    dStartLegacy.status === 'unverified' &&
    dbAfterStartLegacy?.status === 'unverified' &&
    dbAfterStartLegacy?.unverified_count === 0 &&
    rSendLegacy1.status === 201 &&
    rReactLegacy.status === 200 &&
    rReplyLegacy.status === 201 &&
    (await rReplyLegacy.json()).dmStatus === 'saved' &&
    rSendLegacy2.status === 201 &&
    dbAfterSendLegacy2?.status === 'unverified' &&
    dbAfterSendLegacy2?.unverified_count === 1 &&
    rSaveLegacy2.status === 200 &&
    (await rSaveLegacy2.json()).status === 'saved' &&
    rStillInviteGated.status === 403
  );

  // 18. Static asset cache headers: /js/*.js and /css/*.css must use no-cache, must-revalidate; /icon.png stays cached
  const assetsEnv = {
    ...mockEnv,
    ASSETS: {
      async fetch(req) {
        const p = new URL(req.url).pathname;
        const type = p.endsWith('.js')
          ? 'application/javascript; charset=utf-8'
          : (p.endsWith('.css') ? 'text/css; charset=utf-8' : 'image/png');
        return new Response('ok', {
          status: 200,
          headers: { 'Content-Type': type, 'Cache-Control': 'public, max-age=14400' },
        });
      },
    },
  };
  const rJsAsset = await worker.fetch(new Request('http://localhost/js/chat/dms.js'), assetsEnv);
  const rCssAsset = await worker.fetch(new Request('http://localhost/css/custom.css'), assetsEnv);
  const rIconAsset = await worker.fetch(new Request('http://localhost/icon.png'), assetsEnv);

  assertCheck(
    'WA-DM 18 - Asset Cache Headers (JS/CSS no-cache, must-revalidate; icon.png max-age=604800)',
    rJsAsset.headers.get('Cache-Control') === 'no-cache, must-revalidate' &&
    rCssAsset.headers.get('Cache-Control') === 'no-cache, must-revalidate' &&
    rIconAsset.headers.get('Cache-Control') === 'public, max-age=604800'
  );
}
