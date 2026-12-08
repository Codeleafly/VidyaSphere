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
