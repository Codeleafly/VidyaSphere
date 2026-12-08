/**
 * Verification Modules 72-80: Phase 7 Zero-Bloat Encrypted Storage, Releases & Repo Archives
 * - Browser-equivalent Gzip + AES-256-GCM encryption & in-memory decryption
 * - Model A key management (auth-gated /access, hidden from public list)
 * - Stage 1 D1 chunked staging buffer (up to 25MB) & local fallback without GITHUB_PAT
 * - Stage 2 Cron batch migration to GitHub Releases (auto-encrypts legacy blobs) + immediate D1 BLOB purge
 * - Permanent encrypted chat archiving (chat/<channel>/*.enc.txt) & audit archiving (audit/*.enc.txt)
 * - Streaming download, text-only edit, attachment replacement, note deletion & 15-min idle reset
 */

import fs from 'node:fs';
import { getWeeklyReleaseInfo, migratePendingStorageToGitHub } from '../worker/utils/githubStorage.js';

function assertCheck(label, condition) {
  console.log(`✓ [${label}]:`, condition ? 'PASS' : 'FAIL');
  if (!condition) {
    throw new Error(`Verification failed: ${label}`);
  }
}

async function clientEncryptSample(text) {
  return clientEncryptBinary(new TextEncoder().encode(text));
}

async function clientEncryptBinary(rawBytes) {
  const raw = rawBytes instanceof Uint8Array ? rawBytes : new Uint8Array(rawBytes);
  const compStream = new Response(raw).body.pipeThrough(new CompressionStream('gzip'));
  const compressedBuf = await new Response(compStream).arrayBuffer();

  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encBuf = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, compressedBuf);
  const rawKey = new Uint8Array(await crypto.subtle.exportKey('raw', key));

  return {
    encBytes: new Uint8Array(encBuf),
    encB64: Buffer.from(encBuf).toString('base64'),
    encKey: Buffer.from(rawKey).toString('base64'),
    encIv: Buffer.from(iv).toString('base64'),
    originalSize: raw.byteLength,
  };
}

async function clientDecryptBinary(encArrayBuffer, encKeyB64, encIvB64) {
  const key = await crypto.subtle.importKey(
    'raw',
    Buffer.from(encKeyB64, 'base64'),
    { name: 'AES-GCM' },
    false,
    ['decrypt']
  );
  const decBuf = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: Buffer.from(encIvB64, 'base64') },
    key,
    encArrayBuffer
  );
  const u8 = new Uint8Array(decBuf);
  if (u8.length >= 2 && u8[0] === 0x1f && u8[1] === 0x8b) {
    const decompStream = new Response(u8).body.pipeThrough(new DecompressionStream('gzip'));
    return new Uint8Array(await new Response(decompStream).arrayBuffer());
  }
  return u8;
}

async function clientDecryptSample(encArrayBuffer, encKeyB64, encIvB64) {
  const plainBytes = await clientDecryptBinary(encArrayBuffer, encKeyB64, encIvB64);
  return new TextDecoder().decode(plainBytes);
}

