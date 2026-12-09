/**
 * Phase 7: Zero-Bloat Encrypted Storage, GitHub Releases & Encrypted Repo Archives
 * - Stage 1 writes files (up to 25MB, chunked) to D1 staging tables (d1_pending) for ~15-25 mins
 * - Stage 2 cron migrates files to Public GitHub Releases (AES-256-GCM .enc blobs)
 *   and archives chat messages + audit logs as encrypted .enc.txt files in GitHub repo folders
 * - Immediately purges migrated BLOBs & archived rows from D1 to minimize Free Tier footprint
 * - Local dev / test fallback: skips GitHub API cleanly when GITHUB_PAT is absent
 */

import { compressData, decompressData, toUint8Array, parseUtcTimestamp, decodeBase64Strict } from './compression.js';
import { generateId } from '../auth/crypto.js';

function getFetchImpl(env) {
  return env?.GITHUB_FETCH || globalThis.fetch;
}

export function getGitHubConfig(env) {
  const pat = String(env?.GITHUB_PAT || '').trim();
  const repo = String(env?.GITHUB_REPO || 'Codeleafly-Storage/vidyasphere-storage').trim();
  return {
    enabled: Boolean(pat && repo && repo.includes('/')),
    pat,
    repo,
  };
}

function ghHeaders(pat, extra = {}) {
  return {
    'Authorization': `Bearer ${pat}`,
    'Accept': 'application/vnd.github+json',
    'User-Agent': 'VidyaSphere-Edge-Worker/2.1',
    'X-GitHub-Api-Version': '2022-11-28',
    ...extra,
  };
}

function bytesToBase64(bytes) {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

/**
 * Validate base64 AES-256-GCM key (32 bytes) and IV (12 bytes).
 */
export function validateEncryptedMetadata(encKey, encIv) {
  if (!encKey || !encIv || typeof encKey !== 'string' || typeof encIv !== 'string') {
    return { error: 'Encryption key and IV are required for encrypted uploads' };
  }
  try {
    const keyBin = atob(encKey.trim());
    const ivBin = atob(encIv.trim());
    if (keyBin.length !== 32) {
      return { error: 'Invalid AES-256 encryption key length (expected 32 bytes)' };
    }
    if (ivBin.length !== 12) {
      return { error: 'Invalid AES-GCM IV length (expected 12 bytes)' };
    }
    return { encKey: encKey.trim(), encIv: encIv.trim() };
  } catch {
    return { error: 'Malformed base64 encryption key or IV' };
  }
}

/**
 * Encrypt raw or gzip-compressed bytes with a fresh 256-bit AES-GCM key.
 * Used for server-side archiving of chat/audit logs and encrypting legacy D1 blobs before public GitHub upload.
 */
export async function encryptBytesAesGcm(rawBytes, ensureGzip = true) {
  let payload = toUint8Array(rawBytes);
  if (ensureGzip) {
    const isGzip = payload.length >= 2 && payload[0] === 0x1f && payload[1] === 0x8b;
    if (!isGzip) {
      payload = new Uint8Array(await compressData(payload));
    }
  }

  const key = await crypto.subtle.generateKey(
    { name: 'AES-GCM', length: 256 },
    true,
    ['encrypt', 'decrypt']
  );
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encBuf = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, payload);
  const rawKey = new Uint8Array(await crypto.subtle.exportKey('raw', key));

  return {
    encBytes: new Uint8Array(encBuf),
    encKey: bytesToBase64(rawKey),
    encIv: bytesToBase64(iv),
  };
}

export async function getActiveAcademicYear(env) {
  try {
    const row = await env.DB.prepare(`SELECT value FROM school_settings WHERE key = 'academic_year'`).first();
    if (row?.value) return String(row.value).trim();
  } catch { /* ignore */ }
  return '2026-2027';
}

/**
 * Compute deterministic 7-day rolling period Release tag & title.
 * Every 7 days automatically rolls over to a new GitHub Release so no single release overflows.
 */
export function getWeeklyReleaseInfo(prefix, year, dateInput = new Date(), shard = 1) {
  let d = dateInput instanceof Date ? dateInput : parseUtcTimestamp(dateInput);
  if (isNaN(d.getTime())) d = new Date();
  const weekMs = 7 * 24 * 60 * 60 * 1000;
  const periodIndex = Math.floor(d.getTime() / weekMs);
  const startIso = new Date(periodIndex * weekMs).toISOString().slice(0, 10);
  const endIso = new Date((periodIndex + 1) * weekMs - 1).toISOString().slice(0, 10);
  const label = prefix === 'notes' ? 'Notes' : 'Chat Attachments';
  const baseTag = `${prefix}-${year}-w${startIso}`;
  const partNum = Math.max(1, Number(shard) || 1);
  return {
    baseTag,
    tag: partNum > 1 ? `${baseTag}-p${partNum}` : baseTag,
    title: partNum > 1
      ? `VidyaSphere ${label} (${year} | ${startIso} to ${endIso} | Part ${partNum})`
      : `VidyaSphere ${label} (${year} | ${startIso} to ${endIso})`,
    periodStart: startIso,
    periodEnd: endIso,
    shard: partNum,
  };
}

