/**
 * Phase 7: Browser-Side Lossless Gzip + AES-256-GCM Encryption & In-Memory Decryption
 * - Zero persistent file caching (no IndexedDB, no CacheStorage)
 * - Uses native Web Crypto API (crypto.subtle) & CompressionStream / DecompressionStream
 */

export function canClientEncrypt() {
  return Boolean(
    typeof window !== 'undefined' &&
    window.crypto?.subtle &&
    typeof CompressionStream !== 'undefined' &&
    typeof DecompressionStream !== 'undefined'
  );
}

function bytesToBase64(bytes) {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function base64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/**
 * Compress a File/Blob with gzip and encrypt in browser memory with a fresh 256-bit AES-GCM key.
 */
export async function encryptAndCompressFile(file) {
  if (!canClientEncrypt()) {
    throw new Error('Browser Web Crypto or CompressionStream is unavailable in this context.');
  }

  const compressedStream = file.stream().pipeThrough(new CompressionStream('gzip'));
  const compressedBuffer = await new Response(compressedStream).arrayBuffer();

  const aesKey = await window.crypto.subtle.generateKey(
    { name: 'AES-GCM', length: 256 },
    true,
    ['encrypt', 'decrypt']
  );
  const iv = window.crypto.getRandomValues(new Uint8Array(12));
  const encryptedBuffer = await window.crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    aesKey,
    compressedBuffer
  );

  const rawKey = new Uint8Array(await window.crypto.subtle.exportKey('raw', aesKey));
  return {
    encryptedBlob: new Blob([encryptedBuffer], { type: 'application/octet-stream' }),
    encKey: bytesToBase64(rawKey),
    encIv: bytesToBase64(iv),
    originalSize: file.size,
    originalName: file.name,
    originalType: file.type || 'application/octet-stream',
    encryptedSize: encryptedBuffer.byteLength,
  };
}

/**
 * Decrypt AES-256-GCM ciphertext and decompress gzip in memory (zero persistent browser cache).
 */
export async function decryptAndDecompressBuffer(encryptedBuffer, encKeyB64, encIvB64) {
  const key = await window.crypto.subtle.importKey(
    'raw',
    base64ToBytes(encKeyB64),
    { name: 'AES-GCM' },
    false,
    ['decrypt']
  );
  const decryptedBuffer = await window.crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: base64ToBytes(encIvB64) },
    key,
    encryptedBuffer
  );

  const u8 = new Uint8Array(decryptedBuffer);
  if (u8.length >= 2 && u8[0] === 0x1f && u8[1] === 0x8b) {
    const decompressedStream = new Blob([u8]).stream().pipeThrough(new DecompressionStream('gzip'));
    return await new Response(decompressedStream).arrayBuffer();
  }
  return decryptedBuffer;
}

/**
 * Fetch Model A key metadata + binary payload (D1 staging or GitHub Release stream)
 * and decrypt in-memory when encrypted.
 */
export async function fetchAndDecryptBlob({ accessEndpoint, fileEndpoint, token, fallbackType, fallbackName }) {
  const headers = token ? { 'Authorization': `Bearer ${token}` } : {};

  const accessRes = await fetch(accessEndpoint, { headers });
  const accessData = await accessRes.json().catch(() => ({}));
  if (!accessRes.ok || !accessData.success) {
    throw new Error(accessData.error || `Access denied (${accessRes.status})`);
  }

  const fileRes = await fetch(fileEndpoint, { headers });
  if (!fileRes.ok) {
    const errJson = await fileRes.json().catch(() => ({}));
    throw new Error(errJson.error || `Failed to download file (${fileRes.status})`);
  }

  const rawBuffer = await fileRes.arrayBuffer();
  const isEncrypted = accessData.isEncrypted || fileRes.headers.get('X-VS-Encrypted') === '1';

  let plainBuffer = rawBuffer;
  if (isEncrypted) {
    if (!accessData.encKey || !accessData.encIv) {
      throw new Error('Missing decryption key for encrypted file');
    }
    if (!canClientEncrypt()) {
      throw new Error('Web Crypto decryption requires HTTPS or localhost');
    }
    plainBuffer = await decryptAndDecompressBuffer(rawBuffer, accessData.encKey, accessData.encIv);
  }

  return {
    blob: new Blob([plainBuffer], { type: accessData.fileType || fallbackType || 'application/octet-stream' }),
    fileName: accessData.fileName || fallbackName || 'download',
    isEncrypted: Boolean(isEncrypted),
    storageState: accessData.storageState || 'd1_pending',
  };
}

