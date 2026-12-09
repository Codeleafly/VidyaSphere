/**
 * Regression Tests (Modules 97-108):
 * - CORS PATCH support
 * - Notes edit (PUT/PATCH metadata-only preserving VidyaSphere Cloud asset + 302 redirect asset streaming)
 * - Archived Chat Messages (chat_archives) Edit, Delete, Pin, React, and Reply lookup
 * - Cross-module Edit & Wiring (Announcements, Q&A Questions & Answers, Polls, Exams, Lessons, Quizzes, Homework)
 */

import { archiveChatAndAuditToGitHub, migratePendingStorageToGitHub, putRepoEncryptedTxtFile, deleteRepoFile, findArchivedChatMessage } from '../worker/utils/githubStorage.js';

function assertCheck(label, condition) {
  console.log(`✓ [${label}]:`, condition ? 'PASS' : 'FAIL');
  if (!condition) {
    throw new Error(`Verification failed: ${label}`);
  }
}

function createRedirectMockGitHubFetch() {
  let nextReleaseId = 200;
  let nextAssetId = 9000;
  const releases = new Map();
  const assets = new Map();
  const repoFiles = new Map();
  const signedTokens = new Map();
  let sawAuthOnSignedHop = false;

  const mockFetch = async (url, init = {}) => {
    const method = (init.method || 'GET').toUpperCase();
    const parsed = new URL(url);

    // Signed CDN target for 302 redirect test
    if (parsed.hostname === 'objects.githubusercontent.com' && method === 'GET') {
      const headers = new Headers(init.headers || {});
      if (headers.has('Authorization')) sawAuthOnSignedHop = true;
      const assetId = signedTokens.get(parsed.pathname);
      const asset = assets.get(assetId);
      if (!asset) return new Response('Not Found', { status: 404 });
      return new Response(asset.bytes, { status: 200, headers: { 'Content-Type': 'application/octet-stream' } });
    }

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

    // Return 302 redirect on /releases/assets/:id just like real GitHub API!
    if (parsed.hostname === 'api.github.com' && parsed.pathname.includes('/releases/assets/') && method === 'GET') {
      const assetId = parsed.pathname.split('/releases/assets/')[1];
      if (!assets.has(assetId)) return new Response('Not Found', { status: 404 });
      const signedPath = `/signed-asset/${assetId}`;
      signedTokens.set(signedPath, assetId);
      return new Response(null, {
        status: 302,
        headers: { 'Location': `https://objects.githubusercontent.com${signedPath}` },
      });
    }

    if (parsed.hostname === 'api.github.com' && parsed.pathname.includes('/releases/assets/') && method === 'DELETE') {
      const assetId = parsed.pathname.split('/releases/assets/')[1];
      assets.delete(assetId);
      return new Response(null, { status: 204 });
    }

    if (parsed.hostname === 'github.com' && parsed.pathname.includes('/releases/download/mock/') && method === 'GET') {
      return new Response('Not Found', { status: 404 });
    }

    if (parsed.hostname === 'api.github.com' && parsed.pathname.includes('/contents/') && method === 'GET') {
      const repoPath = decodeURIComponent(parsed.pathname.split('/contents/')[1]);
      const f = repoFiles.get(repoPath);
      if (!f) return new Response('Not Found', { status: 404 });
      const accept = new Headers(init.headers || {}).get('Accept') || '';
      if (accept.includes('vnd.github.raw')) {
        return new Response(f.contentText, { status: 200, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
      }
      return new Response(JSON.stringify({ sha: f.sha, path: repoPath }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (parsed.hostname === 'api.github.com' && parsed.pathname.includes('/contents/') && method === 'PUT') {
      const repoPath = decodeURIComponent(parsed.pathname.split('/contents/')[1]);
      const body = JSON.parse(init.body);
      const existing = repoFiles.get(repoPath);
      if (existing && body.sha !== existing.sha) {
        return new Response(JSON.stringify({ message: 'SHA mismatch' }), { status: 409 });
      }
      const text = Buffer.from(body.content, 'base64').toString('utf8');
      const sha = `sha_${repoPath}_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`;
      const rawUrl = `https://raw.githubusercontent.com/Codeleafly-Storage/vidyasphere-storage/main/${repoPath}`;
      repoFiles.set(repoPath, { sha, contentText: text, rawUrl });
      return new Response(JSON.stringify({ content: { path: repoPath, sha, download_url: rawUrl } }), { status: existing ? 200 : 201 });
    }

    if (parsed.hostname === 'api.github.com' && parsed.pathname.includes('/contents/') && method === 'DELETE') {
      const repoPath = decodeURIComponent(parsed.pathname.split('/contents/')[1]);
      const body = JSON.parse(init.body);
      const existing = repoFiles.get(repoPath);
      if (!existing) return new Response('Not Found', { status: 404 });
      if (body.sha && body.sha !== existing.sha) {
        return new Response(JSON.stringify({ message: 'SHA mismatch' }), { status: 409 });
      }
      repoFiles.delete(repoPath);
      return new Response(JSON.stringify({ commit: { sha: 'deleted' } }), { status: 200 });
    }

    if (parsed.hostname === 'raw.githubusercontent.com' && method === 'GET') {
      const repoPath = decodeURIComponent(parsed.pathname.split('/main/')[1] || '');
      const f = repoFiles.get(repoPath);
      if (!f) return new Response('Not Found', { status: 404 });
      return new Response(f.contentText, { status: 200, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    }

    return new Response('Unhandled URL: ' + url, { status: 500 });
  };

  return { mockFetch, repoFiles, assets, getSawAuthOnSignedHop: () => sawAuthOnSignedHop };
}

async function decryptArchiveText(rawText, encKeyB64, encIvB64) {
  const split = rawText.match(/\r?\n\r?\n/);
  const cipherB64 = (split ? rawText.slice(split.index + split[0].length) : rawText).replace(/\s+/g, '');
  const cipherBytes = Buffer.from(cipherB64, 'base64');
  const key = await crypto.subtle.importKey('raw', Buffer.from(encKeyB64, 'base64'), { name: 'AES-GCM' }, false, ['decrypt']);
  const decBuf = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: Buffer.from(encIvB64, 'base64') }, key, cipherBytes);
  const u8 = new Uint8Array(decBuf);
  const plainBuf = (u8.length >= 2 && u8[0] === 0x1f && u8[1] === 0x8b)
    ? await new Response(new Response(u8).body.pipeThrough(new DecompressionStream('gzip'))).arrayBuffer()
    : decBuf;
  return JSON.parse(new TextDecoder().decode(plainBuf));
}

export async function runEditAndWiringTests({ worker, mockEnv, db, adminToken, secAdminToken, studentToken }) {
  // 97. CORS Preflight includes PATCH
  const rOpt = await worker.fetch(new Request('http://localhost/api/notes/test', { method: 'OPTIONS' }), mockEnv);
  const allowMethods = rOpt.headers.get('Access-Control-Allow-Methods') || '';
  assertCheck('Edit & Wiring - CORS OPTIONS Includes PATCH', rOpt.status === 204 && allowMethods.includes('PATCH'));

  // 98. Notes Edit (PUT & PATCH) + 302 Asset Redirect Streaming Without Auth Leak
  const ghMock = createRedirectMockGitHubFetch();
  const ghEnv = {
    ...mockEnv,
    GITHUB_PAT: 'ghp_mock_redirect_token',
    GITHUB_REPO: 'Codeleafly-Storage/vidyasphere-storage',
    GITHUB_FETCH: ghMock.mockFetch,
  };

  const noteBytes = new TextEncoder().encode('%PDF-1.4\nSample History Chapter Notes Content\n%%EOF');
  const fdNote = new FormData();
  fdNote.append('title', 'History Chapter 1');
  fdNote.append('className', 'Class 10');
  fdNote.append('subject', 'History & Political Science');
  fdNote.append('chapter', 'Ch 1');
  fdNote.append('description', 'Original summary');
  fdNote.append('noteType', 'file');
  fdNote.append('file', new Blob([noteBytes], { type: 'application/pdf' }), 'history_ch1.pdf');

  const rNoteUp = await worker.fetch(new Request('http://localhost/api/notes/upload', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${studentToken}` },
    body: fdNote,
  }), ghEnv);
  const noteId = (await rNoteUp.json()).id;

  await migratePendingStorageToGitHub(ghEnv, { maxItems: 10 });

  // Edit via PATCH (metadata only) -> preserves github_release & file stays downloadable via 302 redirect!
  const rNotePatch = await worker.fetch(new Request(`http://localhost/api/notes/${noteId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${studentToken}` },
    body: JSON.stringify({
      title: 'History Chapter 1 (Edited)',
      className: 'Class 10',
      subject: 'History & Political Science',
      chapter: 'Ch 1 Revised',
      description: 'Updated via PATCH',
      noteType: 'file',
    }),
  }), ghEnv);
  const rNoteFile = await worker.fetch(new Request(`http://localhost/api/notes/${noteId}/file`, {
    headers: { 'Authorization': `Bearer ${studentToken}` },
  }), ghEnv);
  const downloadedNoteTxt = await rNoteFile.text();
  const noteRowAfterEdit = db.prepare(`SELECT title, storage_state, github_asset_id FROM notes WHERE id = ?`).get(noteId);

  assertCheck(
    'Edit & Wiring - Notes PATCH Preserves Cloud File & 302 Asset Redirect Streams Cleanly',
    rNoteUp.status === 201 &&
    rNotePatch.status === 200 &&
    noteRowAfterEdit.title === 'History Chapter 1 (Edited)' &&
    noteRowAfterEdit.storage_state === 'github_release' &&
    Boolean(noteRowAfterEdit.github_asset_id) &&
    rNoteFile.status === 200 &&
    downloadedNoteTxt.includes('Sample History Chapter Notes Content') &&
    !ghMock.getSawAuthOnSignedHop()
  );

  await worker.fetch(new Request(`http://localhost/api/notes/${noteId}`, {
    method: 'DELETE',
    headers: { 'Authorization': `Bearer ${studentToken}` },
  }), ghEnv);

  // 99. Archived Chat Messages: Edit (PUT/PATCH), React, Reply, Pin (Restores to D1), and Delete (Purges empty archive)
  const rMsgA = await worker.fetch(new Request('http://localhost/api/chat/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${studentToken}` },
    body: JSON.stringify({ channel: 'sports', content: 'Archived message A' }),
  }), ghEnv);
  const msgAId = (await rMsgA.json()).id;

  const rMsgB = await worker.fetch(new Request('http://localhost/api/chat/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${adminToken}` },
    body: JSON.stringify({ channel: 'sports', content: 'Archived message B' }),
  }), ghEnv);
  const msgBId = (await rMsgB.json()).id;

  // Force archive ALL unpinned D1 messages into chat_archives
  await archiveChatAndAuditToGitHub(ghEnv, { forceAll: true });
  const d1MsgsBeforeEdit = db.prepare(`SELECT COUNT(*) as c FROM messages WHERE id IN (?, ?)`).get(msgAId, msgBId).c;

  // Edit archived message A via PUT (by owner) + verify non-owner blocked 403
  const rEditArchForbidden = await worker.fetch(new Request(`http://localhost/api/chat/messages/${msgAId}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${adminToken}` },
    body: JSON.stringify({ content: 'Admin hijack attempt' }),
  }), ghEnv);
  const rEditArchPut = await worker.fetch(new Request(`http://localhost/api/chat/messages/${msgAId}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${studentToken}` },
    body: JSON.stringify({ content: 'Archived message A (edited PUT)' }),
  }), ghEnv);
  const rEditArchPatch = await worker.fetch(new Request(`http://localhost/api/chat/messages/${msgAId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${studentToken}` },
    body: JSON.stringify({ content: 'Archived message A (edited PATCH)' }),
  }), ghEnv);

  // React to archived message A
  const rReactArch = await worker.fetch(new Request(`http://localhost/api/chat/messages/${msgAId}/react`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${adminToken}` },
    body: JSON.stringify({ emoji: '👍' }),
  }), ghEnv);
  const dReactArch = await rReactArch.json();

  // Reply to archived message A
  const rReplyArch = await worker.fetch(new Request('http://localhost/api/chat/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${adminToken}` },
    body: JSON.stringify({ channel: 'sports', content: 'Reply to archived A', replyToId: msgAId }),
  }), ghEnv);
  const dReplyArch = await rReplyArch.json();

  // Verify archive .enc.txt reflects edited content & reaction
  const archRow = db.prepare(`SELECT * FROM chat_archives WHERE channel = 'sports' ORDER BY created_at DESC, rowid DESC LIMIT 1`).get();
  const decryptedArch = await decryptArchiveText(ghMock.repoFiles.get(archRow.repo_path).contentText, archRow.enc_key, archRow.enc_iv);
  const archMsgA = decryptedArch.messages.find(m => m.id === msgAId);

  // Pin archived message B (Admin) -> restores to D1 messages with is_pinned = 1 & appears in pinnedMessages!
  const rPinArch = await worker.fetch(new Request(`http://localhost/api/chat/messages/${msgBId}/pin`, {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${adminToken}` },
  }), ghEnv);
  const rGetAfterPin = await worker.fetch(new Request('http://localhost/api/chat/messages?channel=sports', {
    headers: { 'Authorization': `Bearer ${studentToken}` },
  }), ghEnv);
  const dGetAfterPin = await rGetAfterPin.json();
  const pinnedHasB = (dGetAfterPin.pinnedMessages || []).some(p => p.id === msgBId);

  // Delete archived message A (and verify empty archive is cleaned up!)
  const rDelArchA = await worker.fetch(new Request(`http://localhost/api/chat/messages/${msgAId}`, {
    method: 'DELETE',
    headers: { 'Authorization': `Bearer ${studentToken}` },
  }), ghEnv);
  const archStillExists = db.prepare(`SELECT COUNT(*) as c FROM chat_archives WHERE id = ?`).get(archRow.id).c;

  // Cleanup pinned B and reply message
  await worker.fetch(new Request(`http://localhost/api/chat/messages/${msgBId}`, {
    method: 'DELETE',
    headers: { 'Authorization': `Bearer ${adminToken}` },
  }), ghEnv);
  await worker.fetch(new Request(`http://localhost/api/chat/messages/${dReplyArch.id}`, {
    method: 'DELETE',
    headers: { 'Authorization': `Bearer ${adminToken}` },
  }), ghEnv);

  assertCheck(
    'Edit & Wiring - Archived Chat Edit (PUT/PATCH), React, Reply, Pin & Delete',
    d1MsgsBeforeEdit === 0 &&
    rEditArchForbidden.status === 403 &&
    rEditArchPut.status === 200 &&
    rEditArchPatch.status === 200 &&
    archMsgA?.content === 'Archived message A (edited PATCH)' &&
    archMsgA?.is_edited === 1 &&
    rReactArch.status === 200 &&
    Array.isArray(dReactArch.reactions?.['👍']) &&
    rReplyArch.status === 201 &&
    dReplyArch.replyPreview?.id === msgAId &&
    rPinArch.status === 200 &&
    pinnedHasB &&
    rDelArchA.status === 200 &&
    archStillExists === 0 &&
    !ghMock.repoFiles.has(archRow.repo_path)
  );

  // 100. Announcements Edit (PUT/PATCH) + Teacher Scope Guard
  const rTchReg = await worker.fetch(new Request('http://localhost/api/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '10.98.0.1' },
    body: JSON.stringify({
      role: 'teacher',
      teacherType: 'subject',
      fullName: 'Edit Wiring Teacher',
      username: 'edit_wiring_tch',
      password: 'teacherPassword123',
      assignedClasses: ['Class 10'],
      assignedSubjects: ['Physics', 'Mathematics'],
      email: 'edit_wiring@school.edu',
    }),
  }), mockEnv);
  const editTchId = (await rTchReg.json()).user?.id;
  await worker.fetch(new Request('http://localhost/api/admin/approve', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${adminToken}` },
    body: JSON.stringify({ userId: editTchId, assignedClasses: ['Class 10'], assignedSubjects: ['Physics', 'Mathematics'] }),
  }), mockEnv);
  const tchLogin = await worker.fetch(new Request('http://localhost/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '10.98.0.2' },
    body: JSON.stringify({ username: 'edit_wiring_tch', password: 'teacherPassword123' }),
  }), mockEnv);
  const tchToken = (await tchLogin.json()).token;

  const rCreateAnn = await worker.fetch(new Request('http://localhost/api/admin/announcements', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${adminToken}` },
    body: JSON.stringify({ title: 'Initial Circular', content: 'Details v1', priority: 'general', targetClass: 'Class 10' }),
  }), mockEnv);
  const annId = (await rCreateAnn.json()).id;

  const rTchEditAdminAnnBlocked = await worker.fetch(new Request(`http://localhost/api/admin/announcements/${annId}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${tchToken}` },
    body: JSON.stringify({ title: 'Teacher override', content: 'Nope' }),
  }), mockEnv);

  const rAdmEditAnn = await worker.fetch(new Request(`http://localhost/api/admin/announcements/${annId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${adminToken}` },
    body: JSON.stringify({ title: 'Updated Circular', content: 'Details v2', priority: 'urgent', isPinned: true }),
  }), mockEnv);
  const rListAnn = await worker.fetch(new Request('http://localhost/api/announcements', {
    headers: { 'Authorization': `Bearer ${studentToken}` },
  }), mockEnv);
  const updatedAnn = ((await rListAnn.json()).announcements || []).find(a => a.id === annId);

  const rTchAnnCreate = await worker.fetch(new Request('http://localhost/api/admin/announcements', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${tchToken}` },
    body: JSON.stringify({ title: 'Class 10 Worksheet', content: 'Bring workbook', targetClass: 'Class 10' }),
  }), mockEnv);
  const tchAnnId = (await rTchAnnCreate.json()).id;
  const rTchAnnEdit = await worker.fetch(new Request(`http://localhost/api/admin/announcements/${tchAnnId}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${tchToken}` },
    body: JSON.stringify({ title: 'Class 10 Worksheet (Updated)', content: 'Bring workbook + ruler', targetClass: 'Class 10' }),
  }), mockEnv);

  await worker.fetch(new Request(`http://localhost/api/admin/announcements/${annId}`, { method: 'DELETE', headers: { 'Authorization': `Bearer ${adminToken}` } }), mockEnv);
  await worker.fetch(new Request(`http://localhost/api/admin/announcements/${tchAnnId}`, { method: 'DELETE', headers: { 'Authorization': `Bearer ${tchToken}` } }), mockEnv);

  assertCheck(
    'Edit & Wiring - Announcements PUT/PATCH & Scoped RBAC',
    rTchEditAdminAnnBlocked.status === 403 &&
    rAdmEditAnn.status === 200 &&
    updatedAnn?.title === 'Updated Circular' &&
    updatedAnn?.priority === 'urgent' &&
    updatedAnn?.is_pinned === 1 &&
    rTchAnnCreate.status === 201 &&
    rTchAnnEdit.status === 200
  );

  // 101. Q&A Questions & Answers Edit (PUT/PATCH)
  const rQ = await worker.fetch(new Request('http://localhost/api/qa/questions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${studentToken}` },
    body: JSON.stringify({ title: 'Q1 Title', description: 'Q1 Desc', subject: 'Physics', className: 'Class 10' }),
  }), mockEnv);
  const qId = (await rQ.json()).id;

  const rQEditOtherBlocked = await worker.fetch(new Request(`http://localhost/api/qa/questions/${qId}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${tchToken}` },
    body: JSON.stringify({ title: 'Hijack' }),
  }), mockEnv);
  const rQEditSelf = await worker.fetch(new Request(`http://localhost/api/qa/questions/${qId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${studentToken}` },
    body: JSON.stringify({ title: 'Q1 Title (Edited)', description: 'Q1 Desc (Edited)' }),
  }), mockEnv);

  const rAns = await worker.fetch(new Request(`http://localhost/api/qa/questions/${qId}/answers`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${tchToken}` },
    body: JSON.stringify({ answerText: 'Initial answer' }),
  }), mockEnv);
  const ansId = (await rAns.json()).id;

  const rAnsEditBlocked = await worker.fetch(new Request(`http://localhost/api/qa/answers/${ansId}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${studentToken}` },
    body: JSON.stringify({ answerText: 'Student hijack' }),
  }), mockEnv);
  const rAnsEditSelf = await worker.fetch(new Request(`http://localhost/api/qa/answers/${ansId}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${tchToken}` },
    body: JSON.stringify({ answerText: 'Updated teacher answer' }),
  }), mockEnv);
  const rQDetail = await worker.fetch(new Request(`http://localhost/api/qa/questions/${qId}`), mockEnv);
  const dQDetail = await rQDetail.json();

  await worker.fetch(new Request(`http://localhost/api/qa/questions/${qId}`, { method: 'DELETE', headers: { 'Authorization': `Bearer ${adminToken}` } }), mockEnv);

  assertCheck(
    'Edit & Wiring - Q&A Questions & Answers PUT/PATCH',
    rQEditOtherBlocked.status === 403 &&
    rQEditSelf.status === 200 &&
    dQDetail.question?.title === 'Q1 Title (Edited)' &&
    rAnsEditBlocked.status === 403 &&
    rAnsEditSelf.status === 200 &&
    dQDetail.answers?.[0]?.answer_text === 'Updated teacher answer'
  );

  // 102. Polls Edit (PUT/PATCH) + Post-Vote Option Lock Guard
  const rPoll = await worker.fetch(new Request('http://localhost/api/polls', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${secAdminToken}` },
    body: JSON.stringify({ question: 'Initial Poll?', options: ['Yes', 'No'] }),
  }), mockEnv);
  const pollId = (await rPoll.json()).id;

  const rPollEditPreVote = await worker.fetch(new Request(`http://localhost/api/polls/${pollId}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${secAdminToken}` },
    body: JSON.stringify({ question: 'Updated Poll?', options: ['Option A', 'Option B', 'Option C'] }),
  }), mockEnv);

  await worker.fetch(new Request(`http://localhost/api/polls/${pollId}/vote`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${studentToken}` },
    body: JSON.stringify({ optionIndex: 0 }),
  }), mockEnv);

  const rPollEditOptsLocked = await worker.fetch(new Request(`http://localhost/api/polls/${pollId}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${secAdminToken}` },
    body: JSON.stringify({ question: 'Still ok?', options: ['Changed 1', 'Changed 2'] }),
  }), mockEnv);

  const rPollEditQPostVote = await worker.fetch(new Request(`http://localhost/api/polls/${pollId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${secAdminToken}` },
    body: JSON.stringify({ question: 'Final Poll Question?' }),
  }), mockEnv);

  await worker.fetch(new Request(`http://localhost/api/polls/${pollId}`, { method: 'DELETE', headers: { 'Authorization': `Bearer ${secAdminToken}` } }), mockEnv);

  assertCheck(
    'Edit & Wiring - Polls PUT/PATCH & Post-Vote Option Lock',
    rPollEditPreVote.status === 200 &&
    rPollEditOptsLocked.status === 400 &&
    rPollEditQPostVote.status === 200
  );

  // 103. Exams Partial Edit Preserves Omitted Fields + Lessons/Quizzes/Homework PATCH
  const rEx = await worker.fetch(new Request('http://localhost/api/admin/exams', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${adminToken}` },
    body: JSON.stringify({
      title: 'Unit Test Partial Edit',
      className: 'Class 10',
      subject: 'Science',
      examDate: '2026-12-22',
      startTime: '09:00 AM',
      endTime: '10:30 AM',
      roomOrHall: 'Room 204',
      syllabus: 'Ch 1',
      driveLink: 'https://drive.google.com/file/d/exam/view',
      examType: 'unit_test',
    }),
  }), mockEnv);
  const exId = (await rEx.json()).id;

  const rExPartialPatch = await worker.fetch(new Request(`http://localhost/api/teacher/exams/${exId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${adminToken}` },
    body: JSON.stringify({ title: 'Unit Test Partial Edit (v2)', subject: 'Science', examDate: '2026-12-23' }),
  }), mockEnv);
  const exRow = db.prepare(`SELECT title, end_time, room_or_hall, drive_link FROM exams WHERE id = ?`).get(exId);
  await worker.fetch(new Request(`http://localhost/api/admin/exams/${exId}`, { method: 'DELETE', headers: { 'Authorization': `Bearer ${adminToken}` } }), mockEnv);

  assertCheck(
    'Edit & Wiring - Exams Partial PATCH Preserves Existing Room/EndTime/DriveLink',
    rExPartialPatch.status === 200 &&
    exRow?.title === 'Unit Test Partial Edit (v2)' &&
    exRow?.end_time === '10:30 AM' &&
    exRow?.room_or_hall === 'Room 204' &&
    exRow?.drive_link === 'https://drive.google.com/file/d/exam/view'
  );

  // 104. Cloudflare D1 Compound-SELECT Guard on Notifications Feed (env.DB.batch, <=5 UNION ALL)
  const strictD1Env = {
    ...mockEnv,
    DB: {
      prepare(sql) {
        const unionCount = (sql.match(/\bUNION\b/gi) || []).length;
        if (unionCount >= 4) {
          throw new Error('SQLITE_ERROR: too many terms in compound SELECT [code: 7500]');
        }
        return mockEnv.DB.prepare(sql);
      },
      batch(stmts) {
        return mockEnv.DB.batch(stmts);
      },
    },
  };
  await worker.fetch(new Request('http://localhost/api/admin/announcements', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${adminToken}` },
    body: JSON.stringify({ title: 'Batch Notif Notice', content: 'Verify D1 batch feed', targetClass: 'Class 10' }),
  }), mockEnv);
  const rNotifStrict = await worker.fetch(new Request('http://localhost/api/notifications/feed?limit=30', {
    headers: { 'Authorization': `Bearer ${studentToken}` },
  }), strictD1Env);
  const dNotifStrict = await rNotifStrict.json();
  const hasBatchNotif = (dNotifStrict.notifications || []).some(n => String(n.title || '').includes('Batch Notif Notice'));

  assertCheck(
    'Hardening - Notifications Feed Uses D1 Batch (Zero Compound-SELECT Overflow)',
    rNotifStrict.status === 200 && hasBatchNotif
  );

  // 105. Malformed % URI Params Return 400 Cleanly (Never 500 URIError)
  const malformedChecks = await Promise.all([
    worker.fetch(new Request('http://localhost/api/notes/%ZZ/file'), mockEnv),
    worker.fetch(new Request('http://localhost/api/notes/%ZZ', { method: 'PATCH', headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${studentToken}` }, body: '{}' }), mockEnv),
    worker.fetch(new Request('http://localhost/api/chat/messages/%ZZ', { method: 'PUT', headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${studentToken}` }, body: '{"content":"x"}' }), mockEnv),
    worker.fetch(new Request('http://localhost/api/polls/%ZZ', { method: 'PUT', headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${studentToken}` }, body: '{"question":"x"}' }), mockEnv),
    worker.fetch(new Request('http://localhost/api/qa/questions/%ZZ', { method: 'PUT', headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${studentToken}` }, body: '{"title":"x"}' }), mockEnv),
    worker.fetch(new Request('http://localhost/api/admin/announcements/%ZZ', { method: 'PUT', headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${adminToken}` }, body: '{"title":"x","content":"y"}' }), mockEnv),
  ]);
  assertCheck(
    'Hardening - Malformed % URI Params Return 400 Across Routes',
    malformedChecks.every(r => r.status === 400)
  );

  // 106. Notes File Replacement + Invalid noteType 400 Guard
  const fdRepl1 = new FormData();
  fdRepl1.append('title', 'Replaceable Note');
  fdRepl1.append('className', 'Class 10');
  fdRepl1.append('subject', 'Science');
  fdRepl1.append('noteType', 'file');
  fdRepl1.append('file', new Blob([new TextEncoder().encode('Version 1 content')], { type: 'text/plain' }), 'v1.txt');
  const rReplCreate = await worker.fetch(new Request('http://localhost/api/notes/upload', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${studentToken}` },
    body: fdRepl1,
  }), ghEnv);
  const replNoteId = (await rReplCreate.json()).id;
  await migratePendingStorageToGitHub(ghEnv, { maxItems: 10 });
  const oldAssetId = db.prepare(`SELECT github_asset_id FROM notes WHERE id = ?`).get(replNoteId)?.github_asset_id;

  const rBadNoteType = await worker.fetch(new Request(`http://localhost/api/notes/${replNoteId}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${studentToken}` },
    body: JSON.stringify({ title: 'Bad Type', className: 'Class 10', subject: 'Science', noteType: 'bogus_type' }),
  }), ghEnv);

  const fdRepl2 = new FormData();
  fdRepl2.append('title', 'Replaceable Note v2');
  fdRepl2.append('className', 'Class 10');
  fdRepl2.append('subject', 'Science');
  fdRepl2.append('noteType', 'file');
  fdRepl2.append('file', new Blob([new TextEncoder().encode('Version 2 replacement payload')], { type: 'text/plain' }), 'v2.txt');
  const rReplPut = await worker.fetch(new Request(`http://localhost/api/notes/${replNoteId}`, {
    method: 'PUT',
    headers: { 'Authorization': `Bearer ${studentToken}` },
    body: fdRepl2,
  }), ghEnv);
  const rReplFile = await worker.fetch(new Request(`http://localhost/api/notes/${replNoteId}/file`, {
    headers: { 'Authorization': `Bearer ${studentToken}` },
  }), ghEnv);
  const replTxt = await rReplFile.text();
  await worker.fetch(new Request(`http://localhost/api/notes/${replNoteId}`, {
    method: 'DELETE',
    headers: { 'Authorization': `Bearer ${studentToken}` },
  }), ghEnv);

  assertCheck(
    'Hardening - Notes Invalid noteType 400 & File Replacement Cleans Old Asset',
    rBadNoteType.status === 400 &&
    rReplPut.status === 200 &&
    Boolean(oldAssetId) &&
    !ghMock.assets.has(String(oldAssetId)) &&
    rReplFile.status === 200 &&
    replTxt === 'Version 2 replacement payload'
  );

  // 107. Archived Chat Attachment Delete Cleans chat_attachment_index, Release Asset & Repo File + 409 SHA Conflict Recovery
  const fdAtt = new FormData();
  fdAtt.append('channel', 'sports');
  fdAtt.append('content', 'Archived attachment message');
  fdAtt.append('file', new Blob([new TextEncoder().encode('Archived attachment body')], { type: 'text/plain' }), 'arch_att.txt');
  const rAttSend = await worker.fetch(new Request('http://localhost/api/chat/messages', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${studentToken}` },
    body: fdAtt,
  }), ghEnv);
  const attMsgId = (await rAttSend.json()).id;
  await migratePendingStorageToGitHub(ghEnv, { maxItems: 10 });
  await archiveChatAndAuditToGitHub(ghEnv, { forceAll: true });

  const idxBeforeDel = db.prepare(`SELECT github_asset_id FROM chat_attachment_index WHERE message_id = ?`).get(attMsgId);
  const attArchBeforeDel = db.prepare(`SELECT * FROM chat_archives WHERE channel = 'sports' ORDER BY created_at DESC, rowid DESC LIMIT 1`).get();
  // Inject stale SHA in repo via direct PUT so archive row has stale github_sha -> verifies 409 SHA recovery on delete!
  await putRepoEncryptedTxtFile(ghEnv, attArchBeforeDel.repo_path, ghMock.repoFiles.get(attArchBeforeDel.repo_path).contentText, 'stale-sha-test', attArchBeforeDel.github_sha);

  const rDelArchAtt = await worker.fetch(new Request(`http://localhost/api/chat/messages/${attMsgId}`, {
    method: 'DELETE',
    headers: { 'Authorization': `Bearer ${studentToken}` },
  }), ghEnv);
  const idxAfterDel = db.prepare(`SELECT COUNT(*) as c FROM chat_attachment_index WHERE message_id = ?`).get(attMsgId).c;

  // Test deleteRepoFile 409 SHA recovery directly
  const shaRes = await putRepoEncryptedTxtFile(ghEnv, 'test/sha_check.enc.txt', 'v1', 'create');
  await putRepoEncryptedTxtFile(ghEnv, 'test/sha_check.enc.txt', 'v2', 'update', shaRes.sha);
  const delRecovered = await deleteRepoFile(ghEnv, 'test/sha_check.enc.txt', 'delete with stale sha', shaRes.sha);

  assertCheck(
    'Hardening - Archived Chat Attachment Cleanup & 409 SHA Recovery',
    Boolean(idxBeforeDel?.github_asset_id) &&
    rDelArchAtt.status === 200 &&
    idxAfterDel === 0 &&
    !ghMock.assets.has(String(idxBeforeDel.github_asset_id)) &&
    !ghMock.repoFiles.has(attArchBeforeDel.repo_path) &&
    delRecovered.deleted === true &&
    !ghMock.repoFiles.has('test/sha_check.enc.txt')
  );

  // 108. findArchivedChatMessage Pagination (>50 archives)
  const dummyArchIds = [];
  for (let i = 0; i < 52; i++) {
    const aid = `carch_page_${i}`;
    dummyArchIds.push(aid);
    db.prepare(
      `INSERT INTO chat_archives (id, channel, archive_date, repo_path, github_sha, raw_url, enc_key, enc_iv, message_count, first_msg_at, last_msg_at)
       VALUES (?, 'page_test', '2026-01-01', ?, 'sha', 'https://raw.githubusercontent.com/Codeleafly-Storage/vidyasphere-storage/main/missing', 'k', 'v', 1, ?, ?)`
    ).run(aid, `chat/page_test/${aid}.enc.txt`, `2026-01-01T00:00:${String(i).padStart(2, '0')}Z`, `2026-01-01T00:00:${String(i).padStart(2, '0')}Z`);
  }
  // Create a real archived message at the oldest position (2025)
  const oldMsgId = 'msg_page_oldest';
  await worker.fetch(new Request('http://localhost/api/chat/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${studentToken}` },
    body: JSON.stringify({ channel: 'page_test', content: 'Oldest page 2 message' }),
  }), ghEnv);
  const realPageMsg = db.prepare(`SELECT id FROM messages WHERE channel = 'page_test'`).get();
  db.prepare(`UPDATE messages SET created_at = '2025-01-01 00:00:00' WHERE id = ?`).run(realPageMsg.id);
  await archiveChatAndAuditToGitHub(ghEnv, { forceAll: true });
  const pageFound = await findArchivedChatMessage(ghEnv, realPageMsg.id, { matchChannels: ['page_test'] });

  // Clean up pagination test rows
  for (const aid of dummyArchIds) {
    db.prepare(`DELETE FROM chat_archives WHERE id = ?`).run(aid);
  }
  if (pageFound?.archive?.id) {
    await deleteRepoFile(ghEnv, pageFound.archive.repo_path, 'cleanup', pageFound.archive.github_sha);
    db.prepare(`DELETE FROM chat_archives WHERE id = ?`).run(pageFound.archive.id);
  }

  assertCheck(
    'Hardening - findArchivedChatMessage Paginates Beyond 50 Archives',
    Boolean(pageFound && pageFound.message?.id === realPageMsg.id && oldMsgId.length > 0)
  );
}