export async function getOrCreateRelease(env, tag, releaseName, releaseCache = new Map()) {
  if (releaseCache.has(tag)) return releaseCache.get(tag);

  const cfg = getGitHubConfig(env);
  if (!cfg.enabled) throw new Error('GITHUB_PAT is not configured');

  const fetchImpl = getFetchImpl(env);
  const tagUrl = `https://api.github.com/repos/${cfg.repo}/releases/tags/${encodeURIComponent(tag)}`;

  let res = await fetchImpl(tagUrl, { method: 'GET', headers: ghHeaders(cfg.pat) });
  if (res.status === 200) {
    const data = await res.json();
    const rel = {
      id: data.id,
      upload_url: data.upload_url,
      tag_name: data.tag_name || tag,
      assetCount: Array.isArray(data.assets) ? data.assets.length : 0,
    };
    releaseCache.set(tag, rel);
    return rel;
  }

  if (res.status !== 404) {
    const errTxt = await res.text().catch(() => '');
    throw new Error(`GitHub release lookup failed (${res.status}): ${errTxt.slice(0, 200)}`);
  }

  const createUrl = `https://api.github.com/repos/${cfg.repo}/releases`;
  res = await fetchImpl(createUrl, {
    method: 'POST',
    headers: ghHeaders(cfg.pat, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      tag_name: tag,
      name: releaseName,
      body: 'VidyaSphere Zero-Knowledge Binary Storage (7-day rolling release vault).',
      draft: false,
      prerelease: false,
    }),
  });

  if (res.status === 422) {
    res = await fetchImpl(tagUrl, { method: 'GET', headers: ghHeaders(cfg.pat) });
  }

  if (!res.ok) {
    const errTxt = await res.text().catch(() => '');
    throw new Error(`GitHub release creation failed (${res.status}): ${errTxt.slice(0, 200)}`);
  }

  const data = await res.json();
  const rel = {
    id: data.id,
    upload_url: data.upload_url,
    tag_name: data.tag_name || tag,
    assetCount: Array.isArray(data.assets) ? data.assets.length : 0,
  };
  releaseCache.set(tag, rel);
  return rel;
}

export async function uploadAssetToRelease(env, release, assetName, uint8Bytes) {
  const cfg = getGitHubConfig(env);
  if (!cfg.enabled) throw new Error('GITHUB_PAT is not configured');

  const fetchImpl = getFetchImpl(env);
  const baseUploadUrl = String(release.upload_url || '').replace(/\{[^}]*\}/g, '');
  if (!baseUploadUrl) throw new Error('Invalid GitHub release upload_url');

  const payloadBytes = toUint8Array(uint8Bytes);

  const doUpload = async (name) => {
    const uploadEndpoint = `${baseUploadUrl}?name=${encodeURIComponent(name)}`;
    return await fetchImpl(uploadEndpoint, {
      method: 'POST',
      headers: ghHeaders(cfg.pat, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(payloadBytes.byteLength),
      }),
      body: payloadBytes,
    });
  };

  let res = await doUpload(assetName);
  let errTxt = '';
  if (res.status === 422) {
    errTxt = await res.text().catch(() => '');
    const isAssetLimit = /asset|limit|maximum|1000|too many/i.test(errTxt) && !/already_exists/i.test(errTxt);
    if (!isAssetLimit) {
      const uniqueName = /(\.[^.]+)$/.test(assetName)
        ? assetName.replace(/(\.[^.]+)$/, `_${Date.now()}$1`)
        : `${assetName}_${Date.now()}`;
      res = await doUpload(uniqueName);
      if (!res.ok) errTxt = await res.text().catch(() => '');
    }
  } else if (!res.ok) {
    errTxt = await res.text().catch(() => '');
  }

  if (!res.ok) {
    const err = new Error(`GitHub asset upload failed (${res.status}): ${errTxt.slice(0, 200)}`);
    if ((res.status === 422 || res.status === 403) && /asset|limit|maximum|1000|too many/i.test(errTxt)) {
      err.isReleaseFull = true;
    }
    throw err;
  }

  const data = await res.json();
  if (typeof release.assetCount === 'number') release.assetCount += 1;
  return {
    assetId: String(data.id),
    downloadUrl: data.browser_download_url,
    size: data.size || payloadBytes.byteLength,
  };
}

const MAX_ASSETS_PER_RELEASE_SHARD = 950;

async function getReleaseShardFromSettings(env, baseTag) {
  try {
    const row = await env.DB.prepare(`SELECT value FROM school_settings WHERE key = ?`).bind(`gh_shard_${baseTag}`).first();
    const n = Number(row?.value);
    return Number.isInteger(n) && n >= 1 ? n : 1;
  } catch {
    return 1;
  }
}

async function saveReleaseShardToSettings(env, baseTag, shard) {
  try {
    await env.DB.prepare(
      `INSERT INTO school_settings (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`
    ).bind(`gh_shard_${baseTag}`, String(shard)).run();
  } catch { /* ignore */ }
}

async function getD1CountForReleaseTag(env, prefix, tag) {
  try {
    const table = prefix === 'notes' ? 'notes' : 'messages';
    const row = await env.DB.prepare(`SELECT COUNT(*) as c FROM ${table} WHERE github_release_tag = ?`).bind(tag).first();
    return row?.c || 0;
  } catch {
    return 0;
  }
}

async function uploadWithShardRollover(env, prefix, year, dateInput, assetName, uploadBytes, releaseCache) {
  const baseInfo = getWeeklyReleaseInfo(prefix, year, dateInput, 1);
  let shard = await getReleaseShardFromSettings(env, baseInfo.baseTag);

  for (let attempt = 0; attempt < 5; attempt++) {
    const relInfo = getWeeklyReleaseInfo(prefix, year, dateInput, shard);
    const d1Count = await getD1CountForReleaseTag(env, prefix, relInfo.tag);
    if (d1Count >= MAX_ASSETS_PER_RELEASE_SHARD) {
      shard += 1;
      await saveReleaseShardToSettings(env, baseInfo.baseTag, shard);
      continue;
    }

    const release = await getOrCreateRelease(env, relInfo.tag, relInfo.title, releaseCache);
    if ((release.assetCount || 0) >= MAX_ASSETS_PER_RELEASE_SHARD) {
      shard += 1;
      await saveReleaseShardToSettings(env, baseInfo.baseTag, shard);
      continue;
    }

    try {
      const uploaded = await uploadAssetToRelease(env, release, assetName, uploadBytes);
      return { uploaded, releaseTag: release.tag_name || relInfo.tag };
    } catch (err) {
      if (err.isReleaseFull) {
        shard += 1;
        await saveReleaseShardToSettings(env, baseInfo.baseTag, shard);
        continue;
      }
      throw err;
    }
  }

  throw new Error(`Exceeded maximum release shard attempts for ${baseInfo.baseTag}`);
}