export function triggerBlobDownload(blob, filename) {
  const url = window.URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename || 'download';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => window.URL.revokeObjectURL(url), 1500);
}

export function inferPreviewMimeType(fileName = '', fallbackType = '') {
  const cleanType = String(fallbackType || '').split(';')[0].trim().toLowerCase();
  if (cleanType === 'text/html' || cleanType === 'application/xhtml+xml') {
    return 'text/plain; charset=utf-8';
  }
  if (cleanType && cleanType !== 'application/octet-stream') {
    return cleanType;
  }
  const lower = String(fileName || '').toLowerCase();
  if (lower.endsWith('.pdf')) return 'application/pdf';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.gif')) return 'image/gif';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.svg')) return 'image/svg+xml';
  if (lower.endsWith('.bmp')) return 'image/bmp';
  if (lower.endsWith('.txt') || lower.endsWith('.log')) return 'text/plain; charset=utf-8';
  if (lower.endsWith('.md')) return 'text/markdown; charset=utf-8';
  if (lower.endsWith('.csv')) return 'text/csv; charset=utf-8';
  if (lower.endsWith('.json')) return 'application/json; charset=utf-8';
  if (lower.endsWith('.zip')) return 'application/zip';
  if (lower.endsWith('.docx')) return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  if (lower.endsWith('.doc')) return 'application/msword';
  return cleanType || 'application/octet-stream';
}

export function isPreviewableMimeType(mimeType = '') {
  const mt = String(mimeType || '').split(';')[0].trim().toLowerCase();
  if (!mt) return false;
  if (mt === 'application/pdf' || mt === 'application/json') return true;
  if (mt.startsWith('image/')) return true;
  if (mt.startsWith('text/')) return true;
  return false;
}

export function parseDownloadFilenameFromHeaders(res, fallbackTitle = 'note', blobType = '') {
  const cd = res?.headers?.get('Content-Disposition') || '';
  const utf8Match = cd.match(/filename\*=UTF-8''([^;]+)/i);
  const asciiMatch = cd.match(/filename="([^"]+)"/i);
  const mt = (blobType || '').toLowerCase();
  const ext = mt.includes('png') ? 'png'
    : (mt.includes('webp') ? 'webp'
      : (mt.includes('gif') ? 'gif'
        : (mt.includes('jpeg') || mt.includes('jpg') ? 'jpg'
          : (mt.includes('csv') ? 'csv'
            : (mt.includes('json') ? 'json'
              : (mt.includes('plain') ? 'txt' : 'pdf'))))));
  let cleanName = `${String(fallbackTitle || 'note').replace(/[^a-zA-Z0-9._-]/g, '_')}.${ext}`;
  if (utf8Match && utf8Match[1]) {
    try { cleanName = decodeURIComponent(utf8Match[1]); } catch { /* fallback */ }
  } else if (asciiMatch && asciiMatch[1]) {
    cleanName = asciiMatch[1];
  }
  return cleanName;
}

export async function fetchNoteBlob({ noteId, token, isEncrypted = false, fallbackTitle = 'note', fallbackType = 'application/pdf', download = false }) {
  if (isEncrypted) {
    return await fetchAndDecryptBlob({
      accessEndpoint: `/api/notes/${encodeURIComponent(noteId)}/access`,
      fileEndpoint: `/api/notes/${encodeURIComponent(noteId)}/file`,
      token,
      fallbackType,
      fallbackName: `${fallbackTitle || 'note'}.pdf`,
    });
  }
  const query = download ? 'download=1' : 'disposition=inline';
  const res = await fetch(`/api/notes/${encodeURIComponent(noteId)}/file?${query}`, {
    headers: token ? { 'Authorization': `Bearer ${token}` } : {},
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || `Failed to load note (${res.status})`);
  }
  const rawBlob = await res.blob();
  const contentType = res.headers.get('Content-Type') || rawBlob.type || fallbackType || 'application/pdf';
  const blob = rawBlob.type === contentType ? rawBlob : new Blob([rawBlob], { type: contentType });
  const fileName = parseDownloadFilenameFromHeaders(res, fallbackTitle, contentType);
  return { blob, fileName, isEncrypted: false, storageState: res.headers.get('X-VS-Storage-State') || 'd1_pending' };
}

