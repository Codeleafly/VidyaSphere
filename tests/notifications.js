/**
 * Verification Modules: Realtime Notification Feed, WebSocket Scoping & Non-Download Note Preview Disposition
 */

import fs from 'node:fs';
import { migratePendingStorageToGitHub } from '../worker/utils/githubStorage.js';
import { resetIdleSockets } from '../worker/routes/chat/ws.js';
import {
  base64UrlEncode,
  base64UrlDecode,
  createVapidJwt,
  encryptWebPushPayload,
  getOrCreateVapidConfig,
} from '../worker/utils/webPush.js';

function assertCheck(label, condition) {
  console.log(`✓ [${label}]:`, condition ? 'PASS' : 'FAIL');
  if (!condition) {
    throw new Error(`Verification failed: ${label}`);
  }
}

function createReleaseMockEnv(mockEnv) {
  let nextReleaseId = 900;
  let nextAssetId = 9000;
  const releases = new Map();
  const assets = new Map();

  const mockFetch = async (url, init = {}) => {
    const method = (init.method || 'GET').toUpperCase();
    const parsed = new URL(url);

    if (parsed.hostname === 'api.github.com' && parsed.pathname.includes('/releases/tags/') && method === 'GET') {
      const tag = decodeURIComponent(parsed.pathname.split('/releases/tags/')[1]);
      if (!releases.has(tag)) return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
      return new Response(JSON.stringify(releases.get(tag)), { status: 200 });
    }
    if (parsed.hostname === 'api.github.com' && parsed.pathname.endsWith('/releases') && method === 'POST') {
      const body = JSON.parse(init.body);
      const id = nextReleaseId++;
      const rel = {
        id,
        tag_name: body.tag_name,
        name: body.name,
        upload_url: `https://uploads.github.com/repos/Codeleafly-Storage/vidyasphere-storage/releases/${id}/assets{?name,label}`,
      };
      releases.set(body.tag_name, rel);
      return new Response(JSON.stringify(rel), { status: 201 });
    }
    if (parsed.hostname === 'uploads.github.com' && method === 'POST') {
      const name = parsed.searchParams.get('name') || 'blob.gz';
      const assetId = String(nextAssetId++);
      const rawBody = init.body instanceof Uint8Array
        ? new Uint8Array(init.body)
        : new Uint8Array(await new Response(init.body).arrayBuffer());
      const downloadUrl = `https://github.com/Codeleafly-Storage/vidyasphere-storage/releases/download/mock/${assetId}/${encodeURIComponent(name)}`;
      assets.set(assetId, { id: Number(assetId), name, size: rawBody.byteLength, browser_download_url: downloadUrl, bytes: rawBody });
      return new Response(JSON.stringify({ id: Number(assetId), name, size: rawBody.byteLength, browser_download_url: downloadUrl }), { status: 201 });
    }
    if (parsed.hostname === 'api.github.com' && parsed.pathname.includes('/releases/assets/') && method === 'GET') {
      const assetId = parsed.pathname.split('/releases/assets/')[1];
      const asset = assets.get(assetId);
      if (!asset) return new Response('Not Found', { status: 404 });
      return new Response(asset.bytes, { status: 200, headers: { 'Content-Type': 'application/octet-stream' } });
    }
    if (parsed.hostname === 'api.github.com' && parsed.pathname.includes('/releases/assets/') && method === 'DELETE') {
      const assetId = parsed.pathname.split('/releases/assets/')[1];
      assets.delete(assetId);
      return new Response(null, { status: 204 });
    }
    return new Response('Not Found', { status: 404 });
  };

  return {
    ...mockEnv,
    GITHUB_PAT: 'ghp_notif_preview_mock_token',
    GITHUB_REPO: 'Codeleafly-Storage/vidyasphere-storage',
    GITHUB_FETCH: mockFetch,
  };
}