export async function deleteGitHubAsset(env, assetId) {
  if (!assetId) return { deleted: false, skipped: true };
  const cfg = getGitHubConfig(env);
  if (!cfg.enabled) return { deleted: false, skipped: true };

  const fetchImpl = getFetchImpl(env);
  const url = `https://api.github.com/repos/${cfg.repo}/releases/assets/${encodeURIComponent(String(assetId))}`;

  try {
    const res = await fetchImpl(url, {
      method: 'DELETE',
      headers: ghHeaders(cfg.pat),
    });
    if (res.status === 204 || res.status === 404) {
      return { deleted: true };
    }
    const errTxt = await res.text().catch(() => '');
    console.warn(`GitHub asset delete warning (${res.status}) for ${assetId}: ${errTxt.slice(0, 150)}`);
    return { deleted: false, error: `HTTP ${res.status}` };
  } catch (err) {
    console.warn(`GitHub asset delete error for ${assetId}:`, err.message);
    return { deleted: false, error: err.message };
  }
}

export async function streamGitHubReleaseAsset(env, releaseAssetUrl, assetId = null) {
  const fetchImpl = getFetchImpl(env);
  const cfg = getGitHubConfig(env);

  // Use authenticated GitHub Releases Asset API when PAT & assetId exist (works even if public CDN returns 404)
  let lastApiRes = null;
  if (cfg.enabled && assetId) {
    let currentUrl = `https://api.github.com/repos/${cfg.repo}/releases/assets/${encodeURIComponent(String(assetId))}`;
    lastApiRes = await fetchImpl(currentUrl, {
      method: 'GET',
      headers: ghHeaders(cfg.pat, { 'Accept': 'application/octet-stream' }),
      redirect: 'manual',
    });
    for (let hop = 0; hop < 3 && lastApiRes.status >= 300 && lastApiRes.status < 400; hop++) {
      const loc = lastApiRes.headers.get('location');
      if (!loc) break;
      try { await lastApiRes.body?.cancel?.(); } catch { /* ignore */ }
      currentUrl = new URL(loc, currentUrl).toString();
      lastApiRes = await fetchImpl(currentUrl, {
        method: 'GET',
        headers: { 'User-Agent': 'VidyaSphere-Edge-Worker/2.1' },
        redirect: 'manual',
      });
    }
    if (lastApiRes.ok) return lastApiRes;
  }

  if (!releaseAssetUrl) {
    return lastApiRes || new Response('Missing release asset URL', { status: 502 });
  }

  return await fetchImpl(releaseAssetUrl, {
    method: 'GET',
    headers: { 'User-Agent': 'VidyaSphere-Edge-Worker/2.1' },
  });
}

export async function runBatchedStatements(env, stmts, batchSize = 20) {
  for (let i = 0; i < stmts.length; i += batchSize) {
    await env.DB.batch(stmts.slice(i, i + batchSize));
  }
}

export async function storeBinaryChunks(env, tableName, idColumn, recordId, rawBytes) {
  const CHUNK_SIZE = 60000;
  const bytes = toUint8Array(rawBytes);
  const chunkQueries = [];
  if (bytes.length === 0) {
    chunkQueries.push(
      env.DB.prepare(`INSERT INTO ${tableName} (${idColumn}, chunk_index, chunk_data) VALUES (?, 0, ?)`)
        .bind(recordId, new Uint8Array(0))
    );
  } else {
    let chunkIdx = 0;
    for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
      const chunkSlice = bytes.slice(i, i + CHUNK_SIZE);
      chunkQueries.push(
        env.DB.prepare(`INSERT INTO ${tableName} (${idColumn}, chunk_index, chunk_data) VALUES (?, ?, ?)`)
          .bind(recordId, chunkIdx++, chunkSlice)
      );
    }
  }
  await runBatchedStatements(env, chunkQueries, 20);
}

export async function assembleNoteChunks(env, noteId) {
  const { results: chunks } = await env.DB.prepare(
    `SELECT chunk_data FROM note_files WHERE note_id = ? ORDER BY chunk_index ASC`
  ).bind(noteId).all();

  if (!chunks || chunks.length === 0) return null;
  const normalized = chunks.map(c => toUint8Array(c.chunk_data));
  const totalLen = normalized.reduce((sum, ch) => sum + ch.length, 0);
  const combined = new Uint8Array(totalLen);
  let offset = 0;
  for (const ch of normalized) {
    combined.set(ch, offset);
    offset += ch.length;
  }
  return combined;
}

export async function assembleChatAttachmentBytes(env, msgId) {
  try {
    const { results: chunks } = await env.DB.prepare(
      `SELECT chunk_data FROM message_attachment_chunks WHERE message_id = ? ORDER BY chunk_index ASC`
    ).bind(msgId).all();
    if (chunks && chunks.length > 0) {
      const normalized = chunks.map(c => toUint8Array(c.chunk_data));
      const totalLen = normalized.reduce((sum, ch) => sum + ch.length, 0);
      const combined = new Uint8Array(totalLen);
      let offset = 0;
      for (const ch of normalized) {
        combined.set(ch, offset);
        offset += ch.length;
      }
      return combined;
    }
  } catch { /* fallback to single-row table */ }

  const row = await env.DB.prepare(
    `SELECT compressed_data FROM message_attachments WHERE message_id = ?`
  ).bind(msgId).first();
  if (!row?.compressed_data) return null;
  return toUint8Array(row.compressed_data);
}

/**
 * Stage 2 Cron Batch Migration:
 * Moves d1_pending Notes & Chat Attachments (up to 25MB) to Public GitHub Releases
 * and immediately deletes heavy BLOBs from D1 staging tables.
 * Any legacy unencrypted D1 item is AES-256-GCM encrypted in-memory before public GitHub upload.
 */