function revokeModalObjectUrl(modal) {
  const prevUrl = modal?.dataset?.activeObjUrl;
  if (prevUrl) {
    try { window.URL.revokeObjectURL(prevUrl); } catch { /* ignore */ }
    delete modal.dataset.activeObjUrl;
  }
}

async function showInlineBlobPreviewModal(objUrl, blob, { title = 'File Preview', fileName = '', mimeType = 'application/pdf' } = {}) {
  let modal = document.getElementById('vs-file-preview-modal');
  if (!modal) {
    modal = document.createElement('div');
    modal.id = 'vs-file-preview-modal';
    modal.className = 'fixed inset-0 z-[75] bg-slate-900/60 backdrop-blur-sm hidden items-center justify-center p-3 sm:p-5';
    modal.innerHTML = `
      <div class="bg-white rounded-[24px] sm:rounded-[28px] w-full max-w-4xl max-h-[90vh] flex flex-col overflow-hidden shadow-2xl border border-[var(--md-outline)] modal-enter">
        <div class="px-3.5 sm:px-5 py-2.5 sm:py-3 border-b border-[var(--md-outline)] flex items-center justify-between gap-2 bg-[var(--md-surface-container)]">
          <h3 id="vs-preview-modal-title" class="text-xs sm:text-sm font-extrabold truncate min-w-0"></h3>
          <div class="flex items-center gap-1.5 shrink-0">
            <a id="vs-preview-modal-open-tab" href="#" target="_blank" rel="noopener noreferrer" class="m3-btn-tonal m3-btn-compact px-2.5 py-1 text-[11px] inline-flex items-center gap-1 whitespace-nowrap">Open in New Tab</a>
            <button type="button" id="vs-preview-modal-close" class="min-h-[28px] px-2.5 py-1 rounded-full bg-white border border-[var(--md-outline)] text-[11px] font-bold hover:bg-slate-100 shrink-0">Close</button>
          </div>
        </div>
        <div id="vs-preview-modal-body" class="p-2.5 sm:p-4 overflow-auto flex-1 bg-[var(--md-surface)]"></div>
      </div>
    `;
    document.body.appendChild(modal);
    const closeFn = () => {
      modal.classList.add('hidden');
      modal.classList.remove('flex');
      const body = modal.querySelector('#vs-preview-modal-body');
      if (body) body.innerHTML = '';
      revokeModalObjectUrl(modal);
    };
    modal.querySelector('#vs-preview-modal-close')?.addEventListener('click', closeFn);
    modal.addEventListener('click', (e) => { if (e.target === modal) closeFn(); });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !modal.classList.contains('hidden')) closeFn();
    });
    window.addEventListener('pagehide', () => revokeModalObjectUrl(modal));
  }

  revokeModalObjectUrl(modal);
  if (objUrl) modal.dataset.activeObjUrl = objUrl;

  const baseMime = String(mimeType || '').split(';')[0].trim().toLowerCase();
  const canOpenRawTab = isPreviewableMimeType(baseMime) && baseMime !== 'image/svg+xml' && baseMime !== 'text/html';

  const titleEl = modal.querySelector('#vs-preview-modal-title');
  const openTabEl = modal.querySelector('#vs-preview-modal-open-tab');
  const bodyEl = modal.querySelector('#vs-preview-modal-body');
  if (titleEl) titleEl.textContent = title;
  if (openTabEl) {
    openTabEl.href = canOpenRawTab ? objUrl : '#';
    openTabEl.classList.toggle('hidden', !canOpenRawTab);
    openTabEl.classList.toggle('inline-flex', canOpenRawTab);
  }

  if (bodyEl) {
    bodyEl.innerHTML = '';
    if (!isPreviewableMimeType(baseMime)) {
      const box = document.createElement('div');
      box.className = 'p-8 text-center bg-white rounded-2xl border border-[var(--md-outline)] space-y-3';
      const msg = document.createElement('p');
      msg.className = 'text-xs sm:text-sm font-bold text-slate-700';
      msg.textContent = `In-browser preview is unavailable for "${fileName || title}" (${baseMime || 'binary file'}).`;
      const dlBtn = document.createElement('button');
      dlBtn.type = 'button';
      dlBtn.className = 'm3-btn-primary px-5 py-2 text-xs';
      dlBtn.textContent = 'Download File';
      dlBtn.addEventListener('click', () => triggerBlobDownload(blob, fileName || title || 'download'));
      box.append(msg, dlBtn);
      bodyEl.appendChild(box);
    } else if (baseMime.startsWith('image/')) {
      const img = document.createElement('img');
      img.src = objUrl;
      img.alt = title;
      img.className = 'max-h-[75vh] mx-auto object-contain rounded-2xl bg-black/5';
      bodyEl.appendChild(img);
    } else if (baseMime.startsWith('text/') || baseMime === 'application/json') {
      const pre = document.createElement('pre');
      pre.className = 'text-xs font-mono whitespace-pre-wrap break-words p-4 bg-white rounded-2xl border border-[var(--md-outline)] max-h-[75vh] overflow-auto';
      pre.textContent = await blob.text();
      bodyEl.appendChild(pre);
    } else {
      const iframe = document.createElement('iframe');
      iframe.src = objUrl;
      iframe.title = title;
      iframe.className = 'w-full h-[75vh] rounded-2xl border border-[var(--md-outline)] bg-white';
      bodyEl.appendChild(iframe);
    }
  }

  modal.classList.remove('hidden');
  modal.classList.add('flex');
}