export async function runNotificationAndPreviewTests({ worker, mockEnv, db, adminToken, studentToken }) {
  // 1. Auth required on /api/notifications/feed
  const rUnauth = await worker.fetch(new Request('http://localhost/api/notifications/feed'), mockEnv);

  const rPendingReg = await worker.fetch(new Request('http://localhost/api/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '10.99.0.1' },
    body: JSON.stringify({
      fullName: 'Pending Notif Student',
      className: 'Class 9',
      division: 'B',
      rollNumber: '91',
      username: 'pending_notif_9b',
      password: 'notifPassword123',
    }),
  }), mockEnv);
  const dPendingReg = await rPendingReg.json();
  const pendingToken = dPendingReg.token;

  const rPendingFeed = await worker.fetch(new Request('http://localhost/api/notifications/feed', {
    headers: { 'Authorization': `Bearer ${pendingToken}` },
  }), mockEnv);

  assertCheck(
    'Notifications - Auth & Active Status Enforced (401/403)',
    rUnauth.status === 401 && rPendingFeed.status === 403
  );

  // Register & approve Class 9 student and Class 10 Teacher for scoping checks
  const rC9Reg = await worker.fetch(new Request('http://localhost/api/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '10.99.0.2' },
    body: JSON.stringify({
      fullName: 'Rohan Class9',
      className: 'Class 9',
      division: 'A',
      rollNumber: '12',
      username: 'rohan_9a_notif',
      password: 'notifPassword123',
    }),
  }), mockEnv);
  const c9Id = (await rC9Reg.json()).user.id;
  await worker.fetch(new Request('http://localhost/api/admin/approve', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${adminToken}` },
    body: JSON.stringify({ userId: c9Id }),
  }), mockEnv);
  const c9Token = (await (await worker.fetch(new Request('http://localhost/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'rohan_9a_notif', password: 'notifPassword123' }),
  }), mockEnv)).json()).token;

  const rTchReg = await worker.fetch(new Request('http://localhost/api/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '10.99.0.3' },
    body: JSON.stringify({
      role: 'teacher',
      fullName: 'Notif Teacher',
      className: 'Class 10',
      username: 'notif_teacher_10',
      password: 'notifPassword123',
      teacherType: 'subject',
      assignedClasses: ['Class 10'],
      assignedSubjects: ['Science'],
    }),
  }), mockEnv);
  const tchId = (await rTchReg.json()).user.id;
  await worker.fetch(new Request('http://localhost/api/admin/approve', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${adminToken}` },
    body: JSON.stringify({ userId: tchId }),
  }), mockEnv);
  const tchToken = (await (await worker.fetch(new Request('http://localhost/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'notif_teacher_10', password: 'notifPassword123' }),
  }), mockEnv)).json()).token;

  // 2. Create class-scoped events (Class 9 vs Class 10 vs School-Wide)
  const annAll = await (await worker.fetch(new Request('http://localhost/api/admin/announcements', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${adminToken}` },
    body: JSON.stringify({ title: 'School Assembly Notif', content: 'Monday 8 AM', targetClass: 'all' }),
  }), mockEnv)).json();

  const ann9 = await (await worker.fetch(new Request('http://localhost/api/admin/announcements', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${adminToken}` },
    body: JSON.stringify({ title: 'Class 9 Lab Notice', content: 'Bring lab coat', targetClass: 'Class 9' }),
  }), mockEnv)).json();

  const hw10 = await (await worker.fetch(new Request('http://localhost/api/homework', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${adminToken}` },
    body: JSON.stringify({ title: 'Class 10 Algebra HW', description: 'Solve Ex 3.1', className: 'Class 10', subject: 'Mathematics' }),
  }), mockEnv)).json();

  const hw9 = await (await worker.fetch(new Request('http://localhost/api/homework', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${adminToken}` },
    body: JSON.stringify({ title: 'Class 9 Essay HW', description: 'Write 200 words', className: 'Class 9', subject: 'English' }),
  }), mockEnv)).json();

  // Unencrypted PDF note for Class 10
  const pdfSampleB64 = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF').toString('base64');
  const note10 = await (await worker.fetch(new Request('http://localhost/api/notes/upload', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${adminToken}` },
    body: JSON.stringify({
      title: 'Class 10 Optics Preview PDF',
      className: 'Class 10',
      subject: 'Physics',
      noteType: 'file',
      fileType: 'application/pdf',
      fileName: 'optics.pdf',
      fileBase64: pdfSampleB64,
    }),
  }), mockEnv)).json();

  // Class 10 student sends message in Class 10 hub
  const chatMsg10 = await (await worker.fetch(new Request('http://localhost/api/chat/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${studentToken}` },
    body: JSON.stringify({ channel: 'class_class_10', content: 'Hello Class 10 classmates!' }),
  }), mockEnv)).json();

  const feed10 = await (await worker.fetch(new Request('http://localhost/api/notifications/feed', {
    headers: { 'Authorization': `Bearer ${studentToken}` },
  }), mockEnv)).json();
  const ids10 = new Set((feed10.notifications || []).map(n => n.id));

  const feed9 = await (await worker.fetch(new Request('http://localhost/api/notifications/feed', {
    headers: { 'Authorization': `Bearer ${c9Token}` },
  }), mockEnv)).json();
  const ids9 = new Set((feed9.notifications || []).map(n => n.id));

  const feedTch = await (await worker.fetch(new Request('http://localhost/api/notifications/feed', {
    headers: { 'Authorization': `Bearer ${tchToken}` },
  }), mockEnv)).json();
  const idsTch = new Set((feedTch.notifications || []).map(n => n.id));

  const feedAdmin = await (await worker.fetch(new Request('http://localhost/api/notifications/feed', {
    headers: { 'Authorization': `Bearer ${adminToken}` },
  }), mockEnv)).json();
  const idsAdmin = new Set((feedAdmin.notifications || []).map(n => n.id));

  assertCheck(
    'Notifications - Class/Role Scoping & Self-Chat Suppression',
    ids10.has(`notif_${annAll.id}`) &&
    ids10.has(`notif_${hw10.id}`) &&
    ids10.has(`notif_${note10.id}`) &&
    !ids10.has(`notif_${ann9.id}`) &&
    !ids10.has(`notif_${hw9.id}`) &&
    !ids10.has(`notif_${chatMsg10.id}`) &&
    ids9.has(`notif_${annAll.id}`) &&
    ids9.has(`notif_${ann9.id}`) &&
    ids9.has(`notif_${hw9.id}`) &&
    !ids9.has(`notif_${hw10.id}`) &&
    !ids9.has(`notif_${note10.id}`) &&
    !ids9.has(`notif_${chatMsg10.id}`) &&
    idsTch.has(`notif_${hw10.id}`) &&
    !idsTch.has(`notif_${hw9.id}`) &&
    idsAdmin.has(`notif_${hw9.id}`) &&
    idsAdmin.has(`notif_${hw10.id}`) &&
    idsAdmin.has(`notif_${chatMsg10.id}`)
  );

  // 3. ?since= filtering & invalid timestamp check
  const rBadSince = await worker.fetch(new Request('http://localhost/api/notifications/feed?since=invalid-date', {
    headers: { 'Authorization': `Bearer ${studentToken}` },
  }), mockEnv);
  const dFutureSince = await (await worker.fetch(new Request('http://localhost/api/notifications/feed?since=2099-01-01T00:00:00Z', {
    headers: { 'Authorization': `Bearer ${studentToken}` },
  }), mockEnv)).json();
  const dPastSince = await (await worker.fetch(new Request('http://localhost/api/notifications/feed?since=2020-01-01T00:00:00Z', {
    headers: { 'Authorization': `Bearer ${studentToken}` },
  }), mockEnv)).json();

  assertCheck(
    'Notifications - ?since= Timestamp Filtering & Invalid Guard (400)',
    rBadSince.status === 400 &&
    (dFutureSince.notifications || []).length === 0 &&
    (dPastSince.notifications || []).some(n => n.id === `notif_${note10.id}`)
  );

  // 4. Unverified/Saved vs Pending/Blocked DM & Pending Study Group Privacy in /api/notifications/feed
  const stuId = (await (await worker.fetch(new Request('http://localhost/api/auth/me', { headers: { 'Authorization': `Bearer ${studentToken}` } }), mockEnv)).json()).user.id;
  const rPrivDmReq = await worker.fetch(new Request('http://localhost/api/chat/dms/request', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${studentToken}` },
    body: JSON.stringify({ targetUsername: 'rohan_9a_notif' }),
  }), mockEnv);
  const privDmId = (await rPrivDmReq.json()).id;
  // Unverified DM message notifies recipient rohan_9a_notif, NEVER leaks to non-participant Admin
  const rPrivDmMsg = await worker.fetch(new Request('http://localhost/api/chat/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${studentToken}` },
    body: JSON.stringify({ channel: `dm_${privDmId}`, content: 'Unverified direct intro message' }),
  }), mockEnv);
  const privDmMsgId = (await rPrivDmMsg.json()).id;

  // Blocked DM (via /decline or /block) AND legacy 'pending' DM must NEVER leak
  const rRejDmReq = await worker.fetch(new Request('http://localhost/api/chat/dms/request', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${tchToken}` },
    body: JSON.stringify({ targetUsername: 'rohan_9a_notif' }),
  }), mockEnv);
  const rejDmId = (await rRejDmReq.json()).id;
  await worker.fetch(new Request(`http://localhost/api/chat/dms/${rejDmId}/decline`, {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${c9Token}` },
  }), mockEnv);
  db.prepare(`INSERT INTO messages (id, sender_id, channel, content) VALUES ('msg_rejected_dm_leak', ?, ?, 'Secret blocked DM text')`)
    .run(tchId, rejDmId);

  const c9UserId = (await (await worker.fetch(new Request('http://localhost/api/auth/me', { headers: { 'Authorization': `Bearer ${c9Token}` } }), mockEnv)).json()).user.id;
  db.prepare(`INSERT INTO direct_chats (id, user1_id, user2_id, status, requested_by) VALUES ('dm_legacy_pending_leak', ?, ?, 'pending', 'admin-root-001')`)
    .run(['admin-root-001', c9UserId].sort()[0], ['admin-root-001', c9UserId].sort()[1]);
  db.prepare(`INSERT INTO messages (id, sender_id, channel, content) VALUES ('msg_pending_dm_leak', 'admin-root-001', 'dm_legacy_pending_leak', 'Secret pending DM text')`)
    .run();

  // Pending Study Group invite must NEVER leak group messages to pending invitee (or unjoined Admin)
  const rPrivGrp = await worker.fetch(new Request('http://localhost/api/chat/groups', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${studentToken}` },
    body: JSON.stringify({ name: 'Hidden Pending Group', description: 'Privacy test' }),
  }), mockEnv);
  const privGrpId = (await rPrivGrp.json()).id;
  await worker.fetch(new Request(`http://localhost/api/chat/groups/${privGrpId}/members`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${studentToken}` },
    body: JSON.stringify({ targetUsername: 'rohan_9a_notif' }),
  }), mockEnv);
  const grpMsg = await (await worker.fetch(new Request('http://localhost/api/chat/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${studentToken}` },
    body: JSON.stringify({ channel: `grp_${privGrpId}`, content: 'Confidential group message' }),
  }), mockEnv)).json();

  const c9FeedBeforeAccept = new Set(((await (await worker.fetch(new Request('http://localhost/api/notifications/feed?limit=50', {
    headers: { 'Authorization': `Bearer ${c9Token}` },
  }), mockEnv)).json()).notifications || []).map(n => n.id));
  const adminFeedPriv = new Set(((await (await worker.fetch(new Request('http://localhost/api/notifications/feed?limit=50', {
    headers: { 'Authorization': `Bearer ${adminToken}` },
  }), mockEnv)).json()).notifications || []).map(n => n.id));

  // Save DM & Accept Group -> now rohan_9a_notif sees Group + DM, while Admin STILL cannot
  await worker.fetch(new Request(`http://localhost/api/chat/dms/${privDmId}/accept`, {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${c9Token}` },
  }), mockEnv);
  await worker.fetch(new Request(`http://localhost/api/chat/groups/${privGrpId}/accept`, {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${c9Token}` },
  }), mockEnv);

  const c9FeedAfterAccept = new Set(((await (await worker.fetch(new Request('http://localhost/api/notifications/feed?limit=50', {
    headers: { 'Authorization': `Bearer ${c9Token}` },
  }), mockEnv)).json()).notifications || []).map(n => n.id));

  assertCheck(
    'Notifications - Unverified/Saved DM Allowed for Participant, Pending/Blocked DM & Pending Group Blocked',
    !c9FeedBeforeAccept.has('notif_msg_pending_dm_leak') &&
    !c9FeedBeforeAccept.has('notif_msg_rejected_dm_leak') &&
    !c9FeedBeforeAccept.has(`notif_${grpMsg.id}`) &&
    !adminFeedPriv.has('notif_msg_pending_dm_leak') &&
    !adminFeedPriv.has(`notif_${privDmMsgId}`) &&
    !adminFeedPriv.has(`notif_${grpMsg.id}`) &&
    c9FeedBeforeAccept.has(`notif_${privDmMsgId}`) &&
    !c9FeedAfterAccept.has('notif_msg_rejected_dm_leak') &&
    c9FeedAfterAccept.has(`notif_${grpMsg.id}`)
  );

  // 5. Class Teacher (teacher_type = 'class' with empty assigned_classes) & Subject Teacher WS/Feed Scoping + Closed Socket Resilience
  const rCls8TchReg = await worker.fetch(new Request('http://localhost/api/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '10.99.0.4' },
    body: JSON.stringify({
      role: 'teacher',
      fullName: 'Class 8 Home Teacher',
      className: 'Class 8',
      username: 'cls8_home_teacher',
      password: 'notifPassword123',
      teacherType: 'class',
      assignedClasses: ['Class 8'],
      assignedSubjects: ['Science'],
    }),
  }), mockEnv);
  const cls8TchId = (await rCls8TchReg.json()).user.id;
  await worker.fetch(new Request('http://localhost/api/admin/approve', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${adminToken}` },
    body: JSON.stringify({ userId: cls8TchId }),
  }), mockEnv);
  // Explicitly clear assigned_classes in DB to verify teacher_type === 'class' ? class_name fallback works!
  db.prepare(`UPDATE profiles SET assigned_classes = '[]' WHERE id = ?`).run(cls8TchId);
  const cls8TchToken = (await (await worker.fetch(new Request('http://localhost/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'cls8_home_teacher', password: 'notifPassword123' }),
  }), mockEnv)).json()).token;

  const origWebSocketPair = globalThis.WebSocketPair;
  const origResponse = globalThis.Response;
  const socketLogs = { cls8Tch: [], sub10Tch: [], stu10: [] };
  try {
    function makeMockServerSocket(bucket, shouldThrow = false) {
      return {
        readyState: shouldThrow ? 3 : 1,
        accept() {},
        addEventListener() {},
        close() {},
        send(payload) {
          if (shouldThrow) throw new Error('Simulated closed socket');
          if (bucket) bucket.push(JSON.parse(payload));
        },
      };
    }

    const queues = [
      makeMockServerSocket(socketLogs.cls8Tch, false),
      makeMockServerSocket(socketLogs.sub10Tch, false),
      makeMockServerSocket(socketLogs.stu10, false),
      makeMockServerSocket(null, true), // closed socket
    ];
    globalThis.WebSocketPair = function MockWebSocketPair() {
      const srv = queues.shift() || makeMockServerSocket(null, false);
      return { 0: {}, 1: srv };
    };
    // Node's native Response rejects status 101, so wrap Response ONLY for status === 101 in this unit test
    globalThis.Response = class MockUpgradeResponse extends origResponse {
      constructor(body, init) {
        if (init && init.status === 101) {
          super(null, { status: 200 });
          this.upgradeStatus = 101;
          this.webSocket = init.webSocket;
        } else {
          super(body, init);
        }
      }
    };

    const wsHeaders = { 'Upgrade': 'websocket' };
    await worker.fetch(new Request(`http://localhost/api/chat/ws?token=${encodeURIComponent(cls8TchToken)}`, { headers: wsHeaders }), mockEnv);
    await worker.fetch(new Request(`http://localhost/api/chat/ws?token=${encodeURIComponent(tchToken)}`, { headers: wsHeaders }), mockEnv);
    await worker.fetch(new Request(`http://localhost/api/chat/ws?token=${encodeURIComponent(studentToken)}`, { headers: wsHeaders }), mockEnv);
    await worker.fetch(new Request(`http://localhost/api/chat/ws?token=${encodeURIComponent(c9Token)}`, { headers: wsHeaders }), mockEnv);

    // Trigger Class 8 Homework broadcast + Class 10 channel chat broadcast
    const rHw8 = await worker.fetch(new Request('http://localhost/api/homework', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${adminToken}` },
      body: JSON.stringify({ title: 'Class 8 Cell Biology HW', description: 'Draw plant cell', className: 'Class 8', subject: 'Science' }),
    }), mockEnv);
    const hw8Id = (await rHw8.json()).id;

    const rAdminChat10 = await worker.fetch(new Request('http://localhost/api/chat/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${adminToken}` },
      body: JSON.stringify({ channel: 'class_class_10', content: 'Class 10 revision starts at 4 PM' }),
    }), mockEnv);
    const adminChat10Id = (await rAdminChat10.json()).id;

    const feedCls8Tch = new Set(((await (await worker.fetch(new Request('http://localhost/api/notifications/feed', {
      headers: { 'Authorization': `Bearer ${cls8TchToken}` },
    }), mockEnv)).json()).notifications || []).map(n => n.id));

    const wsCls8HasHw8 = socketLogs.cls8Tch.some(e => e.type === 'notification' && e.id === `notif_${hw8Id}`);
    const wsCls8HasChat10 = socketLogs.cls8Tch.some(e => e.type === 'notification' && e.id === `notif_${adminChat10Id}`);
    const wsSub10HasHw8 = socketLogs.sub10Tch.some(e => e.type === 'notification' && e.id === `notif_${hw8Id}`);
    const wsSub10HasChat10 = socketLogs.sub10Tch.some(e => e.type === 'notification' && e.id === `notif_${adminChat10Id}`);
    const wsStu10HasChat10 = socketLogs.stu10.some(e => e.type === 'notification' && e.id === `notif_${adminChat10Id}`);
    const wsStu10HasHw8 = socketLogs.stu10.some(e => e.type === 'notification' && e.id === `notif_${hw8Id}`);

    assertCheck(
      'Notifications - Class Teacher & Subject Teacher WS/Feed Scoping + Closed Socket Safety',
      rHw8.status === 201 &&
      rAdminChat10.status === 201 &&
      feedCls8Tch.has(`notif_${hw8Id}`) &&
      !feedCls8Tch.has(`notif_${hw10.id}`) &&
      wsCls8HasHw8 && !wsCls8HasChat10 &&
      !wsSub10HasHw8 && wsSub10HasChat10 &&
      wsStu10HasChat10 && !wsStu10HasHw8
    );
  } finally {
    resetIdleSockets();
    if (origWebSocketPair === undefined) delete globalThis.WebSocketPair;
    else globalThis.WebSocketPair = origWebSocketPair;
    globalThis.Response = origResponse;
  }

  // 6. ?limit= bounds enforcement
  const dLim1 = await (await worker.fetch(new Request('http://localhost/api/notifications/feed?limit=1', {
    headers: { 'Authorization': `Bearer ${adminToken}` },
  }), mockEnv)).json();
  const dLimNeg = await (await worker.fetch(new Request('http://localhost/api/notifications/feed?limit=-5', {
    headers: { 'Authorization': `Bearer ${adminToken}` },
  }), mockEnv)).json();
  const dLimHigh = await (await worker.fetch(new Request('http://localhost/api/notifications/feed?limit=100', {
    headers: { 'Authorization': `Bearer ${adminToken}` },
  }), mockEnv)).json();
  const dLimBad = await (await worker.fetch(new Request('http://localhost/api/notifications/feed?limit=abc', {
    headers: { 'Authorization': `Bearer ${adminToken}` },
  }), mockEnv)).json();

  assertCheck(
    'Notifications - ?limit= Bounds Enforced (1..50, Default 30)',
    (dLim1.notifications || []).length === 1 &&
    (dLimNeg.notifications || []).length === 1 &&
    (dLimHigh.notifications || []).length <= 50 &&
    (dLimBad.notifications || []).length <= 30
  );

  // 7. Notes file Content-Disposition: inline (default / ?disposition=inline) vs attachment (?download=1)
  // First verify Stage 1 (D1), then migrate to GitHub Release .gz and verify Stage 2!
  const rInlineDefault = await worker.fetch(new Request(`http://localhost/api/notes/${note10.id}/file`, {
    headers: { 'Authorization': `Bearer ${studentToken}` },
  }), mockEnv);
  const rInlineExplicit = await worker.fetch(new Request(`http://localhost/api/notes/${note10.id}/file?disposition=inline`, {
    headers: { 'Authorization': `Bearer ${studentToken}` },
  }), mockEnv);
  const rDownload = await worker.fetch(new Request(`http://localhost/api/notes/${note10.id}/file?download=1`, {
    headers: { 'Authorization': `Bearer ${studentToken}` },
  }), mockEnv);

  const cdDefault = rInlineDefault.headers.get('Content-Disposition') || '';
  const cdExplicit = rInlineExplicit.headers.get('Content-Disposition') || '';
  const cdDownload = rDownload.headers.get('Content-Disposition') || '';
  const bytesInline = new Uint8Array(await rInlineDefault.arrayBuffer());

  assertCheck(
    'Notes Preview vs Download - Inline Default vs ?download=1 Attachment Disposition',
    rInlineDefault.status === 200 &&
    rInlineExplicit.status === 200 &&
    rDownload.status === 200 &&
    cdDefault.startsWith('inline;') &&
    cdExplicit.startsWith('inline;') &&
    cdDownload.startsWith('attachment;') &&
    (rInlineDefault.headers.get('Content-Type') || '').includes('application/pdf') &&
    rInlineDefault.headers.get('X-Content-Type-Options') === 'nosniff' &&
    new TextDecoder().decode(bytesInline).startsWith('%PDF-1.4')
  );

  // 8. Stage 2 Migrated GitHub Release .gz Note: inline preview vs ?download=1 attachment
  const ghEnv = createReleaseMockEnv(mockEnv);
  await migratePendingStorageToGitHub(ghEnv, { maxItems: 25, includeLegacy: true });
  const rGhInline = await worker.fetch(new Request(`http://localhost/api/notes/${note10.id}/file`, {
    headers: { 'Authorization': `Bearer ${studentToken}` },
  }), ghEnv);
  const rGhDownload = await worker.fetch(new Request(`http://localhost/api/notes/${note10.id}/file?download=1`, {
    headers: { 'Authorization': `Bearer ${studentToken}` },
  }), ghEnv);

  const ghCdInline = rGhInline.headers.get('Content-Disposition') || '';
  const ghCdDownload = rGhDownload.headers.get('Content-Disposition') || '';
  const ghInlineBytes = new Uint8Array(await rGhInline.arrayBuffer());

  assertCheck(
    'Notes Preview vs Download - GitHub Release .gz Inline vs ?download=1 Attachment',
    rGhInline.status === 200 &&
    rGhDownload.status === 200 &&
    rGhInline.headers.get('X-VS-Storage-State') === 'github_release' &&
    ghCdInline.startsWith('inline;') &&
    ghCdDownload.startsWith('attachment;') &&
    rGhInline.headers.get('X-Content-Type-Options') === 'nosniff' &&
    new TextDecoder().decode(ghInlineBytes).startsWith('%PDF-1.4')
  );

  // 9. Native Web Push: VAPID key auto-bootstrap + env override + JWT signature verification + RFC 8291 aes128gcm roundtrip decrypt
  const rVapidUnauth = await worker.fetch(new Request('http://localhost/api/notifications/vapid-key'), mockEnv);
  const rVapidAuth = await worker.fetch(new Request('http://localhost/api/notifications/vapid-key', {
    headers: { 'Authorization': `Bearer ${studentToken}` },
  }), mockEnv);
  const dVapid = await rVapidAuth.json();
  const vapidPubBytes = base64UrlDecode(dVapid.publicKey || '');

  // Verify ES256 VAPID JWT signature against returned publicKey
  const vapidCfg = await getOrCreateVapidConfig(mockEnv);
  const sampleEndpoint = 'https://fcm.googleapis.com/fcm/send/sample-device-1';
  const jwt = await createVapidJwt(sampleEndpoint, vapidCfg);
  const [jwtHdrB64, jwtPayB64, jwtSigB64] = jwt.split('.');
  const jwtPayload = JSON.parse(new TextDecoder().decode(base64UrlDecode(jwtPayB64)));
  const verifyPubKey = await crypto.subtle.importKey(
    'raw',
    vapidPubBytes,
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['verify']
  );
  const jwtValid = await crypto.subtle.verify(
    { name: 'ECDSA', hash: 'SHA-256' },
    verifyPubKey,
    base64UrlDecode(jwtSigB64),
    new TextEncoder().encode(`${jwtHdrB64}.${jwtPayB64}`)
  );

  // Generate real subscriber ECDH P-256 keypair + 16-byte auth secret & decrypt RFC 8291 body
  async function makeSubscriberFixture(endpoint) {
    const kp = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
    const rawPub = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
    const auth = crypto.getRandomValues(new Uint8Array(16));
    return {
      endpoint,
      p256dh: base64UrlEncode(rawPub),
      auth: base64UrlEncode(auth),
      privateKey: kp.privateKey,
      rawPub,
      authBytes: auth,
    };
  }

  async function decryptRfc8291(encryptedBody, subFixture) {
    const salt = encryptedBody.slice(0, 16);
    const rs = new DataView(encryptedBody.buffer, encryptedBody.byteOffset + 16, 4).getUint32(0, false);
    const idLen = encryptedBody[20];
    const asPubBytes = encryptedBody.slice(21, 21 + idLen);
    const ciphertext = encryptedBody.slice(21 + idLen);
    const asPubKey = await crypto.subtle.importKey('raw', asPubBytes, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
    const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: asPubKey }, subFixture.privateKey, 256));
    const hkdf1Key = await crypto.subtle.importKey('raw', shared, 'HKDF', false, ['deriveBits']);
    const info1 = new Uint8Array([
      ...new TextEncoder().encode('WebPush: info\0'),
      ...subFixture.rawPub,
      ...asPubBytes,
    ]);
    const ikm = new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: subFixture.authBytes, info: info1 }, hkdf1Key, 256));
    const hkdf2Key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
    const cek = new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info: new TextEncoder().encode('Content-Encoding: aes128gcm\0') }, hkdf2Key, 128));
    const nonce = new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info: new TextEncoder().encode('Content-Encoding: nonce\0') }, hkdf2Key, 96));
    const aesKey = await crypto.subtle.importKey('raw', cek, { name: 'AES-GCM' }, false, ['decrypt']);
    const plainPadded = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce, tagLength: 128 }, aesKey, ciphertext));
    const delim = plainPadded[plainPadded.length - 1];
    const json = JSON.parse(new TextDecoder().decode(plainPadded.slice(0, -1)));
    return { rs, idLen, delim, json };
  }

  const sub10 = await makeSubscriberFixture('https://fcm.googleapis.com/fcm/send/class10-student');
  const sub9 = await makeSubscriberFixture('https://updates.push.services.mozilla.com/wpush/v2/class9-student');
  const subTch10 = await makeSubscriberFixture('https://fcm.googleapis.com/fcm/send/class10-teacher');

  const encryptedSample = await encryptWebPushPayload(sub10, {
    id: 'notif_rfc8291_test',
    title: 'RFC 8291 Check',
    body: 'Encrypted payload verification',
    url: '/dashboard/index.html',
  });
  const decryptedSample = await decryptRfc8291(encryptedSample, sub10);

  assertCheck(
    'Web Push - VAPID Key, ES256 JWT & RFC 8291 aes128gcm Encryption Roundtrip',
    rVapidUnauth.status === 401 &&
    rVapidAuth.status === 200 &&
    vapidPubBytes.length === 65 &&
    vapidPubBytes[0] === 0x04 &&
    dVapid.pushVersion === 'v2_webpush' &&
    jwtPayload.aud === 'https://fcm.googleapis.com' &&
    jwtValid &&
    decryptedSample.rs === 4096 &&
    decryptedSample.idLen === 65 &&
    decryptedSample.delim === 0x02 &&
    decryptedSample.json.title === 'RFC 8291 Check'
  );

  // 10. Subscribe validation, Test Push, Class-Scoped Push Dispatch & 410 Gone Cleanup
  const rBadSub = await worker.fetch(new Request('http://localhost/api/notifications/subscribe', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${studentToken}` },
    body: JSON.stringify({ endpoint: 'http://insecure.example/push', keys: { p256dh: sub10.p256dh, auth: sub10.auth } }),
  }), mockEnv);

  const rSub10 = await worker.fetch(new Request('http://localhost/api/notifications/subscribe', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${studentToken}` },
    body: JSON.stringify({ endpoint: sub10.endpoint, keys: { p256dh: sub10.p256dh, auth: sub10.auth } }),
  }), mockEnv);
  const rSub9 = await worker.fetch(new Request('http://localhost/api/notifications/subscribe', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${c9Token}` },
    body: JSON.stringify({ endpoint: sub9.endpoint, keys: { p256dh: sub9.p256dh, auth: sub9.auth } }),
  }), mockEnv);
  const rSubTch = await worker.fetch(new Request('http://localhost/api/notifications/subscribe', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${tchToken}` },
    body: JSON.stringify({ endpoint: subTch10.endpoint, keys: { p256dh: subTch10.p256dh, auth: subTch10.auth } }),
  }), mockEnv);

  const pushCalls = [];
  let returnGoneForSub9 = false;
  const pushEnv = {
    ...mockEnv,
    PUSH_FETCH: async (url, init = {}) => {
      const bodyBytes = init.body instanceof Uint8Array
        ? new Uint8Array(init.body)
        : new Uint8Array(await new Response(init.body).arrayBuffer());
      pushCalls.push({
        url,
        authHeader: init.headers?.Authorization || init.headers?.authorization || '',
        contentEncoding: init.headers?.['Content-Encoding'] || '',
        ttl: init.headers?.TTL || '',
        urgency: init.headers?.Urgency || '',
        bodyBytes,
      });
      if (returnGoneForSub9 && url === sub9.endpoint) {
        return new Response('Gone', { status: 410 });
      }
      return new Response(null, { status: 201 });
    },
  };

  // Test push endpoint
  const rPushTest = await worker.fetch(new Request('http://localhost/api/notifications/test', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${studentToken}` },
  }), pushEnv);
  const dPushTest = await rPushTest.json();

  // Class 10 Homework should push ONLY to Class 10 Student & Class 10 Teacher (NOT Class 9 Student)
  pushCalls.length = 0;
  await worker.fetch(new Request('http://localhost/api/homework', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${adminToken}` },
    body: JSON.stringify({ title: 'Push Scoped Physics HW', description: 'Ch 4 numericals', className: 'Class 10', subject: 'Physics' }),
  }), pushEnv);
  const hwPushUrls = new Set(pushCalls.map(c => c.url));
  const decHw10 = await decryptRfc8291(pushCalls.find(c => c.url === sub10.endpoint).bodyBytes, sub10);

  // School-wide notice triggers push to all; simulate 410 Gone on sub9 so it auto-deletes
  pushCalls.length = 0;
  returnGoneForSub9 = true;
  await worker.fetch(new Request('http://localhost/api/admin/announcements', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${adminToken}` },
    body: JSON.stringify({ title: 'Winter Timing Circular', content: 'School starts at 8:30 AM', targetClass: 'all' }),
  }), pushEnv);
  const annPushUrls = new Set(pushCalls.map(c => c.url));
  const sub9AfterGone = db.prepare(`SELECT id FROM push_subscriptions WHERE endpoint = ?`).get(sub9.endpoint);

  // Unsubscribe sub10 explicitly
  const rUnsub10 = await worker.fetch(new Request('http://localhost/api/notifications/unsubscribe', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${studentToken}` },
    body: JSON.stringify({ endpoint: sub10.endpoint }),
  }), mockEnv);
  const sub10AfterUnsub = db.prepare(`SELECT id FROM push_subscriptions WHERE endpoint = ?`).get(sub10.endpoint);

  assertCheck(
    'Web Push - Subscribe Validation, Test Push, Scoped Dispatch & 410 Auto-Cleanup',
    rBadSub.status === 400 &&
    rSub10.status === 200 &&
    rSub9.status === 200 &&
    rSubTch.status === 200 &&
    rPushTest.status === 200 &&
    dPushTest.sent === 1 &&
    hwPushUrls.has(sub10.endpoint) &&
    hwPushUrls.has(subTch10.endpoint) &&
    !hwPushUrls.has(sub9.endpoint) &&
    decHw10.json.title.includes('Push Scoped Physics HW') &&
    annPushUrls.has(sub10.endpoint) &&
    annPushUrls.has(sub9.endpoint) &&
    !sub9AfterGone &&
    rUnsub10.status === 200 &&
    !sub10AfterUnsub
  );

  // 11. Client Service Worker & UI Wiring Guardrails
  const swSrc = fs.readFileSync('./client/sw.js', 'utf8');
  const uiSrc = fs.readFileSync('./client/js/ui.js', 'utf8');
  const notifClientSrc = fs.readFileSync('./client/js/notifications.js', 'utf8');
  assertCheck(
    'Client SW & Notification Guardrails - Persistent Push SW, No Unregister, No Internal Crypto Leaks',
    swSrc.includes("addEventListener('push'") &&
    swSrc.includes("addEventListener('notificationclick'") &&
    !swSrc.includes('unregister(') &&
    !uiSrc.includes('unregister(') &&
    notifClientSrc.includes("PUSH_VERSION = 'v2_webpush'") &&
    notifClientSrc.includes('reg.showNotification') &&
    !/\b(AES|GitHub|Decrypting|Encrypting)\b/.test(notifClientSrc)
  );
}