export async function migratePendingStorageToGitHub(env, options = {}) {
  const cfg = getGitHubConfig(env);
  if (!cfg.enabled) {
    return {
      skipped: true,
      reason: 'GITHUB_PAT not configured (local/offline D1 mode)',
      migratedNotes: 0,
      migratedAttachments: 0,
      freedBytes: 0,
      errors: [],
    };
  }

  const maxItems = Math.max(1, Math.min(Number(options.maxItems) || 15, 25));
  const maxBytes = Number(options.maxBytes) || 35 * 1024 * 1024;
  const includeLegacy = options.includeLegacy !== false;
  const academicYear = await getActiveAcademicYear(env);
  const releaseCache = new Map();

  let processedCount = 0;
  let processedBytes = 0;
  let migratedNotes = 0;
  let migratedAttachments = 0;
  let freedBytes = 0;
  const errors = [];

  // 1. Migrate pending Notes (encrypted or legacy D1-chunked)
  const noteFilter = includeLegacy
    ? `AND (n.is_encrypted = 1 OR EXISTS (SELECT 1 FROM note_files nf WHERE nf.note_id = n.id))`
    : `AND n.is_encrypted = 1 AND n.enc_key IS NOT NULL AND n.enc_iv IS NOT NULL`;

  const queryLimit = Math.min(maxItems * 2, 50);
  const { results: pendingNotes } = await env.DB.prepare(`
    SELECT n.id, n.academic_year, n.file_size, n.github_asset_id, n.is_encrypted, n.enc_key, n.enc_iv, n.created_at
    FROM notes n
    WHERE n.note_type = 'file'
      AND n.storage_state = 'd1_pending'
      ${noteFilter}
    ORDER BY n.is_encrypted DESC, n.created_at ASC
    LIMIT ?
  `).bind(queryLimit).all();

  for (const note of (pendingNotes || [])) {
    if (processedCount >= maxItems) break;
    if (processedCount > 0 && processedBytes + (note.file_size || 0) > maxBytes) break;

    try {
      const rawD1Bytes = await assembleNoteChunks(env, note.id);
      if (!rawD1Bytes || rawD1Bytes.byteLength === 0) {
        errors.push(`note:${note.id}:missing_d1_chunks`);
        continue;
      }

      if (note.is_encrypted === 1 && (!note.enc_key || !note.enc_iv)) {
        errors.push(`note:${note.id}:missing_decryption_key`);
        continue;
      }

      // Notes are open study materials (unencrypted gzipped .gz on 7-day rolling Release)
      let uploadBytes = rawD1Bytes;
      const isGzip = uploadBytes.length >= 2 && uploadBytes[0] === 0x1f && uploadBytes[1] === 0x8b;
      if (note.is_encrypted === 1 && note.enc_key && note.enc_iv) {
        // Decrypt legacy encrypted note so notes stay unencrypted & universally accessible
        const key = await crypto.subtle.importKey('raw', Uint8Array.from(atob(note.enc_key), c => c.charCodeAt(0)), { name: 'AES-GCM' }, false, ['decrypt']);
        const decBuf = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: Uint8Array.from(atob(note.enc_iv), c => c.charCodeAt(0)) }, key, rawD1Bytes);
        uploadBytes = new Uint8Array(decBuf);
      } else if (!isGzip) {
        uploadBytes = new Uint8Array(await compressData(rawD1Bytes));
      }

      const finalIsGzip = uploadBytes.length >= 2 && uploadBytes[0] === 0x1f && uploadBytes[1] === 0x8b;
      if (!finalIsGzip) {
        uploadBytes = new Uint8Array(await compressData(uploadBytes));
      }

      const year = note.academic_year || academicYear;
      const { uploaded, releaseTag } = await uploadWithShardRollover(
        env, 'notes', year, note.created_at, `note_${note.id}.gz`, uploadBytes, releaseCache
      );

      if (note.github_asset_id) {
        await deleteGitHubAsset(env, note.github_asset_id);
      }

      await env.DB.batch([
        env.DB.prepare(
          `UPDATE notes
           SET is_encrypted = 0,
               enc_key = NULL,
               enc_iv = NULL,
               storage_state = 'github_release',
               github_asset_id = ?,
               release_asset_url = ?,
               github_release_tag = ?
           WHERE id = ?`
        ).bind(uploaded.assetId, uploaded.downloadUrl, releaseTag, note.id),
        env.DB.prepare(`DELETE FROM note_files WHERE note_id = ?`).bind(note.id),
      ]);

      processedCount++;
      processedBytes += uploadBytes.byteLength;
      migratedNotes++;
      freedBytes += rawD1Bytes.byteLength;
    } catch (err) {
      errors.push(`note:${note.id}:${err.message}`);
    }
  }

  // 2. Migrate pending Chat Attachments
  const remainingSlots = maxItems - processedCount;
  if (remainingSlots > 0) {
    const chatFilter = includeLegacy
      ? ``
      : `AND m.is_encrypted = 1 AND m.enc_key IS NOT NULL AND m.enc_iv IS NOT NULL`;

    const { results: pendingChats } = await env.DB.prepare(`
      SELECT m.id, m.attachment_size, m.github_asset_id, m.is_encrypted, m.enc_key, m.enc_iv, m.created_at
      FROM messages m
      WHERE m.has_attachment = 1
        AND m.storage_state = 'd1_pending'
        ${chatFilter}
      ORDER BY m.is_encrypted DESC, m.created_at ASC
      LIMIT ?
    `).bind(Math.min(remainingSlots * 2, 50)).all();

    for (const msg of (pendingChats || [])) {
      if (processedCount >= maxItems) break;
      if (processedCount > 0 && processedBytes + (msg.attachment_size || 0) > maxBytes) break;

      try {
        const rawD1Bytes = await assembleChatAttachmentBytes(env, msg.id);
        if (!rawD1Bytes || rawD1Bytes.byteLength === 0) {
          errors.push(`chat:${msg.id}:missing_d1_blob`);
          continue;
        }

        let uploadBytes = rawD1Bytes;
        let nextEncKey = msg.enc_key;
        let nextEncIv = msg.enc_iv;

        if (msg.is_encrypted !== 1 || !nextEncKey || !nextEncIv) {
          const encrypted = await encryptBytesAesGcm(rawD1Bytes, true);
          uploadBytes = encrypted.encBytes;
          nextEncKey = encrypted.encKey;
          nextEncIv = encrypted.encIv;
        }

        const { uploaded, releaseTag } = await uploadWithShardRollover(
          env, 'chat', academicYear, msg.created_at, `chat_${msg.id}.enc`, uploadBytes, releaseCache
        );

        if (msg.github_asset_id) {
          await deleteGitHubAsset(env, msg.github_asset_id);
        }

        await env.DB.batch([
          env.DB.prepare(
            `UPDATE messages
             SET is_encrypted = 1,
                 enc_key = ?,
                 enc_iv = ?,
                 storage_state = 'github_release',
                 github_asset_id = ?,
                 release_asset_url = ?,
                 github_release_tag = ?
             WHERE id = ?`
          ).bind(nextEncKey, nextEncIv, uploaded.assetId, uploaded.downloadUrl, releaseTag, msg.id),
          env.DB.prepare(`DELETE FROM message_attachments WHERE message_id = ?`).bind(msg.id),
          env.DB.prepare(`DELETE FROM message_attachment_chunks WHERE message_id = ?`).bind(msg.id),
        ]);

        processedCount++;
        processedBytes += uploadBytes.byteLength;
        migratedAttachments++;
        freedBytes += rawD1Bytes.byteLength;
      } catch (err) {
        errors.push(`chat:${msg.id}:${err.message}`);
      }
    }
  }

  return {
    skipped: false,
    migratedNotes,
    migratedAttachments,
    freedBytes,
    errors,
  };
}