export async function openBlobPreview(blob, { title = 'File Preview', fileName = '', mimeType = '', previewWin = null } = {}) {
  const rawProvided = String(blob?.type || mimeType || '').split(';')[0].trim().toLowerCase();
  const resolvedType = inferPreviewMimeType(fileName, blob?.type || mimeType);
  const baseResolved = String(resolvedType || '').split(';')[0].trim().toLowerCase();
  const typedBlob = blob.type === resolvedType ? blob : new Blob([blob], { type: resolvedType });

  try { if (previewWin) previewWin.opener = null; } catch { /* ignore */ }

  const canNewTab =
    isPreviewableMimeType(baseResolved) &&
    baseResolved !== 'image/svg+xml' &&
    rawProvided !== 'text/html' &&
    rawProvided !== 'application/xhtml+xml';

  if (!canNewTab) {
    try { if (previewWin && !previewWin.closed) previewWin.close(); } catch { /* ignore */ }
    const modalUrl = isPreviewableMimeType(baseResolved) ? window.URL.createObjectURL(typedBlob) : '';
    await showInlineBlobPreviewModal(modalUrl, typedBlob, {
      title: title || fileName || 'File Preview',
      fileName: fileName || title || 'download',
      mimeType: resolvedType,
    });
    return { mode: 'modal', url: modalUrl, mimeType: resolvedType };
  }

  const objUrl = window.URL.createObjectURL(typedBlob);

  if (previewWin && !previewWin.closed) {
    try {
      previewWin.location.href = objUrl;
      setTimeout(() => { try { window.URL.revokeObjectURL(objUrl); } catch { /* ignore */ } }, 300000);
      return { mode: 'tab', url: objUrl, mimeType: resolvedType };
    } catch {
      // Fallback to inline modal below
    }
  }

  await showInlineBlobPreviewModal(objUrl, typedBlob, {
    title: title || fileName || 'File Preview',
    fileName: fileName || title || 'download',
    mimeType: resolvedType,
  });
  return { mode: 'modal', url: objUrl, mimeType: resolvedType };
}

/**
 * Fetch and decrypt a VIDYASPHERE-ENC-V1 .enc.txt archive from GitHub Repo in browser memory.
 */
export async function fetchAndDecryptRepoArchive(archive, token, rawEndpoint = null) {
  if (!archive?.id || !archive?.encKey || !archive?.encIv) return null;
  if (!canClientEncrypt()) return null;

  const url = rawEndpoint || `/api/chat/archives/${encodeURIComponent(archive.id)}/raw`;
  const res = await fetch(url, {
    headers: token ? { 'Authorization': `Bearer ${token}` } : {},
  });
  if (!res.ok) {
    throw new Error(`Failed to fetch encrypted archive (${res.status})`);
  }

  const txt = await res.text();
  const headerSplit = txt.match(/\r?\n\r?\n/);
  const cipherB64 = (headerSplit ? txt.slice(headerSplit.index + headerSplit[0].length) : txt).replace(/\s+/g, '');
  const cipherBytes = base64ToBytes(cipherB64);
  const plainBuf = await decryptAndDecompressBuffer(cipherBytes, archive.encKey, archive.encIv);
  return JSON.parse(new TextDecoder().decode(plainBuf));
}
