/**
 * Verification Modules: Realtime Notification Feed, WebSocket Scoping & Non-Download Note Preview Disposition
 */

import { migratePendingStorageToGitHub } from '../worker/utils/githubStorage.js';
import { resetIdleSockets } from '../worker/routes/chat/ws.js';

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

  // 4. Pending/Rejected DM & Pending Study Group Privacy in /api/notifications/feed
  const rPrivDmReq = await worker.fetch(new Request('http://localhost/api/chat/dms/request', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${studentToken}` },
    body: JSON.stringify({ targetUsername: 'rohan_9a_notif' }),
  }), mockEnv);
  const privDmId = (await rPrivDmReq.json()).id;
  // Simulate a stray/pending DM message row in DB and ensure feed NEVER leaks it
  db.prepare(`INSERT INTO messages (id, sender_id, channel, content) VALUES ('msg_pending_dm_leak', ?, ?, 'Secret pending DM text')`)
    .run((await (await worker.fetch(new Request('http://localhost/api/auth/me', { headers: { 'Authorization': `Bearer ${studentToken}` } }), mockEnv)).json()).user.id, privDmId);

  // Rejected DM also must NEVER leak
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
  db.prepare(`INSERT INTO messages (id, sender_id, channel, content) VALUES ('msg_rejected_dm_leak', ?, ?, 'Secret rejected DM text')`)
    .run(tchId, rejDmId);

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

  // Accept DM & Group -> now rohan_9a_notif sees accepted DM & Group, while Admin STILL cannot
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
    'Notifications - Pending/Rejected DM & Pending Study Group Privacy Enforced',
    !c9FeedBeforeAccept.has('notif_msg_pending_dm_leak') &&
    !c9FeedBeforeAccept.has('notif_msg_rejected_dm_leak') &&
    !c9FeedBeforeAccept.has(`notif_${grpMsg.id}`) &&
    !adminFeedPriv.has('notif_msg_pending_dm_leak') &&
    !adminFeedPriv.has(`notif_${grpMsg.id}`) &&
    c9FeedAfterAccept.has('notif_msg_pending_dm_leak') &&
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
}