/**
 * Encrypt JSON payload into a VIDYASPHERE-ENC-V1 .enc.txt document for GitHub Repo storage.
 */
export async function encryptPayloadToRepoTxt(payloadObj, meta = {}) {
  const jsonBytes = new TextEncoder().encode(JSON.stringify(payloadObj));
  const { encBytes, encKey, encIv } = await encryptBytesAesGcm(jsonBytes, true);
  const cipherB64 = bytesToBase64(encBytes);
  const header = [
    'VIDYASPHERE-ENC-V1',
    'ALG:AES-256-GCM+GZIP',
    `TYPE:${meta.type || 'archive'}`,
    meta.channel ? `CHANNEL:${meta.channel}` : null,
    `COUNT:${meta.count ?? 0}`,
    `CREATED:${new Date().toISOString()}`,
    '',
    cipherB64,
  ].filter(v => v !== null).join('\n');

  return { fileText: header, encKey, encIv };
}

async function getRepoFileSha(env, repoPath) {
  const cfg = getGitHubConfig(env);
  if (!cfg.enabled || !repoPath) return null;
  const fetchImpl = getFetchImpl(env);
  const encodedPath = repoPath.split('/').map(encodeURIComponent).join('/');
  const url = `https://api.github.com/repos/${cfg.repo}/contents/${encodedPath}`;
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: ghHeaders(cfg.pat, { 'Accept': 'application/vnd.github+json' }),
    });
    if (!res.ok) return null;
    const ct = res.headers.get('content-type') || '';
    if (!ct.includes('json')) return null;
    const data = await res.json();
    return data?.sha || null;
  } catch {
    return null;
  }
}

/**
 * Commit or update an encrypted .enc.txt file in the GitHub storage repository via Contents API.
 */
export async function putRepoEncryptedTxtFile(env, repoPath, fileText, commitMessage, sha = null) {
  const cfg = getGitHubConfig(env);
  if (!cfg.enabled) throw new Error('GITHUB_PAT is not configured');

  const fetchImpl = getFetchImpl(env);
  const encodedPath = repoPath.split('/').map(encodeURIComponent).join('/');
  const url = `https://api.github.com/repos/${cfg.repo}/contents/${encodedPath}`;
  const contentB64 = bytesToBase64(new TextEncoder().encode(fileText));

  const sendPut = async (targetSha) => {
    const payload = { message: commitMessage, content: contentB64 };
    if (targetSha) payload.sha = targetSha;
    return await fetchImpl(url, {
      method: 'PUT',
      headers: ghHeaders(cfg.pat, { 'Content-Type': 'application/json' }),
      body: JSON.stringify(payload),
    });
  };

  let res = await sendPut(sha);
  if (res.status === 409 || res.status === 422) {
    const liveSha = await getRepoFileSha(env, repoPath);
    if (!sha && liveSha) {
      res = await sendPut(liveSha);
    } else if (sha && liveSha !== sha) {
      res = await sendPut(liveSha || null);
    }
  }

  if (!res.ok) {
    const errTxt = await res.text().catch(() => '');
    throw new Error(`GitHub contents PUT failed (${res.status}) for ${repoPath}: ${errTxt.slice(0, 200)}`);
  }

  const data = await res.json();
  return {
    sha: data.content?.sha || null,
    rawUrl: data.content?.download_url || `https://raw.githubusercontent.com/${cfg.repo}/main/${repoPath}`,
  };
}

export async function deleteRepoFile(env, repoPath, commitMessage, sha = null) {
  const cfg = getGitHubConfig(env);
  if (!cfg.enabled || !repoPath) return { deleted: false, skipped: true };
  const fetchImpl = getFetchImpl(env);
  const encodedPath = repoPath.split('/').map(encodeURIComponent).join('/');
  const url = `https://api.github.com/repos/${cfg.repo}/contents/${encodedPath}`;
  const targetSha = sha || await getRepoFileSha(env, repoPath);
  if (!targetSha) return { deleted: false };

  const sendDelete = (useSha) => fetchImpl(url, {
    method: 'DELETE',
    headers: ghHeaders(cfg.pat, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({ message: commitMessage, sha: useSha }),
  });

  try {
    let res = await sendDelete(targetSha);
    if (res.status === 409) {
      const liveSha = await getRepoFileSha(env, repoPath);
      if (!liveSha) return { deleted: true };
      if (liveSha !== targetSha) res = await sendDelete(liveSha);
    }
    return { deleted: res.ok || res.status === 404 };
  } catch (err) {
    return { deleted: false, error: err.message };
  }
}

export async function decryptRepoTxtArchive(rawText, encKeyB64, encIvB64) {
  const txt = String(rawText || '');
  const split = txt.match(/\r?\n\r?\n/);
  const cipherB64 = (split ? txt.slice(split.index + split[0].length) : txt).replace(/\s+/g, '');
  const cipherBytes = decodeBase64Strict(cipherB64);
  const key = await crypto.subtle.importKey(
    'raw',
    decodeBase64Strict(encKeyB64),
    { name: 'AES-GCM' },
    false,
    ['decrypt']
  );
  const decBuf = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: decodeBase64Strict(encIvB64) },
    key,
    cipherBytes
  );
  const u8 = new Uint8Array(decBuf);
  const isGzip = u8.length >= 2 && u8[0] === 0x1f && u8[1] === 0x8b;
  const plainBuf = isGzip ? await decompressData(u8) : decBuf;
  return JSON.parse(new TextDecoder().decode(plainBuf));
}

