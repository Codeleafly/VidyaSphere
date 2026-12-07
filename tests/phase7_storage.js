/**
 * Verification Modules 72-79: Phase 7 Zero-Bloat Encrypted Storage & GitHub Releases Migration
 * - Browser-equivalent Gzip + AES-256-GCM encryption & in-memory decryption
 * - Model A key management (auth-gated /access, hidden from public list)
 * - Stage 1 D1 staging buffer (0 Worker compression) & local fallback without GITHUB_PAT
 * - Stage 2 Cron batch migration to GitHub Releases + immediate D1 BLOB purge
 * - Unencrypted legacy notes strictly excluded from public GitHub upload
 * - Streaming download from github_release, metadata-only edit, attachment replacement, & delete/expiry cleanup
 */

function assertCheck(label, condition) {
  console.log(`✓ [${label}]:`, condition ? 'PASS' : 'FAIL');
  if (!condition) {
    throw new Error(`Verification failed: ${label}`);
  }
}

async function clientEncryptSample(text) {
  const raw = new TextEncoder().encode(text);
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

async function clientDecryptSample(encArrayBuffer, encKeyB64, encIvB64) {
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
    return new TextDecoder().decode(await new Response(decompStream).arrayBuffer());
  }
  return new TextDecoder().decode(decBuf);
}