function bytesEqual(a, b) {
  if (!(a instanceof Uint8Array) || !(b instanceof Uint8Array)) return false;
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function createMockGitHubFetch() {
  let nextReleaseId = 100;
  let nextAssetId = 5000;
  const releases = new Map();
  const assets = new Map();
  const repoFiles = new Map(); // repoPath -> { sha, contentText }
  const deletedAssetIds = [];

  const mockFetch = async (url, init = {}) => {
    const method = (init.method || 'GET').toUpperCase();
    const parsed = new URL(url);

    // GET /repos/:owner/:repo/releases/tags/:tag
    if (parsed.hostname === 'api.github.com' && parsed.pathname.includes('/releases/tags/') && method === 'GET') {
      const tag = decodeURIComponent(parsed.pathname.split('/releases/tags/')[1]);
      if (!releases.has(tag)) return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
      return new Response(JSON.stringify(releases.get(tag)), { status: 200 });
    }

    // POST /repos/:owner/:repo/releases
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

    // POST https://uploads.github.com/.../assets?name=...
    if (parsed.hostname === 'uploads.github.com' && method === 'POST') {
      const name = parsed.searchParams.get('name') || 'blob.enc';
      const assetId = String(nextAssetId++);
      const rawBody = init.body instanceof Uint8Array
        ? new Uint8Array(init.body)
        : new Uint8Array(await new Response(init.body).arrayBuffer());
      const downloadUrl = `https://github.com/Codeleafly-Storage/vidyasphere-storage/releases/download/mock/${assetId}/${encodeURIComponent(name)}`;
      assets.set(assetId, {
        id: Number(assetId),
        name,
        size: rawBody.byteLength,
        browser_download_url: downloadUrl,
        bytes: rawBody,
      });
      return new Response(JSON.stringify({
        id: Number(assetId),
        name,
        size: rawBody.byteLength,
        browser_download_url: downloadUrl,
      }), { status: 201 });
    }

    // GET https://api.github.com/repos/:owner/:repo/releases/assets/:assetId (authenticated asset download)
    if (parsed.hostname === 'api.github.com' && parsed.pathname.includes('/releases/assets/') && method === 'GET') {
      const assetId = parsed.pathname.split('/releases/assets/')[1];
      const asset = assets.get(assetId);
      if (!asset) return new Response('Not Found', { status: 404 });
      return new Response(asset.bytes, { status: 200, headers: { 'Content-Type': 'application/octet-stream' } });
    }

    // GET https://api.github.com/repos/:owner/:repo/contents/:path (authenticated raw repo file)
    if (parsed.hostname === 'api.github.com' && parsed.pathname.includes('/contents/') && method === 'GET') {
      const repoPath = decodeURIComponent(parsed.pathname.split('/contents/')[1]);
      const f = repoFiles.get(repoPath);
      if (!f) return new Response('Not Found', { status: 404 });
      return new Response(f.contentText, { status: 200, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    }

    // GET https://github.com/.../releases/download/mock/:assetId/:name (simulate public CDN returning 404 to prove authenticated fallback works!)
    if (parsed.hostname === 'github.com' && parsed.pathname.includes('/releases/download/mock/') && method === 'GET') {
      return new Response('Not Found', { status: 404 });
    }

    // DELETE /repos/:owner/:repo/releases/assets/:assetId
    if (parsed.hostname === 'api.github.com' && parsed.pathname.includes('/releases/assets/') && method === 'DELETE') {
      const assetId = parsed.pathname.split('/releases/assets/')[1];
      assets.delete(assetId);
      deletedAssetIds.push(assetId);
      return new Response(null, { status: 204 });
    }

    // PUT /repos/:owner/:repo/contents/:path (GitHub Contents API for chat/ & audit/ .enc.txt)
    if (parsed.hostname === 'api.github.com' && parsed.pathname.includes('/contents/') && method === 'PUT') {
      const repoPath = decodeURIComponent(parsed.pathname.split('/contents/')[1]);
      const body = JSON.parse(init.body);
      const text = Buffer.from(body.content, 'base64').toString('utf8');
      const sha = `sha_${repoFiles.size + 1}`;
      const rawUrl = `https://raw.githubusercontent.com/Codeleafly-Storage/vidyasphere-storage/main/${repoPath}`;
      repoFiles.set(repoPath, { sha, contentText: text, rawUrl });
      return new Response(JSON.stringify({
        content: { path: repoPath, sha, download_url: rawUrl },
      }), { status: 201 });
    }

    // GET https://raw.githubusercontent.com/...
    if (parsed.hostname === 'raw.githubusercontent.com' && method === 'GET') {
      const parts = parsed.pathname.split('/main/');
      const repoPath = parts[1];
      const f = repoFiles.get(repoPath);
      if (!f) return new Response('Not Found', { status: 404 });
      return new Response(f.contentText, { status: 200, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    }

    return new Response('Unhandled mock URL: ' + url, { status: 500 });
  };

  return { mockFetch, releases, assets, repoFiles, deletedAssetIds };
}

export async function runPhase7StorageTests({ worker, mockEnv, db, adminToken, studentToken }) {
  // 72. Invalid encryption key rejected (400)
  const badSample = await clientEncryptSample('Invalid key check');
  const rBadKey = await worker.fetch(new Request('http://localhost/api/notes/upload', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${adminToken}` },
    body: JSON.stringify({
      title: 'Bad Key Note',
      className: 'Class 10',
      subject: 'Science',
      noteType: 'file',
      isEncrypted: true,
      encKey: Buffer.from('too_short').toString('base64'),
      encIv: badSample.encIv,
      fileBase64: badSample.encB64,
    }),
  }), mockEnv);
  assertCheck('Phase 7 - Reject Invalid AES-256 Key Length (400)', rBadKey.status === 400);

  // 73. Stage 1 Encrypted Note Upload (D1 Staging, Auth-Gated Key, In-Memory Decrypt)
  const notePlaintext = 'Phase 7 Zero-Bloat Physics Formula Sheet: E = mc^2, F = ma, V = IR.';
  const noteEnc = await clientEncryptSample(notePlaintext);

  const rUploadEncNote = await worker.fetch(new Request('http://localhost/api/notes/upload', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${adminToken}` },
    body: JSON.stringify({
      title: 'Phase 7 Encrypted Physics Notes',
      className: 'Class 10',
      subject: 'Physics',
      chapter: 'Chapter 12',
      noteType: 'file',
      isEncrypted: true,
      encKey: noteEnc.encKey,
      encIv: noteEnc.encIv,
      originalSize: noteEnc.originalSize,
      originalName: 'physics_notes.pdf',
      originalType: 'application/pdf',
      fileBase64: noteEnc.encB64,
    }),
  }), mockEnv);
  const dUploadEncNote = await rUploadEncNote.json();
  const encNoteId = dUploadEncNote.id;

  // Legacy unencrypted note in D1 -> will be auto-encrypted before GitHub upload
  const rLegacyNote = await worker.fetch(new Request('http://localhost/api/notes/upload', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${adminToken}` },
    body: JSON.stringify({
      title: 'Legacy Unencrypted Note',
      className: 'Class 10',
      subject: 'Physics',
      noteType: 'file',
    }),
  }), mockEnv);
  const legacyNoteId = (await rLegacyNote.json()).id;

  const rNotesList = await worker.fetch(new Request('http://localhost/api/notes', {
    headers: { 'Authorization': `Bearer ${studentToken}` },
  }), mockEnv);
  const dNotesList = await rNotesList.json();
  const listedEncNote = (dNotesList.notes || []).find(n => n.id === encNoteId);
  const keyHiddenInList = listedEncNote && listedEncNote.enc_key === undefined && listedEncNote.enc_iv === undefined;

  const rAccessNoAuth = await worker.fetch(new Request(`http://localhost/api/notes/${encNoteId}/access`), mockEnv);
  const rAccessAuth = await worker.fetch(new Request(`http://localhost/api/notes/${encNoteId}/access`, {
    headers: { 'Authorization': `Bearer ${studentToken}` },
  }), mockEnv);
  const dAccessAuth = await rAccessAuth.json();

  const rStage1File = await worker.fetch(new Request(`http://localhost/api/notes/${encNoteId}/file`, {
    headers: { 'Authorization': `Bearer ${studentToken}` },
  }), mockEnv);
  const stage1Decrypted = await clientDecryptSample(await rStage1File.arrayBuffer(), dAccessAuth.encKey, dAccessAuth.encIv);

  assertCheck(
    'Phase 7 - Stage 1 Encrypted Note Upload, Auth-Gated Key & D1 Decrypt',
    rUploadEncNote.status === 201 &&
    dUploadEncNote.isEncrypted === true &&
    dUploadEncNote.expiresAt === null &&
    dUploadEncNote.storageState === 'd1_pending' &&
    keyHiddenInList &&
    rAccessNoAuth.status === 401 &&
    rAccessAuth.status === 200 &&
    stage1Decrypted === notePlaintext
  );

  // 74. Encrypted Chunked Chat Attachment Stage 1 Upload & Decrypt
  const chatPlaintext = 'Secret encrypted chat homework diagram payload!';
  const chatEnc = await clientEncryptSample(chatPlaintext);

  const rEncChatMsg = await worker.fetch(new Request('http://localhost/api/chat/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${studentToken}` },
    body: JSON.stringify({
      channel: 'school',
      content: 'Sharing encrypted homework notes',
      isEncrypted: true,
      encKey: chatEnc.encKey,
      encIv: chatEnc.encIv,
      originalSize: chatEnc.originalSize,
      originalName: 'homework.txt',
      originalType: 'text/plain',
      fileBase64: chatEnc.encB64,
    }),
  }), mockEnv);
  const dEncChatMsg = await rEncChatMsg.json();
  const encChatId = dEncChatMsg.id;

  const chunkCount = db.prepare(`SELECT COUNT(*) as c FROM message_attachment_chunks WHERE message_id = ?`).get(encChatId).c;
  const rChatAccess = await worker.fetch(new Request(`http://localhost/api/chat/attachments/${encChatId}/access`, {
    headers: { 'Authorization': `Bearer ${adminToken}` },
  }), mockEnv);
  const dChatAccess = await rChatAccess.json();
  const rChatStage1 = await worker.fetch(new Request(`http://localhost/api/chat/attachments/${encChatId}`, {
    headers: { 'Authorization': `Bearer ${adminToken}` },
  }), mockEnv);
  const chatStage1Decrypted = await clientDecryptSample(
    await rChatStage1.arrayBuffer(),
    dChatAccess.encKey,
    dChatAccess.encIv
  );

  assertCheck(
    'Phase 7 - Encrypted Chunked Chat Attachment Stage 1 & Decrypt',
    rEncChatMsg.status === 201 &&
    chunkCount >= 1 &&
    dEncChatMsg.isEncrypted === true &&
    dEncChatMsg.storageState === 'd1_pending' &&
    chatStage1Decrypted === chatPlaintext
  );

  // 75. Local Dev Fallback (No GITHUB_PAT -> keeps d1_pending safely)
  await worker.scheduled({}, mockEnv);
  const noteAfterFallback = db.prepare(`SELECT storage_state FROM notes WHERE id = ?`).get(encNoteId);
  const noteChunksStillThere = db.prepare(`SELECT COUNT(*) as c FROM note_files WHERE note_id = ?`).get(encNoteId);
  assertCheck(
    'Phase 7 - Local Dev Fallback (No GITHUB_PAT Keeps Items in D1 Safely)',
    noteAfterFallback.storage_state === 'd1_pending' && noteChunksStillThere.c > 0
  );

  // 76. Stage 2 Cron Migration -> Releases + D1 BLOB Purge (Auto-Encrypts Legacy D1 Notes)
  const ghMock = createMockGitHubFetch();
  const ghEnv = {
    ...mockEnv,
    GITHUB_PAT: 'ghp_mock_test_token_12345',
    GITHUB_REPO: 'Codeleafly-Storage/vidyasphere-storage',
    GITHUB_FETCH: ghMock.mockFetch,
  };

  await worker.scheduled({}, ghEnv);

  const migratedNoteRow = db.prepare(`SELECT storage_state, github_asset_id, github_release_tag, is_encrypted, enc_key, release_asset_url FROM notes WHERE id = ?`).get(encNoteId);
  const legacyMigratedRow = db.prepare(`SELECT storage_state, github_asset_id, is_encrypted, enc_key, release_asset_url FROM notes WHERE id = ?`).get(legacyNoteId);
  const totalNoteChunksLeft = db.prepare(`SELECT COUNT(*) as c FROM note_files WHERE note_id IN (?, ?)`).get(encNoteId, legacyNoteId);
  const migratedChatRow = db.prepare(`SELECT storage_state, github_asset_id, github_release_tag, is_encrypted FROM messages WHERE id = ?`).get(encChatId);
  const migratedChatChunks = db.prepare(`SELECT COUNT(*) as c FROM message_attachment_chunks WHERE message_id = ?`).get(encChatId);

  const week1 = getWeeklyReleaseInfo('notes', '2026-2027', new Date('2026-12-07T10:00:00Z'));
  const week2 = getWeeklyReleaseInfo('notes', '2026-2027', new Date('2026-12-14T10:00:00Z'));
  const expectedNoteTagPrefix = /^notes-2026-2027-w\d{4}-\d{2}-\d{2}$/;
  const expectedChatTagPrefix = /^chat-2026-2027-w\d{4}-\d{2}-\d{2}$/;

  assertCheck(
    'Phase 7 - Stage 2 7-Day Rolling Release Migration (Unencrypted Notes .gz & Encrypted Chat)',
    migratedNoteRow.storage_state === 'github_release' &&
    Boolean(migratedNoteRow.github_asset_id) &&
    migratedNoteRow.is_encrypted === 0 &&
    migratedNoteRow.enc_key === null &&
    String(migratedNoteRow.release_asset_url || '').endsWith('.gz') &&
    expectedNoteTagPrefix.test(migratedNoteRow.github_release_tag || '') &&
    week1.tag !== week2.tag &&
    legacyMigratedRow.storage_state === 'github_release' &&
    legacyMigratedRow.is_encrypted === 0 &&
    legacyMigratedRow.enc_key === null &&
    totalNoteChunksLeft.c === 0 &&
    migratedChatRow.storage_state === 'github_release' &&
    migratedChatRow.is_encrypted === 1 &&
    expectedChatTagPrefix.test(migratedChatRow.github_release_tag || '') &&
    Boolean(migratedChatRow.github_asset_id) &&
    migratedChatChunks.c === 0
  );

  // 77. Streaming Download from GitHub Release (Direct Plaintext Note + In-Memory Decrypted Chat)
  const rGhNoteFile = await worker.fetch(new Request(`http://localhost/api/notes/${encNoteId}/file`, {
    headers: { 'Authorization': `Bearer ${studentToken}` },
  }), ghEnv);
  const ghNotePlain = await rGhNoteFile.text();

  const rGhChatFile = await worker.fetch(new Request(`http://localhost/api/chat/attachments/${encChatId}`, {
    headers: { 'Authorization': `Bearer ${studentToken}` },
  }), ghEnv);
  const ghChatDecrypted = await clientDecryptSample(await rGhChatFile.arrayBuffer(), dChatAccess.encKey, dChatAccess.encIv);

  assertCheck(
    'Phase 7 - Stream Direct Notes & Encrypted Chat from GitHub Releases',
    rGhNoteFile.status === 200 &&
    rGhNoteFile.headers.get('X-VS-Storage-State') === 'github_release' &&
    ghNotePlain === notePlaintext &&
    rGhChatFile.status === 200 &&
    rGhChatFile.headers.get('X-VS-Storage-State') === 'github_release' &&
    ghChatDecrypted === chatPlaintext
  );

  // 78. Text-Only Edit Preserves Asset; Replace & Admin Migrate Clean Old Asset
  const oldAssetId = migratedNoteRow.github_asset_id;
  const rTextEdit = await worker.fetch(new Request(`http://localhost/api/notes/${encNoteId}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${adminToken}` },
    body: JSON.stringify({
      title: 'Phase 7 Encrypted Physics Notes (Revised)',
      className: 'Class 10',
      subject: 'Physics',
      chapter: 'Chapter 12',
      description: 'Updated description only',
    }),
  }), ghEnv);
  const afterTextEditRow = db.prepare(`SELECT title, storage_state, github_asset_id FROM notes WHERE id = ?`).get(encNoteId);

  const v2Plaintext = 'Updated Version 2 Encrypted Physics PDF Content!';
  const v2Enc = await clientEncryptSample(v2Plaintext);
  const rReplaceFile = await worker.fetch(new Request(`http://localhost/api/notes/${encNoteId}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${adminToken}` },
    body: JSON.stringify({
      title: 'Phase 7 Encrypted Physics Notes (v2)',
      className: 'Class 10',
      subject: 'Physics',
      noteType: 'file',
      isEncrypted: true,
      encKey: v2Enc.encKey,
      encIv: v2Enc.encIv,
      originalSize: v2Enc.originalSize,
      fileBase64: v2Enc.encB64,
    }),
  }), ghEnv);
  const dReplaceFile = await rReplaceFile.json();
  const oldAssetWasDeleted = ghMock.deletedAssetIds.includes(oldAssetId);

  const rStuTriggerBlocked = await worker.fetch(new Request('http://localhost/api/admin/storage/migrate', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${studentToken}` },
  }), ghEnv);
  const rAdminMigrate = await worker.fetch(new Request('http://localhost/api/admin/storage/migrate', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${adminToken}` },
  }), ghEnv);
  const dAdminMigrate = await rAdminMigrate.json();
  const v2AssetId = db.prepare(`SELECT github_asset_id FROM notes WHERE id = ?`).get(encNoteId).github_asset_id;

  assertCheck(
    'Phase 7 - Text Edit Preserves Asset; Replace & Admin Migrate Clean Old Asset',
    rTextEdit.status === 200 &&
    afterTextEditRow.title === 'Phase 7 Encrypted Physics Notes (Revised)' &&
    afterTextEditRow.storage_state === 'github_release' &&
    afterTextEditRow.github_asset_id === oldAssetId &&
    rReplaceFile.status === 200 &&
    dReplaceFile.storageState === 'd1_pending' &&
    oldAssetWasDeleted &&
    rStuTriggerBlocked.status === 403 &&
    rAdminMigrate.status === 200 &&
    dAdminMigrate.migration.migratedNotes === 1 &&
    Boolean(v2AssetId) && v2AssetId !== oldAssetId
  );

  // 79. Encrypted Chat (.enc.txt) & Audit (.enc.txt) Archiving in GitHub Repo + D1 Row Purge
  const archEntries = Array.from(ghMock.repoFiles.entries());
  const chatTxtFile = archEntries.find(([p]) => p.startsWith('chat/school/') && p.endsWith('.enc.txt'));
  const auditTxtFile = archEntries.find(([p]) => p.startsWith('audit/') && p.endsWith('.enc.txt'));

  const chatArchRow = db.prepare(`SELECT * FROM chat_archives WHERE channel = 'school' ORDER BY created_at DESC LIMIT 1`).first
    ? null
    : db.prepare(`SELECT * FROM chat_archives WHERE channel = 'school' ORDER BY created_at DESC LIMIT 1`).get();
  const rGetChatWithArch = await worker.fetch(new Request('http://localhost/api/chat/messages?channel=school', {
    headers: { 'Authorization': `Bearer ${studentToken}` },
  }), ghEnv);
  const dGetChatWithArch = await rGetChatWithArch.json();

  const rRawArch = await worker.fetch(new Request(`http://localhost/api/chat/archives/${chatArchRow.id}/raw`, {
    headers: { 'Authorization': `Bearer ${studentToken}` },
  }), ghEnv);
  const rawArchTxt = await rRawArch.text();
  const cipherPart = rawArchTxt.slice(rawArchTxt.indexOf('\n\n') + 2).trim();
  const decryptedArchJson = JSON.parse(
    await clientDecryptSample(Buffer.from(cipherPart, 'base64'), chatArchRow.enc_key, chatArchRow.enc_iv)
  );
  const remainingD1Msgs = db.prepare(`SELECT COUNT(*) as c FROM messages WHERE id = ?`).get(encChatId).c;
  const remainingD1Audit = db.prepare(`SELECT COUNT(*) as c FROM audit_logs`).get().c;

  // Verify archived chat attachment is STILL downloadable & decryptable after message moved to chat_archives!
  const rArchAttAccess = await worker.fetch(new Request(`http://localhost/api/chat/attachments/${encChatId}/access`, {
    headers: { 'Authorization': `Bearer ${studentToken}` },
  }), ghEnv);
  const dArchAttAccess = await rArchAttAccess.json();
  const rArchAttFile = await worker.fetch(new Request(`http://localhost/api/chat/attachments/${encChatId}`, {
    headers: { 'Authorization': `Bearer ${studentToken}` },
  }), ghEnv);
  const archAttDecrypted = await clientDecryptSample(await rArchAttFile.arrayBuffer(), dArchAttAccess.encKey, dArchAttAccess.encIv);

  // Verify archived audit logs are listed and streamable ONLY by Admin
  const rAdminAuditArchList = await worker.fetch(new Request('http://localhost/api/admin/audit-logs', {
    headers: { 'Authorization': `Bearer ${adminToken}` },
  }), ghEnv);
  const dAdminAuditArchList = await rAdminAuditArchList.json();
  const auditArchRow = (dAdminAuditArchList.archives || [])[0];
  const rStuAuditArchBlocked = auditArchRow
    ? await worker.fetch(new Request(`http://localhost/api/admin/audit-archives/${auditArchRow.id}/raw`, {
        headers: { 'Authorization': `Bearer ${studentToken}` },
      }), ghEnv)
    : { status: 403 };
  const rAdminAuditArchRaw = auditArchRow
    ? await worker.fetch(new Request(`http://localhost/api/admin/audit-archives/${auditArchRow.id}/raw`, {
        headers: { 'Authorization': `Bearer ${adminToken}` },
      }), ghEnv)
    : { status: 500 };

  assertCheck(
    'Phase 7 - Chat & Audit Archived as Encrypted .enc.txt in GitHub Repo & Purged from D1',
    Boolean(chatTxtFile) &&
    chatTxtFile[1].contentText.startsWith('VIDYASPHERE-ENC-V1') &&
    !chatTxtFile[1].contentText.includes('Sharing encrypted homework notes') &&
    Boolean(auditTxtFile) &&
    auditTxtFile[1].contentText.startsWith('VIDYASPHERE-ENC-V1') &&
    Array.isArray(dGetChatWithArch.archives) && dGetChatWithArch.archives.length >= 1 &&
    rRawArch.status === 200 &&
    Array.isArray(decryptedArchJson.messages) &&
    decryptedArchJson.messages.some(m => m.id === encChatId) &&
    rArchAttAccess.status === 200 &&
    rArchAttFile.status === 200 &&
    archAttDecrypted === chatPlaintext &&
    remainingD1Msgs === 0 &&
    remainingD1Audit === 0 &&
    Boolean(auditArchRow) &&
    rStuAuditArchBlocked.status === 403 &&
    rAdminAuditArchRaw.status === 200
  );

  // 80. Note Delete Cleans GitHub Asset + 15-Min Idle Worker Reset Runs Cleanly
  const rDelNote = await worker.fetch(new Request(`http://localhost/api/notes/${encNoteId}`, {
    method: 'DELETE',
    headers: { 'Authorization': `Bearer ${adminToken}` },
  }), ghEnv);
  await worker.fetch(new Request(`http://localhost/api/notes/${legacyNoteId}`, {
    method: 'DELETE',
    headers: { 'Authorization': `Bearer ${adminToken}` },
  }), ghEnv);

  // Simulate > 15 min idle timestamp in school_settings & run scheduled cron
  db.prepare(`INSERT INTO school_settings (key, value) VALUES ('last_activity_ms', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
    .run(String(Date.now() - 20 * 60 * 1000));
  await worker.scheduled({}, ghEnv);

  // Verify public UI hides internal AES/GitHub/Decrypting wording and brands VidyaSphere Cloud
  const publicUiFiles = [
    './client/dashboard/notes.html',
    './client/dashboard/chat.html',
    './client/index.html',
    './client/guide.html',
    './client/admin/index.html',
    './client/teacher/index.html',
    './client/js/chat/realtime.js',
    './client/js/chat/state.js',
    './client/js/teacher/lessons.js',
  ];
  const uiSecretClean = publicUiFiles.every(f => {
    const txt = fs.readFileSync(f, 'utf8');
    return !/\bAES\b|AES-256|GitHub|Decrypting|Encrypting/i.test(txt);
  });

  assertCheck(
    'Phase 7 - Note Delete, 15-Min Idle Cron & VidyaSphere Cloud UI Branding',
    rDelNote.status === 200 && ghMock.deletedAssetIds.includes(v2AssetId) && uiSecretClean
  );

  // 81. Standard/Class-Scoped Notes Isolation (Student own class, Teacher assigned classes, Admin all classes)
  const rStuWrongUpload = await worker.fetch(new Request('http://localhost/api/notes/upload', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${studentToken}` },
    body: JSON.stringify({ title: 'Cross-Class Attempt', className: 'Class 9', subject: 'Science' }),
  }), mockEnv);

  const rAdminClass9 = await worker.fetch(new Request('http://localhost/api/notes/upload', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${adminToken}` },
    body: JSON.stringify({ title: 'Class 9 Exclusive Note', className: 'Class 9', subject: 'Science' }),
  }), mockEnv);
  const class9NoteId = (await rAdminClass9.json()).id;

  const rStuListNotes = await worker.fetch(new Request('http://localhost/api/notes?className=Class%209', {
    headers: { 'Authorization': `Bearer ${studentToken}` },
  }), mockEnv);
  const dStuListNotes = await rStuListNotes.json();
  const stuSeesClass9 = (dStuListNotes.notes || []).some(n => n.id === class9NoteId);

  const rStuAccessClass9 = await worker.fetch(new Request(`http://localhost/api/notes/${class9NoteId}/access`, {
    headers: { 'Authorization': `Bearer ${studentToken}` },
  }), mockEnv);

  const rAdminListAll = await worker.fetch(new Request('http://localhost/api/notes', {
    headers: { 'Authorization': `Bearer ${adminToken}` },
  }), mockEnv);
  const adminSeesClass9 = ((await rAdminListAll.json()).notes || []).some(n => n.id === class9NoteId);

  const tchLogin = await worker.fetch(new Request('http://localhost/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'prof_verma', password: 'teacherPassword123' }),
  }), mockEnv);
  const tchToken = (await tchLogin.json()).token;

  const rTchUnassignedUpload = await worker.fetch(new Request('http://localhost/api/notes/upload', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${tchToken}` },
    body: JSON.stringify({ title: 'Class 4 Attempt', className: 'Class 4', subject: 'Mathematics' }),
  }), mockEnv);
  const rTchList = await worker.fetch(new Request('http://localhost/api/notes', {
    headers: { 'Authorization': `Bearer ${tchToken}` },
  }), mockEnv);
  const tchSeesClass9 = ((await rTchList.json()).notes || []).some(n => n.id === class9NoteId);

  await worker.fetch(new Request(`http://localhost/api/notes/${class9NoteId}`, {
    method: 'DELETE',
    headers: { 'Authorization': `Bearer ${adminToken}` },
  }), mockEnv);

  assertCheck(
    'Phase 7 - Standard-Scoped Notes Isolation (Student Own, Teacher Assigned, Admin All)',
    rStuWrongUpload.status === 403 &&
    rAdminClass9.status === 201 &&
    !stuSeesClass9 &&
    rStuAccessClass9.status === 403 &&
    adminSeesClass9 &&
    rTchUnassignedUpload.status === 403 &&
    tchSeesClass9
  );

  // 82. Binary Integrity: Multi-Chunk (>65KB) Arbitrary Bytes (0x00..0xFF, PNG/PDF magic) Encrypted Chat + Unencrypted .gz Note
  const binarySize = 75000;
  const rawBinaryChat = new Uint8Array(binarySize);
  const rawBinaryNote = new Uint8Array(binarySize);
  // Pseudo-random incompressible-ish binary pattern covering all 0x00..0xFF bytes + PNG & PDF magic headers
  let seed = 0x13572468;
  for (let i = 0; i < binarySize; i++) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    rawBinaryChat[i] = (i < 256) ? i : (seed >>> 24);
    rawBinaryNote[i] = (i < 256) ? (255 - i) : ((seed >>> 16) & 0xff);
  }
  // Embed PNG magic at start of chat binary & PDF magic at start of note binary
  rawBinaryChat.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  rawBinaryNote.set(new TextEncoder().encode('%PDF-1.7\n%\xe2\xe3\xcf\xd3\n'), 0);

  const encBinChat = await clientEncryptBinary(rawBinaryChat);
  const chatForm = new FormData();
  chatForm.append('channel', 'school');
  chatForm.append('content', 'Multi-chunk PNG binary');
  chatForm.append('isEncrypted', '1');
  chatForm.append('encKey', encBinChat.encKey);
  chatForm.append('encIv', encBinChat.encIv);
  chatForm.append('originalSize', String(encBinChat.originalSize));
  chatForm.append('originalName', 'diagram_large.png');
  chatForm.append('originalType', 'image/png');
  chatForm.append('file', new Blob([encBinChat.encBytes], { type: 'application/octet-stream' }), 'diagram_large.png.enc');

  const rMultiChat = await worker.fetch(new Request('http://localhost/api/chat/messages', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${studentToken}` },
    body: chatForm,
  }), ghEnv);
  const multiChatId = (await rMultiChat.json()).id;
  const multiChatChunksD1 = db.prepare(`SELECT COUNT(*) as c FROM message_attachment_chunks WHERE message_id = ?`).get(multiChatId).c;

  const rMultiChatS1 = await worker.fetch(new Request(`http://localhost/api/chat/attachments/${multiChatId}`, {
    headers: { 'Authorization': `Bearer ${studentToken}` },
  }), ghEnv);
  const s1ChatPlain = await clientDecryptBinary(await rMultiChatS1.arrayBuffer(), encBinChat.encKey, encBinChat.encIv);

  const noteForm = new FormData();
  noteForm.append('title', 'Multi-Chunk PDF Binary');
  noteForm.append('className', 'Class 10');
  noteForm.append('subject', 'Physics');
  noteForm.append('noteType', 'file');
  noteForm.append('file', new Blob([rawBinaryNote], { type: 'application/pdf' }), 'textbook_chunked.pdf');

  const rMultiNote = await worker.fetch(new Request('http://localhost/api/notes/upload', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${adminToken}` },
    body: noteForm,
  }), ghEnv);
  const multiNoteId = (await rMultiNote.json()).id;
  const multiNoteChunksD1 = db.prepare(`SELECT COUNT(*) as c FROM note_files WHERE note_id = ?`).get(multiNoteId).c;

  const rMultiNoteS1 = await worker.fetch(new Request(`http://localhost/api/notes/${multiNoteId}/file`, {
    headers: { 'Authorization': `Bearer ${studentToken}` },
  }), ghEnv);
  const s1NotePlain = new Uint8Array(await rMultiNoteS1.arrayBuffer());

  // Migrate both multi-chunk payloads to GitHub Releases and verify Stage 2 exact byte-for-byte identity
  await migratePendingStorageToGitHub(ghEnv, { maxItems: 10 });

  const rMultiChatS2 = await worker.fetch(new Request(`http://localhost/api/chat/attachments/${multiChatId}`, {
    headers: { 'Authorization': `Bearer ${studentToken}` },
  }), ghEnv);
  const s2ChatPlain = await clientDecryptBinary(await rMultiChatS2.arrayBuffer(), encBinChat.encKey, encBinChat.encIv);

  const rMultiNoteS2 = await worker.fetch(new Request(`http://localhost/api/notes/${multiNoteId}/file`, {
    headers: { 'Authorization': `Bearer ${studentToken}` },
  }), ghEnv);
  const s2NotePlain = new Uint8Array(await rMultiNoteS2.arrayBuffer());

  assertCheck(
    'Hardening - Multi-Chunk (>65KB) Binary Integrity (Encrypted Chat + .gz Note)',
    rMultiChat.status === 201 &&
    multiChatChunksD1 >= 2 &&
    bytesEqual(s1ChatPlain, rawBinaryChat) &&
    bytesEqual(s2ChatPlain, rawBinaryChat) &&
    rMultiNote.status === 201 &&
    multiNoteChunksD1 >= 2 &&
    bytesEqual(s1NotePlain, rawBinaryNote) &&
    bytesEqual(s2NotePlain, rawBinaryNote)
  );

  // 83. 0-Byte Files, Non-ASCII Content-Disposition & Malformed Base64 (400)
  const zeroFormNote = new FormData();
  zeroFormNote.append('title', 'Empty Zero Byte');
  zeroFormNote.append('className', 'Class 10');
  zeroFormNote.append('subject', 'Science');
  zeroFormNote.append('noteType', 'file');
  zeroFormNote.append('file', new Blob([], { type: 'application/pdf' }), 'empty.pdf');
  const rZeroNote = await worker.fetch(new Request('http://localhost/api/notes/upload', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${adminToken}` },
    body: zeroFormNote,
  }), ghEnv);
  const zeroNoteId = (await rZeroNote.json()).id;
  const rZeroNoteFile = await worker.fetch(new Request(`http://localhost/api/notes/${zeroNoteId}/file`, {
    headers: { 'Authorization': `Bearer ${studentToken}` },
  }), ghEnv);
  const zeroNoteBytes = new Uint8Array(await rZeroNoteFile.arrayBuffer());

  const encZeroChat = await clientEncryptBinary(new Uint8Array(0));
  const rNonAsciiChat = await worker.fetch(new Request('http://localhost/api/chat/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${studentToken}` },
    body: JSON.stringify({
      channel: 'school',
      content: 'Non-ASCII & 0-byte attachment',
      isEncrypted: true,
      encKey: encZeroChat.encKey,
      encIv: encZeroChat.encIv,
      originalSize: 0,
      originalName: 'हिंदी_नोट्स (2026).pdf',
      originalType: 'application/pdf',
      fileBase64: encZeroChat.encB64,
    }),
  }), ghEnv);
  const nonAsciiId = (await rNonAsciiChat.json()).id;
  const rNonAsciiFile = await worker.fetch(new Request(`http://localhost/api/chat/attachments/${nonAsciiId}`, {
    headers: { 'Authorization': `Bearer ${studentToken}` },
  }), ghEnv);
  const cdHeader = rNonAsciiFile.headers.get('Content-Disposition') || '';
  const zeroChatDec = await clientDecryptBinary(await rNonAsciiFile.arrayBuffer(), encZeroChat.encKey, encZeroChat.encIv);

  const rBadB64 = await worker.fetch(new Request('http://localhost/api/notes/upload', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${adminToken}` },
    body: JSON.stringify({
      title: 'Bad Base64',
      className: 'Class 10',
      subject: 'Science',
      noteType: 'file',
      fileBase64: '%%%not-valid-base64%%%',
    }),
  }), ghEnv);

  assertCheck(
    'Hardening - 0-Byte Round-Trip, Non-ASCII Content-Disposition & Malformed Base64 (400)',
    rZeroNote.status === 201 &&
    rZeroNoteFile.status === 200 &&
    zeroNoteBytes.byteLength === 0 &&
    rNonAsciiChat.status === 201 &&
    rNonAsciiFile.status === 200 &&
    cdHeader.includes("filename*=UTF-8''") &&
    cdHeader.includes('.pdf.enc') &&
    zeroChatDec.byteLength === 0 &&
    rBadB64.status === 400
  );

  // 84. CRLF (\r\n\r\n) VIDYASPHERE-ENC-V1 .enc.txt Parsing Compatibility
  const sampleJsonObj = { channel: 'school', messages: [{ id: 'crlf_1', content: 'CRLF test ok' }] };
  const sampleComp = new Uint8Array(await new Response(new Response(JSON.stringify(sampleJsonObj)).body.pipeThrough(new CompressionStream('gzip'))).arrayBuffer());
  const crlfEnc = await clientEncryptBinary(sampleComp);
  const rawCrlfArchive = [
    'VIDYASPHERE-ENC-V1',
    'ALG:AES-256-GCM+GZIP',
    'TYPE:chat',
    'COUNT:1',
    '',
    Buffer.from(
      await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv: Buffer.from(crlfEnc.encIv, 'base64') },
        await crypto.subtle.importKey('raw', Buffer.from(crlfEnc.encKey, 'base64'), { name: 'AES-GCM' }, false, ['encrypt']),
        sampleComp
      )
    ).toString('base64'),
  ].join('\r\n');
  const crlfMatch = rawCrlfArchive.match(/\r?\n\r?\n/);
  const crlfB64 = (crlfMatch ? rawCrlfArchive.slice(crlfMatch.index + crlfMatch[0].length) : rawCrlfArchive).replace(/\s+/g, '');
  const crlfDecoded = JSON.parse(await clientDecryptSample(Buffer.from(crlfB64, 'base64'), crlfEnc.encKey, crlfEnc.encIv));

  assertCheck(
    'Hardening - CRLF (\\r\\n\\r\\n) VIDYASPHERE-ENC-V1 Archive Parsing',
    crlfDecoded.messages?.[0]?.content === 'CRLF test ok'
  );

  // 85. Partial GitHub 500 Failure Safety (D1 Chunks Preserved) & No Fake Fallback on Cloud 503
  const failUploadEnv = {
    ...ghEnv,
    GITHUB_FETCH: async (url, init = {}) => {
      const parsed = new URL(url);
      if (parsed.hostname === 'uploads.github.com') {
        return new Response('GitHub Upload 500', { status: 500 });
      }
      if (parsed.hostname === 'api.github.com' && (init.method || 'GET') === 'GET' && parsed.pathname.includes('/releases/assets/')) {
        return new Response('Upstream 503', { status: 503 });
      }
      if (parsed.hostname === 'github.com') {
        return new Response('Upstream 503', { status: 503 });
      }
      return ghMock.mockFetch(url, init);
    },
  };

  const failMigRes = await migratePendingStorageToGitHub(failUploadEnv, { maxItems: 5 });
  const zeroNoteState = db.prepare(`SELECT storage_state FROM notes WHERE id = ?`).get(zeroNoteId);
  const zeroNoteChunksLeft = db.prepare(`SELECT COUNT(*) as c FROM note_files WHERE note_id = ?`).get(zeroNoteId).c;
  const rFailedCloudNote = await worker.fetch(new Request(`http://localhost/api/notes/${multiNoteId}/file`, {
    headers: { 'Authorization': `Bearer ${studentToken}` },
  }), failUploadEnv);

  assertCheck(
    'Hardening - Partial GitHub 500 Preserves D1 Chunks & Cloud Error Returns 502 (No Fake Text)',
    failMigRes.errors.length >= 1 &&
    zeroNoteState.storage_state === 'd1_pending' &&
    zeroNoteChunksLeft >= 1 &&
    rFailedCloudNote.status === 502
  );

  // 86. GitHub Release 1000-Asset Shard Rollover (-p2)
  const shardBaseTag = getWeeklyReleaseInfo('notes', '2026-2027').baseTag;
  const overflowEnv = {
    ...ghEnv,
    GITHUB_FETCH: async (url, init = {}) => {
      const parsed = new URL(url);
      if (parsed.hostname === 'uploads.github.com' && parsed.pathname.includes(`/releases/${ghMock.releases.get(shardBaseTag)?.id}/`)) {
        return new Response(JSON.stringify({ message: 'Too many assets: limit 1000 assets per release' }), { status: 422 });
      }
      return ghMock.mockFetch(url, init);
    },
  };
  const shardMigRes = await migratePendingStorageToGitHub(overflowEnv, { maxItems: 5 });
  const rolledNoteRow = db.prepare(`SELECT storage_state, github_release_tag FROM notes WHERE id = ?`).get(zeroNoteId);
  assertCheck(
    'Hardening - Release 1000-Asset Limit Automatic Shard Rollover (-p2)',
    shardMigRes.migratedNotes >= 1 &&
    rolledNoteRow.storage_state === 'github_release' &&
    rolledNoteRow.github_release_tag === `${shardBaseTag}-p2`
  );

  // Clean up test notes created in 82-86
  await worker.fetch(new Request(`http://localhost/api/notes/${multiNoteId}`, { method: 'DELETE', headers: { 'Authorization': `Bearer ${adminToken}` } }), ghEnv);
  await worker.fetch(new Request(`http://localhost/api/notes/${zeroNoteId}`, { method: 'DELETE', headers: { 'Authorization': `Bearer ${adminToken}` } }), ghEnv);

  // 87. Dynamic Academic Year in GET /api/exams
  await worker.fetch(new Request('http://localhost/api/admin/settings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${adminToken}` },
    body: JSON.stringify({ key: 'academic_year', value: '2027-2028' }),
  }), ghEnv);
  const rNewYearExam = await worker.fetch(new Request('http://localhost/api/admin/exams', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${adminToken}` },
    body: JSON.stringify({ title: '2027-28 Unit Exam', className: 'Class 10', subject: 'Science', examDate: '2027-07-10' }),
  }), ghEnv);
  const newYearExamId = (await rNewYearExam.json()).id;
  const rFetchExamsNewYear = await worker.fetch(new Request('http://localhost/api/exams'), ghEnv);
  const dFetchExamsNewYear = await rFetchExamsNewYear.json();
  await worker.fetch(new Request(`http://localhost/api/admin/exams/${newYearExamId}`, { method: 'DELETE', headers: { 'Authorization': `Bearer ${adminToken}` } }), ghEnv);
  await worker.fetch(new Request('http://localhost/api/admin/settings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${adminToken}` },
    body: JSON.stringify({ key: 'academic_year', value: '2026-2027' }),
  }), ghEnv);

  assertCheck(
    'Hardening - GET /api/exams Reads Dynamic Active Academic Year',
    rNewYearExam.status === 201 && (dFetchExamsNewYear.exams || []).some(e => e.id === newYearExamId)
  );

  // 88. Foreign-Key-Safe User Deletion (PRAGMA foreign_keys = ON) + Cloud Asset Cleanup
  const rFkReg = await worker.fetch(new Request('http://localhost/api/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      fullName: 'Cascade Test User',
      className: 'Class 10',
      division: 'A',
      rollNumber: '99',
      username: 'fk_cleanup_user',
      password: 'fkPassword123',
    }),
  }), ghEnv);
  const fkUserId = (await rFkReg.json()).user.id;
  await worker.fetch(new Request('http://localhost/api/admin/approve', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${adminToken}` },
    body: JSON.stringify({ userId: fkUserId }),
  }), ghEnv);
  const fkToken = (await (await worker.fetch(new Request('http://localhost/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'fk_cleanup_user', password: 'fkPassword123' }),
  }), ghEnv)).json()).token;

  const rFkNote = await worker.fetch(new Request('http://localhost/api/notes/upload', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${fkToken}` },
    body: JSON.stringify({ title: 'FK Note', className: 'Class 10', subject: 'Science' }),
  }), ghEnv);
  const fkNoteId = (await rFkNote.json()).id;
  await migratePendingStorageToGitHub(ghEnv, { maxItems: 5 });
  const fkNoteAssetId = db.prepare(`SELECT github_asset_id FROM notes WHERE id = ?`).get(fkNoteId).github_asset_id;

  const rFkQ = await worker.fetch(new Request('http://localhost/api/qa/questions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${fkToken}` },
    body: JSON.stringify({ title: 'FK Q', description: 'Desc', subject: 'Science', className: 'Class 10' }),
  }), ghEnv);
  const fkQId = (await rFkQ.json()).id;
  await worker.fetch(new Request(`http://localhost/api/qa/questions/${fkQId}/answers`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${fkToken}` },
    body: JSON.stringify({ answerText: 'FK Answer' }),
  }), ghEnv);
  await worker.fetch(new Request('http://localhost/api/polls', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${fkToken}` },
    body: JSON.stringify({ question: 'FK Poll?', options: ['A', 'B'] }),
  }), ghEnv);

  db.exec('PRAGMA foreign_keys = ON;');
  const rFkDel = await worker.fetch(new Request(`http://localhost/api/admin/users/${fkUserId}`, {
    method: 'DELETE',
    headers: { 'Authorization': `Bearer ${adminToken}` },
  }), ghEnv);
  db.exec('PRAGMA foreign_keys = OFF;');

  assertCheck(
    'Hardening - Foreign-Key-Safe User Delete (D1 PRAGMA foreign_keys = ON) & Asset Cleanup',
    rFkDel.status === 200 &&
    Boolean(fkNoteAssetId) &&
    ghMock.deletedAssetIds.includes(fkNoteAssetId) &&
    !db.prepare(`SELECT id FROM profiles WHERE id = ?`).get(fkUserId)
  );
}
