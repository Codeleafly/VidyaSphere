/**
 * Phase 7: Zero-Bloat Encrypted Storage & Batch Migration to GitHub Releases
 * - Stage 1 writes AES-256-GCM encrypted + gzipped blobs to D1 staging tables (d1_pending)
 * - Stage 2 cron migrates encrypted blobs to GitHub Releases and purges D1 BLOBs
 * - Local dev / test fallback: skips GitHub API cleanly when GITHUB_PAT is absent
 */

import { toUint8Array } from './compression.js';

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

export async function getActiveAcademicYear(env) {
  try {
    const row = await env.DB.prepare(`SELECT value FROM school_settings WHERE key = 'academic_year'`).first();
    if (row?.value) return String(row.value).trim();
  } catch { /* ignore */ }
  return '2026-2027';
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
    const rel = { id: data.id, upload_url: data.upload_url, tag_name: data.tag_name || tag };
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
      body: 'VidyaSphere Zero-Knowledge Encrypted Binary Storage (.enc AES-256-GCM blobs only).',
      draft: false,
      prerelease: false,
    }),
  });

  if (res.status === 422) {
    // Handle concurrent creation race
    res = await fetchImpl(tagUrl, { method: 'GET', headers: ghHeaders(cfg.pat) });
  }

  if (!res.ok) {
    const errTxt = await res.text().catch(() => '');
    throw new Error(`GitHub release creation failed (${res.status}): ${errTxt.slice(0, 200)}`);
  }

  const data = await res.json();
  const rel = { id: data.id, upload_url: data.upload_url, tag_name: data.tag_name || tag };
  releaseCache.set(tag, rel);
  return rel;
}

export async function uploadAssetToRelease(env, release, assetName, uint8Bytes) {
  const cfg = getGitHubConfig(env);
  if (!cfg.enabled) throw new Error('GITHUB_PAT is not configured');

  const fetchImpl = getFetchImpl(env);
  const baseUploadUrl = String(release.upload_url || '').replace(/\{[^}]*\}/g, '');
  if (!baseUploadUrl) throw new Error('Invalid GitHub release upload_url');

  const doUpload = async (name) => {
    const uploadEndpoint = `${baseUploadUrl}?name=${encodeURIComponent(name)}`;
    return await fetchImpl(uploadEndpoint, {
      method: 'POST',
      headers: ghHeaders(cfg.pat, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(uint8Bytes.byteLength),
      }),
      body: uint8Bytes,
    });
  };

  let res = await doUpload(assetName);
  if (res.status === 422) {
    const uniqueName = assetName.replace(/\.enc$/, `_${Date.now()}.enc`);
    res = await doUpload(uniqueName);
  }

  if (!res.ok) {
    const errTxt = await res.text().catch(() => '');
    throw new Error(`GitHub asset upload failed (${res.status}): ${errTxt.slice(0, 200)}`);
  }

  const data = await res.json();
  return {
    assetId: String(data.id),
    downloadUrl: data.browser_download_url,
    size: data.size || uint8Bytes.byteLength,
  };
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