function createMockGitHubFetch() {
  let nextReleaseId = 100;
  let nextAssetId = 5000;
  const releases = new Map(); // tag -> { id, tag_name, upload_url }
  const assets = new Map();   // assetId -> { id, name, bytes, download_url }
  const deletedAssetIds = [];

  const mockFetch = async (url, init = {}) => {
    const method = (init.method || 'GET').toUpperCase();
    const parsed = new URL(url);

    // GET /repos/:owner/:repo/releases/tags/:tag
    if (parsed.hostname === 'api.github.com' && parsed.pathname.includes('/releases/tags/') && method === 'GET') {
      const tag = decodeURIComponent(parsed.pathname.split('/releases/tags/')[1]);
      if (!releases.has(tag)) {
        return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
      }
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
        upload_url: `https://uploads.github.com/repos/Codeleafly/VidyaSphere/releases/${id}/assets{?name,label}`,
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
      const downloadUrl = `https://github.com/Codeleafly/VidyaSphere/releases/download/mock/${assetId}/${encodeURIComponent(name)}`;
      const assetObj = {
        id: Number(assetId),
        name,
        size: rawBody.byteLength,
        browser_download_url: downloadUrl,
        bytes: rawBody,
      };
      assets.set(assetId, assetObj);
      return new Response(JSON.stringify({
        id: Number(assetId),
        name,
        size: rawBody.byteLength,
        browser_download_url: downloadUrl,
      }), { status: 201 });
    }

    // GET https://github.com/.../releases/download/mock/:assetId/:name
    if (parsed.hostname === 'github.com' && parsed.pathname.includes('/releases/download/mock/') && method === 'GET') {
      const assetId = parsed.pathname.split('/releases/download/mock/')[1].split('/')[0];
      const asset = assets.get(assetId);
      if (!asset) return new Response('Not Found', { status: 404 });
      return new Response(asset.bytes, {
        status: 200,
        headers: { 'Content-Type': 'application/octet-stream' },
      });
    }

    // DELETE /repos/:owner/:repo/releases/assets/:assetId
    if (parsed.hostname === 'api.github.com' && parsed.pathname.includes('/releases/assets/') && method === 'DELETE') {
      const assetId = parsed.pathname.split('/releases/assets/')[1];
      assets.delete(assetId);
      deletedAssetIds.push(assetId);
      return new Response(null, { status: 204 });
    }

    return new Response('Unhandled mock URL: ' + url, { status: 500 });
  };

  return { mockFetch, releases, assets, deletedAssetIds };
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

  // 73. Stage 1 Encrypted Note & Chat Attachment Upload (Verbatim D1 Staging, Model A Key Privacy)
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

  // Verify unencrypted legacy note exists for later exclusion test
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

  // Verify public list does NOT expose enc_key or enc_iv
  const rNotesList = await worker.fetch(new Request('http://localhost/api/notes'), mockEnv);
  const dNotesList = await rNotesList.json();
  const listedEncNote = (dNotesList.notes || []).find(n => n.id === encNoteId);
  const keyHiddenInList = listedEncNote && listedEncNote.enc_key === undefined && listedEncNote.enc_iv === undefined;

  // Verify /access requires active auth (401 without token) and returns keys with auth
  const rAccessNoAuth = await worker.fetch(new Request(`http://localhost/api/notes/${encNoteId}/access`), mockEnv);
  const rAccessAuth = await worker.fetch(new Request(`http://localhost/api/notes/${encNoteId}/access`, {
    headers: { 'Authorization': `Bearer ${studentToken}` },
  }), mockEnv);
  const dAccessAuth = await rAccessAuth.json();

  // Download from D1 staging and decrypt in-memory
  const rStage1File = await worker.fetch(new Request(`http://localhost/api/notes/${encNoteId}/file`), mockEnv);
  const stage1CipherBuf = await rStage1File.arrayBuffer();
  const stage1Decrypted = await clientDecryptSample(stage1CipherBuf, dAccessAuth.encKey, dAccessAuth.encIv);

  assertCheck(
    'Phase 7 - Stage 1 Encrypted Note Upload, Auth-Gated Key & D1 Decrypt',
    rUploadEncNote.status === 201 &&
    dUploadEncNote.isEncrypted === true &&
    dUploadEncNote.storageState === 'd1_pending' &&
    keyHiddenInList &&
    rAccessNoAuth.status === 401 &&
    rAccessAuth.status === 200 &&
    stage1Decrypted === notePlaintext
  );

  // 74. Encrypted Chat Attachment Stage 1 Upload & Decrypt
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
    'Phase 7 - Encrypted Chat Attachment Stage 1 & In-Memory Decrypt',
    rEncChatMsg.status === 201 &&
    dEncChatMsg.isEncrypted === true &&
    dEncChatMsg.storageState === 'd1_pending' &&
    chatStage1Decrypted === chatPlaintext
  );

  // 75. Local Dev Fallback (No GITHUB_PAT -> scheduled cron keeps d1_pending safely)
  await worker.scheduled({}, mockEnv);
  const noteAfterFallback = db.prepare(`SELECT storage_state FROM notes WHERE id = ?`).get(encNoteId);
  const noteChunksStillThere = db.prepare(`SELECT COUNT(*) as c FROM note_files WHERE note_id = ?`).get(encNoteId);
  assertCheck(
    'Phase 7 - Local Dev Fallback (No GITHUB_PAT Keeps Items in D1 Safely)',
    noteAfterFallback.storage_state === 'd1_pending' && noteChunksStillThere.c > 0
  );

  // 76. Stage 2 Cron Batch Migration -> GitHub Releases + Immediate D1 BLOB Purge
  const ghMock = createMockGitHubFetch();
  const ghEnv = {
    ...mockEnv,
    GITHUB_PAT: 'ghp_mock_test_token_12345',
    GITHUB_REPO: 'Codeleafly/VidyaSphere',
    GITHUB_FETCH: ghMock.mockFetch,
  };

  await worker.scheduled({}, ghEnv);

  const migratedNoteRow = db.prepare(`SELECT storage_state, github_asset_id, release_asset_url, github_release_tag FROM notes WHERE id = ?`).get(encNoteId);
  const migratedNoteChunks = db.prepare(`SELECT COUNT(*) as c FROM note_files WHERE note_id = ?`).get(encNoteId);
  const migratedChatRow = db.prepare(`SELECT storage_state, github_asset_id, release_asset_url, github_release_tag FROM messages WHERE id = ?`).get(encChatId);
  const migratedChatBlobs = db.prepare(`SELECT COUNT(*) as c FROM message_attachments WHERE message_id = ?`).get(encChatId);
  const legacyNoteRow = db.prepare(`SELECT storage_state, github_asset_id FROM notes WHERE id = ?`).get(legacyNoteId);

  assertCheck(
    'Phase 7 - Stage 2 Cron Batch Migration & D1 BLOB Cleanup (Public Safety Guard)',
    migratedNoteRow.storage_state === 'github_release' &&
    Boolean(migratedNoteRow.github_asset_id) &&
    migratedNoteRow.github_release_tag === 'notes-2026-2027' &&
    migratedNoteChunks.c === 0 &&
    migratedChatRow.storage_state === 'github_release' &&
    Boolean(migratedChatRow.github_asset_id) &&
    migratedChatRow.github_release_tag === 'chat-2026-2027' &&
    migratedChatBlobs.c === 0 &&
    legacyNoteRow.storage_state === 'd1_pending' &&
    legacyNoteRow.github_asset_id === null
  );

  // 77. Streaming Download from GitHub Release & Browser Decryption (After D1 BLOBs Deleted)
  const rGhNoteFile = await worker.fetch(new Request(`http://localhost/api/notes/${encNoteId}/file`), ghEnv);
  const ghNoteDecrypted = await clientDecryptSample(await rGhNoteFile.arrayBuffer(), dAccessAuth.encKey, dAccessAuth.encIv);

  const rGhChatFile = await worker.fetch(new Request(`http://localhost/api/chat/attachments/${encChatId}`, {
    headers: { 'Authorization': `Bearer ${studentToken}` },
  }), ghEnv);
  const ghChatDecrypted = await clientDecryptSample(await rGhChatFile.arrayBuffer(), dChatAccess.encKey, dChatAccess.encIv);

  assertCheck(
    'Phase 7 - Stream Encrypted Assets from GitHub Releases & Decrypt',
    rGhNoteFile.status === 200 &&
    rGhNoteFile.headers.get('X-VS-Storage-State') === 'github_release' &&
    ghNoteDecrypted === notePlaintext &&
    rGhChatFile.status === 200 &&
    rGhChatFile.headers.get('X-VS-Storage-State') === 'github_release' &&
    ghChatDecrypted === chatPlaintext
  );

  // 78. Text-Only Edit Updates D1 Only; Attachment Replacement Deletes Old GitHub Asset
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

  // Migrate v2 to GitHub via Admin manual trigger & verify storage status endpoint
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
    'Phase 7 - Text-Only Edit Preserves Asset; Replace & Admin Migrate Clean Old Asset',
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

  // 79. Note Deletion & 7-Day Chat Auto-Purge Clean Up GitHub Release Assets
  const chatAssetId = migratedChatRow.github_asset_id;

  // Delete note via API -> cleans v2AssetId from GitHub
  const rDelNote = await worker.fetch(new Request(`http://localhost/api/notes/${encNoteId}`, {
    method: 'DELETE',
    headers: { 'Authorization': `Bearer ${adminToken}` },
  }), ghEnv);
  await worker.fetch(new Request(`http://localhost/api/notes/${legacyNoteId}`, {
    method: 'DELETE',
    headers: { 'Authorization': `Bearer ${adminToken}` },
  }), ghEnv);

  // Age chat message past 7 days and run scheduled cron -> cleans chatAssetId from GitHub
  db.prepare(`UPDATE messages SET created_at = datetime('now', '-8 days') WHERE id = ?`).run(encChatId);
  await worker.scheduled({}, ghEnv);

  const msgPurged = db.prepare(`SELECT COUNT(*) as c FROM messages WHERE id = ?`).get(encChatId);
  assertCheck(
    'Phase 7 - Delete & 7-Day Purge Automatically Remove GitHub Release Assets',
    rDelNote.status === 200 &&
    ghMock.deletedAssetIds.includes(v2AssetId) &&
    ghMock.deletedAssetIds.includes(chatAssetId) &&
    msgPurged.c === 0
  );
}