export async function findArchivedChatMessage(env, msgId, { matchChannels = null } = {}) {
  if (!msgId) return null;
  const pageSize = 50;
  const maxPages = 10;

  for (let page = 0; page < maxPages; page++) {
    let archives = [];
    const offset = page * pageSize;
    try {
      if (Array.isArray(matchChannels) && matchChannels.length > 0) {
        const ph = matchChannels.map(() => '?').join(',');
        const res = await env.DB.prepare(
          `SELECT * FROM chat_archives WHERE channel IN (${ph}) ORDER BY last_msg_at DESC, created_at DESC, rowid DESC LIMIT ? OFFSET ?`
        ).bind(...matchChannels, pageSize, offset).all();
        archives = res.results || [];
      } else {
        const res = await env.DB.prepare(
          `SELECT * FROM chat_archives ORDER BY last_msg_at DESC, created_at DESC, rowid DESC LIMIT ? OFFSET ?`
        ).bind(pageSize, offset).all();
        archives = res.results || [];
      }
    } catch {
      return null;
    }

    if (archives.length === 0) break;

    for (const arch of archives) {
      try {
        const ghRes = await streamRawRepoFile(env, arch.raw_url, arch.repo_path);
        if (!ghRes.ok) continue;
        const payload = await decryptRepoTxtArchive(await ghRes.text(), arch.enc_key, arch.enc_iv);
        if (!Array.isArray(payload?.messages)) continue;
        const idx = payload.messages.findIndex(m => m && m.id === msgId);
        if (idx !== -1) {
          return {
            archive: arch,
            payload,
            messageIndex: idx,
            message: payload.messages[idx],
          };
        }
      } catch { /* skip unreadable archive */ }
    }

    if (archives.length < pageSize) break;
  }
  return null;
}

export async function saveUpdatedChatArchive(env, archiveRow, payload, commitMessage) {
  const list = Array.isArray(payload?.messages) ? payload.messages : [];
  if (list.length === 0) {
    await deleteRepoFile(env, archiveRow.repo_path, commitMessage, archiveRow.github_sha);
    await env.DB.prepare(`DELETE FROM chat_archives WHERE id = ?`).bind(archiveRow.id).run();
    return { deletedArchive: true };
  }

  const { fileText, encKey, encIv } = await encryptPayloadToRepoTxt(
    { ...payload, messages: list },
    { type: 'chat', channel: archiveRow.channel, count: list.length }
  );
  const committed = await putRepoEncryptedTxtFile(
    env,
    archiveRow.repo_path,
    fileText,
    commitMessage,
    archiveRow.github_sha || null
  );

  const firstMsgAt = list[0]?.created_at || archiveRow.first_msg_at;
  const lastMsgAt = list[list.length - 1]?.created_at || archiveRow.last_msg_at;

  await env.DB.prepare(
    `UPDATE chat_archives
     SET github_sha = ?, raw_url = ?, enc_key = ?, enc_iv = ?, message_count = ?, first_msg_at = ?, last_msg_at = ?
     WHERE id = ?`
  ).bind(
    committed.sha,
    committed.rawUrl,
    encKey,
    encIv,
    list.length,
    firstMsgAt,
    lastMsgAt,
    archiveRow.id
  ).run();

  return { deletedArchive: false, sha: committed.sha, rawUrl: committed.rawUrl };
}

export async function streamRawRepoFile(env, rawUrl, repoPath = null) {
  const fetchImpl = getFetchImpl(env);
  const cfg = getGitHubConfig(env);

  let lastApiRes = null;
  if (cfg.enabled && repoPath) {
    const encodedPath = String(repoPath).split('/').map(encodeURIComponent).join('/');
    const apiUrl = `https://api.github.com/repos/${cfg.repo}/contents/${encodedPath}`;
    lastApiRes = await fetchImpl(apiUrl, {
      method: 'GET',
      headers: ghHeaders(cfg.pat, { 'Accept': 'application/vnd.github.raw+json' }),
    });
    if (lastApiRes.ok) return lastApiRes;
  }

  if (!rawUrl) {
    return lastApiRes || new Response('Missing raw archive URL', { status: 502 });
  }

  return await fetchImpl(rawUrl, {
    method: 'GET',
    headers: { 'User-Agent': 'VidyaSphere-Edge-Worker/2.1' },
  });
}

