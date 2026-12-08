/**
 * Shared Gzip Compression & Binary Normalization Utilities
 * Pure Native Web Standards (CompressionStream / DecompressionStream)
 */

/**
 * Compress an ArrayBuffer or TypedArray losslessly using gzip.
 */
export async function compressData(data) {
  const stream = new Response(data).body.pipeThrough(new CompressionStream('gzip'));
  return await new Response(stream).arrayBuffer();
}

/**
 * Decompress a gzip-compressed ArrayBuffer or TypedArray.
 */
export async function decompressData(compressedData) {
  const stream = new Response(compressedData).body.pipeThrough(new DecompressionStream('gzip'));
  return await new Response(stream).arrayBuffer();
}

/**
 * Normalize SQLite/D1 BLOB values (Uint8Array, ArrayBufferView, Array, or base64 string) into Uint8Array.
 */
export function toUint8Array(rawData) {
  if (rawData instanceof Uint8Array) return rawData;
  if (ArrayBuffer.isView(rawData)) {
    return new Uint8Array(rawData.buffer, rawData.byteOffset, rawData.byteLength);
  }
  if (typeof rawData === 'string') {
    const bin = atob(rawData);
    const u8 = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
    return u8;
  }
  return new Uint8Array(rawData);
}

/**
 * Validate an optional external URL ensuring only http/https schemes are accepted.
 */
export function validateHttpUrl(rawUrl) {
  if (!rawUrl || !String(rawUrl).trim()) return null;
  const trimmed = String(rawUrl).trim();
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { error: 'URL must start with http:// or https://' };
    }
    return { url: parsed.toString() };
  } catch {
    return { error: 'Please provide a valid http:// or https:// URL' };
  }
}

/**
 * Parse a SQLite DATETIME string ('YYYY-MM-DD HH:MM:SS') or ISO string safely as UTC Date.
 */
export function parseUtcTimestamp(dateStr) {
  if (!dateStr) return new Date(0);
  const str = String(dateStr).trim();
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(str)) {
    return new Date(str.replace(' ', 'T') + 'Z');
  }
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?$/.test(str)) {
    return new Date(str + 'Z');
  }
  return new Date(str);
}

/**
 * Decode a base64 string into Uint8Array, throwing a clean Error on malformed input.
 */
export function decodeBase64Strict(b64) {
  const clean = String(b64 || '').replace(/\s+/g, '');
  const bin = atob(clean);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/**
 * Map common MIME types to safe file extensions.
 */
export function extensionForMime(mimeType, fallbackName = '') {
  const nameMatch = String(fallbackName || '').match(/\.([a-zA-Z0-9]{1,8})$/);
  if (nameMatch) return nameMatch[1].toLowerCase();
  const mt = String(mimeType || '').toLowerCase();
  if (mt.includes('png')) return 'png';
  if (mt.includes('webp')) return 'webp';
  if (mt.includes('gif')) return 'gif';
  if (mt.includes('jpeg') || mt.includes('jpg')) return 'jpg';
  if (mt.includes('svg')) return 'svg';
  if (mt.includes('plain')) return 'txt';
  if (mt.includes('csv')) return 'csv';
  if (mt.includes('zip')) return 'zip';
  if (mt.includes('wordprocessingml') || mt.includes('msword')) return 'docx';
  return 'pdf';
}

/**
 * Build a safe RFC 5987 Content-Disposition header supporting ASCII fallback + UTF-8 non-ASCII filenames.
 */
export function buildContentDisposition(dispositionType, rawName, suffix = '') {
  const type = dispositionType === 'inline' ? 'inline' : 'attachment';
  const safeUtf8 = String(rawName || 'download')
    .replace(/[\x00-\x1f\x7f"\\/;]/g, '_')
    .replace(/\.\.+/g, '.')
    .trim() || 'download';
  const asciiFallback = safeUtf8
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^\.+/, '') || 'download';
  const fullAscii = `${asciiFallback}${suffix}`;
  const fullUtf8 = `${safeUtf8}${suffix}`;
  const encoded = encodeURIComponent(fullUtf8).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
  return `${type}; filename="${fullAscii}"; filename*=UTF-8''${encoded}`;
}