export async function streamGitHubReleaseAsset(env, releaseAssetUrl) {
  const fetchImpl = getFetchImpl(env);
  return await fetchImpl(releaseAssetUrl, {
    method: 'GET',
    headers: { 'User-Agent': 'VidyaSphere-Edge-Worker/2.1' },
  });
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

/**
 * Stage 2 Cron Batch Migration:
 * Moves encrypted d1_pending Notes & Chat Attachments to Public GitHub Releases
 * and immediately deletes heavy BLOBs from D1 staging tables.
 * NEVER migrates unencrypted (is_encrypted = 0) items to a public repo.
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

  const maxItems = Math.max(1, Math.min(Number(options.maxItems) || 8, 12));
  const maxBytes = Number(options.maxBytes) || 25 * 1024 * 1024;
  const academicYear = await getActiveAcademicYear(env);
  const releaseCache = new Map();

  let processedCount = 0;
  let processedBytes = 0;
  let migratedNotes = 0;
  let migratedAttachments = 0;
  let freedBytes = 0;
  const errors = [];

  // 1. Migrate pending encrypted Notes
  const { results: pendingNotes } = await env.DB.prepare(`
    SELECT id, academic_year, file_size, github_asset_id
    FROM notes
    WHERE note_type = 'file'
      AND is_encrypted = 1
      AND storage_state = 'd1_pending'
      AND enc_key IS NOT NULL
      AND enc_iv IS NOT NULL
      AND (expires_at IS NULL OR datetime(expires_at) > datetime('now'))
    ORDER BY created_at ASC
    LIMIT ?
  `).bind(maxItems).all();

  for (const note of (pendingNotes || [])) {
    if (processedCount >= maxItems) break;
    if (processedCount > 0 && processedBytes + (note.file_size || 0) > maxBytes) break;

    try {
      const blobBytes = await assembleNoteChunks(env, note.id);
      if (!blobBytes || blobBytes.byteLength === 0) {
        errors.push(`note:${note.id}:missing_d1_chunks`);
        continue;
      }

      const year = note.academic_year || academicYear;
      const tag = `notes-${year}`;
      const release = await getOrCreateRelease(env, tag, `VidyaSphere Study Notes (${year})`, releaseCache);
      const uploaded = await uploadAssetToRelease(env, release, `note_${note.id}.enc`, blobBytes);

      if (note.github_asset_id) {
        await deleteGitHubAsset(env, note.github_asset_id);
      }

      await env.DB.batch([
        env.DB.prepare(
          `UPDATE notes
           SET storage_state = 'github_release',
               github_asset_id = ?,
               release_asset_url = ?,
               github_release_tag = ?
           WHERE id = ?`
        ).bind(uploaded.assetId, uploaded.downloadUrl, tag, note.id),
        env.DB.prepare(`DELETE FROM note_files WHERE note_id = ?`).bind(note.id),
      ]);

      processedCount++;
      processedBytes += blobBytes.byteLength;
      migratedNotes++;
      freedBytes += blobBytes.byteLength;
    } catch (err) {
      errors.push(`note:${note.id}:${err.message}`);
    }
  }

  // 2. Migrate pending encrypted Chat Attachments
  const remainingSlots = maxItems - processedCount;
  if (remainingSlots > 0) {
    const { results: pendingChats } = await env.DB.prepare(`
      SELECT m.id, m.attachment_size, m.github_asset_id, ma.compressed_data
      FROM messages m
      JOIN message_attachments ma ON ma.message_id = m.id
      WHERE m.has_attachment = 1
        AND m.is_encrypted = 1
        AND m.storage_state = 'd1_pending'
        AND m.enc_key IS NOT NULL
        AND m.enc_iv IS NOT NULL
        AND datetime(m.created_at) >= datetime('now', '-7 days')
      ORDER BY m.created_at ASC
      LIMIT ?
    `).bind(remainingSlots).all();

    for (const msg of (pendingChats || [])) {
      if (processedCount >= maxItems) break;
      if (processedCount > 0 && processedBytes + (msg.attachment_size || 0) > maxBytes) break;

      try {
        const blobBytes = toUint8Array(msg.compressed_data);
        if (!blobBytes || blobBytes.byteLength === 0) {
          errors.push(`chat:${msg.id}:missing_d1_blob`);
          continue;
        }

        const tag = `chat-${academicYear}`;
        const release = await getOrCreateRelease(env, tag, `VidyaSphere Chat Attachments (${academicYear})`, releaseCache);
        const uploaded = await uploadAssetToRelease(env, release, `chat_${msg.id}.enc`, blobBytes);

        if (msg.github_asset_id) {
          await deleteGitHubAsset(env, msg.github_asset_id);
        }

        await env.DB.batch([
          env.DB.prepare(
            `UPDATE messages
             SET storage_state = 'github_release',
                 github_asset_id = ?,
                 release_asset_url = ?,
                 github_release_tag = ?
             WHERE id = ?`
          ).bind(uploaded.assetId, uploaded.downloadUrl, tag, msg.id),
          env.DB.prepare(`DELETE FROM message_attachments WHERE message_id = ?`).bind(msg.id),
        ]);

        processedCount++;
        processedBytes += blobBytes.byteLength;
        migratedAttachments++;
        freedBytes += blobBytes.byteLength;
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

export async function getStorageStats(env) {
  const cfg = getGitHubConfig(env);
  const [notesPending, notesGh, notesDrive, noteChunks, chatPending, chatGh, chatRows] = await Promise.all([
    env.DB.prepare(`SELECT COUNT(*) as c FROM notes WHERE note_type = 'file' AND storage_state = 'd1_pending'`).first(),
    env.DB.prepare(`SELECT COUNT(*) as c FROM notes WHERE note_type = 'file' AND storage_state = 'github_release'`).first(),
    env.DB.prepare(`SELECT COUNT(*) as c FROM notes WHERE note_type = 'drive_link'`).first(),
    env.DB.prepare(`SELECT COUNT(*) as c FROM note_files`).first(),
    env.DB.prepare(`SELECT COUNT(*) as c FROM messages WHERE has_attachment = 1 AND storage_state = 'd1_pending'`).first(),
    env.DB.prepare(`SELECT COUNT(*) as c FROM messages WHERE has_attachment = 1 AND storage_state = 'github_release'`).first(),
    env.DB.prepare(`SELECT COUNT(*) as c FROM message_attachments`).first(),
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
      d1BlobsRemaining: chatRows?.c || 0,
    },
  };
}