function formatMessageForArchive(m) {
  const isRoot = m.is_root_admin === 1 || m.sender_username === 'admin';
  let reactions = {};
  try { reactions = m.reactions_json ? JSON.parse(m.reactions_json) : {}; } catch { reactions = {}; }
  let replyPreview = null;
  try { replyPreview = m.reply_preview ? JSON.parse(m.reply_preview) : null; } catch { replyPreview = null; }

  return {
    id: m.id,
    sender_id: m.sender_id,
    sender_username: m.sender_username,
    sender_name: m.sender_name,
    sender_role: m.sender_role,
    sender_teacher_type: m.sender_teacher_type || null,
    class_name: isRoot ? '' : (m.class_name || ''),
    division: isRoot ? '' : (m.division || ''),
    roll_number: isRoot ? '' : (m.roll_number || ''),
    is_root_admin: isRoot ? 1 : 0,
    channel: m.channel,
    content: m.content,
    is_edited: m.is_edited || 0,
    is_pinned: 0,
    reply_to_id: m.reply_to_id || null,
    replyPreview,
    reactions,
    has_attachment: m.has_attachment || 0,
    attachment_name: m.attachment_name || null,
    attachment_type: m.attachment_type || null,
    attachment_size: m.attachment_size || 0,
    is_encrypted: m.is_encrypted || 0,
    storage_state: m.storage_state || 'none',
    release_asset_url: m.release_asset_url || null,
    github_asset_id: m.github_asset_id || null,
    created_at: m.created_at,
    updated_at: m.updated_at,
  };
}

/**
 * Offload chat messages & audit logs into encrypted .enc.txt files in GitHub repo (chat/ & audit/ folders)
 * and delete archived rows from D1 so D1 stays ultra-light long-term.
 */
export async function archiveChatAndAuditToGitHub(env, options = {}) {
  const cfg = getGitHubConfig(env);
  if (!cfg.enabled) {
    return {
      skipped: true,
      reason: 'GITHUB_PAT not configured (local/offline D1 mode)',
      archivedMessages: 0,
      archivedChatFiles: 0,
      archivedAuditLogs: 0,
      errors: [],
    };
  }

  const forceAll = Boolean(options.forceAll);
  const stagingAgeMinutes = forceAll ? 0 : Math.max(0, Number(options.stagingAgeMinutes ?? 20));
  const ageModifier = `-${stagingAgeMinutes} minutes`;
  let archivedMessages = 0;
  let archivedChatFiles = 0;
  let archivedAuditLogs = 0;
  const errors = [];

  const maxBatches = forceAll ? 10 : 4;
  const BATCH_ROW_LIMIT = 200;

  // 1. Archive unpinned chat messages older than stagingAgeMinutes (with no d1_pending attachment)
  for (let round = 0; round < maxBatches; round++) {
    const { results: msgs } = await env.DB.prepare(`
      SELECT m.id, m.sender_id, m.channel, m.content, m.is_edited, m.reply_to_id, m.reply_preview, m.reactions_json,
             m.has_attachment, m.attachment_name, m.attachment_type, m.attachment_size,
             m.is_encrypted, m.enc_key, m.enc_iv, m.storage_state, m.release_asset_url, m.github_asset_id,
             strftime('%Y-%m-%dT%H:%M:%SZ', m.created_at) as created_at,
             strftime('%Y-%m-%dT%H:%M:%SZ', m.updated_at) as updated_at,
             p.username as sender_username, p.full_name as sender_name, p.role as sender_role,
             p.teacher_type as sender_teacher_type, p.class_name, p.division, p.roll_number, p.is_root_admin
      FROM messages m
      JOIN profiles p ON m.sender_id = p.id
      WHERE m.is_pinned = 0
        AND (m.has_attachment = 0 OR m.storage_state = 'github_release')
        AND (? = 1 OR datetime(m.created_at) <= datetime('now', ?))
      ORDER BY m.channel ASC, m.created_at ASC, m.rowid ASC
      LIMIT ?
    `).bind(forceAll ? 1 : 0, ageModifier, BATCH_ROW_LIMIT).all();

    if (!msgs || msgs.length === 0) break;

    const byChannel = new Map();
    for (const m of msgs) {
      if (!byChannel.has(m.channel)) byChannel.set(m.channel, []);
      byChannel.get(m.channel).push(m);
    }

    let roundArchived = 0;
    for (const [channel, channelRows] of byChannel.entries()) {
      try {
        const archiveId = generateId('carch', 6);
        const archiveDate = (channelRows[0].created_at || new Date().toISOString()).slice(0, 10);
        const safeChannel = channel.replace(/[^a-zA-Z0-9._-]/g, '_');
        const repoPath = `chat/${safeChannel}/${archiveDate}_${archiveId}.enc.txt`;
        const formatted = channelRows.map(formatMessageForArchive);

        const { fileText, encKey, encIv } = await encryptPayloadToRepoTxt(
          { channel, archiveDate, messages: formatted },
          { type: 'chat', channel, count: formatted.length }
        );

        const committed = await putRepoEncryptedTxtFile(
          env,
          repoPath,
          fileText,
          `chore(chat): archive ${formatted.length} encrypted messages for ${safeChannel}`
        );

        const firstMsgAt = formatted[0].created_at;
        const lastMsgAt = formatted[formatted.length - 1].created_at;

        const attachIndexStmts = [];
        for (const m of channelRows) {
          if (m.has_attachment === 1) {
            attachIndexStmts.push(
              env.DB.prepare(
                `INSERT OR REPLACE INTO chat_attachment_index
                 (message_id, channel, file_name, file_type, file_size, is_encrypted, enc_key, enc_iv, storage_state, github_asset_id, release_asset_url)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
              ).bind(
                m.id,
                m.channel,
                m.attachment_name || 'attachment',
                m.attachment_type || 'application/octet-stream',
                m.attachment_size || 0,
                m.is_encrypted || 0,
                m.enc_key || null,
                m.enc_iv || null,
                m.storage_state || 'github_release',
                m.github_asset_id || null,
                m.release_asset_url || null
              )
            );
          }
        }

        const deleteStmts = [];
        const ids = channelRows.map(r => r.id);
        for (let i = 0; i < ids.length; i += 40) {
          const chunkIds = ids.slice(i, i + 40);
          const ph = chunkIds.map(() => '?').join(',');
          deleteStmts.push(env.DB.prepare(`DELETE FROM messages WHERE id IN (${ph})`).bind(...chunkIds));
        }

        const insertArchiveStmt = env.DB.prepare(
          `INSERT INTO chat_archives (id, channel, archive_date, repo_path, github_sha, raw_url, enc_key, enc_iv, message_count, first_msg_at, last_msg_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).bind(archiveId, channel, archiveDate, repoPath, committed.sha, committed.rawUrl, encKey, encIv, formatted.length, firstMsgAt, lastMsgAt);

        await runBatchedStatements(env, [insertArchiveStmt, ...attachIndexStmts, ...deleteStmts], 20);

        archivedMessages += formatted.length;
        archivedChatFiles++;
        roundArchived += formatted.length;
      } catch (err) {
        errors.push(`chat_archive:${channel}:${err.message}`);
      }
    }

    if (msgs.length < BATCH_ROW_LIMIT || roundArchived === 0) break;
  }

  // 2. Archive audit_logs older than stagingAgeMinutes (or all on forceAll)
  for (let round = 0; round < maxBatches; round++) {
    try {
      const { results: logs } = await env.DB.prepare(`
        SELECT l.id, l.action, l.actor_id, l.details,
               strftime('%Y-%m-%dT%H:%M:%SZ', l.created_at) as created_at,
               p.username as actor_username, p.full_name as actor_name
        FROM audit_logs l
        LEFT JOIN profiles p ON l.actor_id = p.id
        WHERE (? = 1 OR datetime(l.created_at) <= datetime('now', ?))
        ORDER BY l.created_at ASC, l.rowid ASC
        LIMIT ?
      `).bind(forceAll ? 1 : 0, ageModifier, BATCH_ROW_LIMIT).all();

      if (!logs || logs.length === 0) break;

      const archiveId = generateId('aarch', 6);
      const archiveDate = (logs[0].created_at || new Date().toISOString()).slice(0, 10);
      const repoPath = `audit/${archiveDate}_${archiveId}.enc.txt`;

      const { fileText, encKey, encIv } = await encryptPayloadToRepoTxt(
        { archiveDate, logs },
        { type: 'audit', count: logs.length }
      );
      const committed = await putRepoEncryptedTxtFile(
        env,
        repoPath,
        fileText,
        `chore(audit): archive ${logs.length} encrypted audit logs`
      );

      const deleteStmts = [];
      const logIds = logs.map(l => l.id);
      for (let i = 0; i < logIds.length; i += 40) {
        const chunkIds = logIds.slice(i, i + 40);
        const ph = chunkIds.map(() => '?').join(',');
        deleteStmts.push(env.DB.prepare(`DELETE FROM audit_logs WHERE id IN (${ph})`).bind(...chunkIds));
      }

      const insertAuditStmt = env.DB.prepare(
        `INSERT INTO audit_archives (id, archive_date, repo_path, github_sha, raw_url, enc_key, enc_iv, log_count)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(archiveId, archiveDate, repoPath, committed.sha, committed.rawUrl, encKey, encIv, logs.length);

      await runBatchedStatements(env, [insertAuditStmt, ...deleteStmts], 20);

      archivedAuditLogs += logs.length;
      if (logs.length < BATCH_ROW_LIMIT) break;
    } catch (err) {
      errors.push(`audit_archive:${err.message}`);
      break;
    }
  }

  return {
    skipped: false,
    archivedMessages,
    archivedChatFiles,
    archivedAuditLogs,
    errors,
  };
}

export async function getStorageStats(env) {
  const cfg = getGitHubConfig(env);
  const [notesPending, notesGh, notesDrive, noteChunks, chatPending, chatGh, chatRows, chatChunks, msgsInD1, chatArchCnt, auditInD1, auditArchCnt] = await Promise.all([
    env.DB.prepare(`SELECT COUNT(*) as c FROM notes WHERE note_type = 'file' AND storage_state = 'd1_pending'`).first(),
    env.DB.prepare(`SELECT COUNT(*) as c FROM notes WHERE note_type = 'file' AND storage_state = 'github_release'`).first(),
    env.DB.prepare(`SELECT COUNT(*) as c FROM notes WHERE note_type = 'drive_link'`).first(),
    env.DB.prepare(`SELECT COUNT(*) as c FROM note_files`).first(),
    env.DB.prepare(`SELECT COUNT(*) as c FROM messages WHERE has_attachment = 1 AND storage_state = 'd1_pending'`).first(),
    env.DB.prepare(`SELECT COUNT(*) as c FROM messages WHERE has_attachment = 1 AND storage_state = 'github_release'`).first(),
    env.DB.prepare(`SELECT COUNT(*) as c FROM message_attachments`).first(),
    env.DB.prepare(`SELECT COUNT(*) as c FROM message_attachment_chunks`).first().catch(() => ({ c: 0 })),
    env.DB.prepare(`SELECT COUNT(*) as c FROM messages`).first(),
    env.DB.prepare(`SELECT COALESCE(SUM(message_count), 0) as msgs, COUNT(*) as files FROM chat_archives`).first().catch(() => ({ msgs: 0, files: 0 })),
    env.DB.prepare(`SELECT COUNT(*) as c FROM audit_logs`).first(),
    env.DB.prepare(`SELECT COALESCE(SUM(log_count), 0) as logs, COUNT(*) as files FROM audit_archives`).first().catch(() => ({ logs: 0, files: 0 })),
  ]);

  return {
    githubConfigured: cfg.enabled,
    githubRepo: cfg.repo,
    notes: {
      d1Pending: notesPending?.c || 0,
      githubRelease: notesGh?.c || 0,
      driveLinks: notesDrive?.c || 0,
      d1ChunksRemaining: noteChunks?.c || 0,
    },
    chatAttachments: {
      d1Pending: chatPending?.c || 0,
      githubRelease: chatGh?.c || 0,
      d1BlobsRemaining: (chatRows?.c || 0) + (chatChunks?.c || 0),
    },
    chatArchives: {
      messagesInD1: msgsInD1?.c || 0,
      archivedMessages: chatArchCnt?.msgs || 0,
      archiveFiles: chatArchCnt?.files || 0,
    },
    auditArchives: {
      logsInD1: auditInD1?.c || 0,
      archivedLogs: auditArchCnt?.logs || 0,
      archiveFiles: auditArchCnt?.files || 0,
    },
  };
}
