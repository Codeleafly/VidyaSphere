/**
 * VidyaSphere Native Web Push Utility (Zero-NPM Web Standards)
 * - VAPID ES256 JWT signing via crypto.subtle
 * - RFC 8291 (aes128gcm) payload encryption via ECDH P-256 + HKDF-SHA-256 + AES-128-GCM
 * - Scoped Edge Push Dispatcher & automatic 404/410 subscription cleanup
 */

import { broadcastNotificationEvent } from '../routes/chat/ws.js';
import { getTeacherAllowedClasses, normalizeClassChannel } from './teacherScope.js';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const ensuredDbs = new WeakSet();
const vapidKeyCache = new Map();

export function base64UrlEncode(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = '';
  for (let i = 0; i < u8.length; i++) {
    binary += String.fromCharCode(u8[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function base64UrlDecode(str) {
  const clean = String(str || '').trim().replace(/-/g, '+').replace(/_/g, '/');
  if (!clean) return new Uint8Array(0);
  const padLen = (4 - (clean.length % 4)) % 4;
  const padded = clean + '='.repeat(padLen);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function concatUint8Arrays(...arrays) {
  const total = arrays.reduce((acc, a) => acc + a.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const arr of arrays) {
    out.set(arr, offset);
    offset += arr.length;
  }
  return out;
}

export async function ensurePushSubscriptionsTable(env) {
  if (!env?.DB || ensuredDbs.has(env.DB)) return;
  try {
    await env.DB.prepare(`
      CREATE TABLE IF NOT EXISTS push_subscriptions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        endpoint TEXT UNIQUE NOT NULL,
        p256dh TEXT NOT NULL,
        auth TEXT NOT NULL,
        push_version TEXT DEFAULT 'v2_webpush',
        user_agent TEXT DEFAULT '',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (user_id) REFERENCES profiles(id) ON DELETE CASCADE
      )
    `).run();
    await env.DB.prepare(
      `CREATE INDEX IF NOT EXISTS idx_push_subs_user ON push_subscriptions(user_id)`
    ).run();
    ensuredDbs.add(env.DB);
  } catch (err) {
    console.error('ensurePushSubscriptionsTable error:', err);
  }
}

function normalizeVapidSubject(rawSubject) {
  const s = String(rawSubject || '').trim();
  if (!s) return 'mailto:admin@vidyasphere.internal';
  if (s.startsWith('mailto:') || s.startsWith('https://')) return s;
  return `mailto:${s}`;
}

async function importVapidPrivateKey(rawPrivate, rawPublicBytes) {
  const trimmed = String(rawPrivate || '').trim();
  if (!trimmed) throw new Error('Missing VAPID private key');

  if (trimmed.startsWith('{')) {
    const jwk = JSON.parse(trimmed);
    return await crypto.subtle.importKey(
      'jwk',
      jwk,
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['sign']
    );
  }

  const privBytes = base64UrlDecode(trimmed);
  if (privBytes.length === 32) {
    if (!rawPublicBytes || rawPublicBytes.length !== 65 || rawPublicBytes[0] !== 0x04) {
      throw new Error('VAPID_PUBLIC_KEY must be an uncompressed 65-byte P-256 key when VAPID_PRIVATE_KEY is a 32-byte scalar');
    }
    const jwk = {
      kty: 'EC',
      crv: 'P-256',
      x: base64UrlEncode(rawPublicBytes.slice(1, 33)),
      y: base64UrlEncode(rawPublicBytes.slice(33, 65)),
      d: base64UrlEncode(privBytes),
      ext: true,
    };
    return await crypto.subtle.importKey(
      'jwk',
      jwk,
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['sign']
    );
  }

  return await crypto.subtle.importKey(
    'pkcs8',
    privBytes,
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign']
  );
}

/**
 * Load VAPID keys from env secrets, or auto-bootstrap & persist in D1 school_settings.
 */
export async function getOrCreateVapidConfig(env) {
  const subject = normalizeVapidSubject(env?.VAPID_SUBJECT);
  const envPub = String(env?.VAPID_PUBLIC_KEY || '').trim();
  const envPriv = String(env?.VAPID_PRIVATE_KEY || '').trim();

  if (envPub && envPriv) {
    const cacheKey = `${envPub}:${subject}`;
    if (vapidKeyCache.has(cacheKey)) {
      return vapidKeyCache.get(cacheKey);
    }
    const pubBytes = base64UrlDecode(envPub);
    if (pubBytes.length !== 65 || pubBytes[0] !== 0x04) {
      throw new Error('Invalid VAPID_PUBLIC_KEY format (expected 65-byte uncompressed P-256 key)');
    }
    const signingKey = await importVapidPrivateKey(envPriv, pubBytes);
    const config = { publicKey: envPub, publicKeyBytes: pubBytes, signingKey, subject };
    vapidKeyCache.set(cacheKey, config);
    return config;
  }

  // Fallback: load or auto-generate persistent VAPID keypair in D1 school_settings
  if (env?.DB) {
    const pubRow = await env.DB.prepare(`SELECT value FROM school_settings WHERE key = 'vapid_public_key'`).first().catch(() => null);
    const privRow = await env.DB.prepare(`SELECT value FROM school_settings WHERE key = 'vapid_private_jwk'`).first().catch(() => null);

    if (pubRow?.value && privRow?.value) {
      const cacheKey = `${pubRow.value}:${subject}`;
      if (vapidKeyCache.has(cacheKey)) {
        return vapidKeyCache.get(cacheKey);
      }
      try {
        const pubBytes = base64UrlDecode(pubRow.value);
        const signingKey = await importVapidPrivateKey(privRow.value, pubBytes);
        const config = { publicKey: pubRow.value, publicKeyBytes: pubBytes, signingKey, subject };
        vapidKeyCache.set(cacheKey, config);
        return config;
      } catch {
        // Regenerate if stored keypair was corrupted
      }
    }
  }

  const kp = await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify']
  );
  const rawPub = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
  const privJwk = await crypto.subtle.exportKey('jwk', kp.privateKey);
  const publicKey = base64UrlEncode(rawPub);
  const privJson = JSON.stringify(privJwk);

  if (env?.DB) {
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO school_settings (key, value, updated_at) VALUES ('vapid_public_key', ?, CURRENT_TIMESTAMP)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`
      ).bind(publicKey),
      env.DB.prepare(
        `INSERT INTO school_settings (key, value, updated_at) VALUES ('vapid_private_jwk', ?, CURRENT_TIMESTAMP)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`
      ).bind(privJson),
    ]).catch((err) => console.error('Failed to persist auto-generated VAPID keys:', err));
  }

  const signingKey = await crypto.subtle.importKey(
    'jwk',
    privJwk,
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign']
  );

  const config = { publicKey, publicKeyBytes: rawPub, signingKey, subject };
  vapidKeyCache.set(`${publicKey}:${subject}`, config);
  return config;
}

export async function createVapidJwt(endpoint, vapidConfig) {
  const parsed = new URL(endpoint);
  const aud = parsed.origin;
  const exp = Math.floor(Date.now() / 1000) + 12 * 3600;

  const headerB64 = base64UrlEncode(textEncoder.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const payloadB64 = base64UrlEncode(textEncoder.encode(JSON.stringify({
    aud,
    exp,
    sub: vapidConfig.subject,
  })));
  const signingInput = `${headerB64}.${payloadB64}`;

  const signature = new Uint8Array(
    await crypto.subtle.sign(
      { name: 'ECDSA', hash: 'SHA-256' },
      vapidConfig.signingKey,
      textEncoder.encode(signingInput)
    )
  );

  return `${signingInput}.${base64UrlEncode(signature)}`;
}

async function hkdfDerive(ikmBytes, saltBytes, infoBytes, lengthBits) {
  const baseKey = await crypto.subtle.importKey('raw', ikmBytes, 'HKDF', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: saltBytes, info: infoBytes },
    baseKey,
    lengthBits
  );
  return new Uint8Array(bits);
}

function serializeBoundedPushPayload(payloadObj) {
  const clean = {
    id: String(payloadObj?.id || `notif_${Date.now()}`).slice(0, 80),
    tag: String(payloadObj?.tag || payloadObj?.id || `vs_${Date.now()}`).slice(0, 80),
    category: String(payloadObj?.category || 'announcement').slice(0, 32),
    title: String(payloadObj?.title || 'VidyaSphere Alert').slice(0, 120),
    body: String(payloadObj?.body || '').slice(0, 240),
    url: String(payloadObj?.url || '/dashboard/index.html').slice(0, 240),
    channel: payloadObj?.channel ? String(payloadObj.channel).slice(0, 80) : null,
    actorId: payloadObj?.actorId ? String(payloadObj.actorId).slice(0, 80) : null,
    createdAt: payloadObj?.createdAt || new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
  };
  let encoded = textEncoder.encode(JSON.stringify(clean));
  if (encoded.length > 3000) {
    clean.body = clean.body.slice(0, 80);
    clean.title = clean.title.slice(0, 60);
    encoded = textEncoder.encode(JSON.stringify(clean));
  }
  return encoded;
}

/**
 * Encrypt a Web Push payload strictly per RFC 8291 (aes128gcm).
 */
export async function encryptWebPushPayload(subscription, payloadObj) {
  const uaPublicBytes = base64UrlDecode(subscription.p256dh);
  const authSecretBytes = base64UrlDecode(subscription.auth);

  if (uaPublicBytes.length !== 65 || uaPublicBytes[0] !== 0x04) {
    throw new Error('Invalid subscriber p256dh key');
  }
  if (authSecretBytes.length !== 16) {
    throw new Error('Invalid subscriber auth secret');
  }

  const uaPubKey = await crypto.subtle.importKey(
    'raw',
    uaPublicBytes,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    []
  );

  const asKeyPair = await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveBits']
  );
  const asPublicBytes = new Uint8Array(await crypto.subtle.exportKey('raw', asKeyPair.publicKey));

  const sharedSecret = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: 'ECDH', public: uaPubKey },
      asKeyPair.privateKey,
      256
    )
  );

  const salt = crypto.getRandomValues(new Uint8Array(16));

  const ikmInfo = concatUint8Arrays(
    textEncoder.encode('WebPush: info\0'),
    uaPublicBytes,
    asPublicBytes
  );
  const ikm = await hkdfDerive(sharedSecret, authSecretBytes, ikmInfo, 256);

  const cek = await hkdfDerive(ikm, salt, textEncoder.encode('Content-Encoding: aes128gcm\0'), 128);
  const nonce = await hkdfDerive(ikm, salt, textEncoder.encode('Content-Encoding: nonce\0'), 96);

  const plaintext = serializeBoundedPushPayload(payloadObj);
  const padded = new Uint8Array(plaintext.length + 1);
  padded.set(plaintext, 0);
  padded[plaintext.length] = 0x02;

  const aesKey = await crypto.subtle.importKey('raw', cek, { name: 'AES-GCM' }, false, ['encrypt']);
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: nonce, tagLength: 128 },
      aesKey,
      padded
    )
  );

  // RFC 8188 header: salt (16) || rs (4 BE = 4096) || idlen (1 = 65) || keyid (65)
  const header = new Uint8Array(16 + 4 + 1 + asPublicBytes.length);
  header.set(salt, 0);
  const view = new DataView(header.buffer);
  view.setUint32(16, 4096, false);
  header[20] = asPublicBytes.length;
  header.set(asPublicBytes, 21);

  return concatUint8Arrays(header, ciphertext);
}

export async function sendWebPushToSubscription(env, subscription, payloadObj, vapidConfig) {
  try {
    const parsedEndpoint = new URL(subscription.endpoint);
    if (parsedEndpoint.protocol !== 'https:') {
      return { ok: false, status: 400, removed: false, error: 'Push endpoint must use https' };
    }

    const [jwt, encryptedBody] = await Promise.all([
      createVapidJwt(subscription.endpoint, vapidConfig),
      encryptWebPushPayload(subscription, payloadObj),
    ]);

    const pushFetch = env?.PUSH_FETCH || fetch;
    const res = await pushFetch(subscription.endpoint, {
      method: 'POST',
      headers: {
        'Authorization': `vapid t=${jwt}, k=${vapidConfig.publicKey}`,
        'TTL': '86400',
        'Urgency': 'high',
        'Content-Encoding': 'aes128gcm',
        'Content-Type': 'application/octet-stream',
      },
      body: encryptedBody,
    });

    if (res.status >= 200 && res.status < 300) {
      return { ok: true, status: res.status, removed: false };
    }

    if (res.status === 404 || res.status === 410) {
      if (env?.DB) {
        await env.DB.prepare(`DELETE FROM push_subscriptions WHERE endpoint = ?`).bind(subscription.endpoint).run().catch(() => {});
      }
      return { ok: false, status: res.status, removed: true, error: `Subscription expired (${res.status})` };
    }

    let detail = '';
    try {
      detail = textDecoder.decode(await res.arrayBuffer()).slice(0, 120);
    } catch { /* ignore */ }
    return { ok: false, status: res.status, removed: false, error: `Push service HTTP ${res.status}${detail ? ': ' + detail : ''}` };
  } catch (err) {
    return { ok: false, status: 0, removed: false, error: err.message };
  }
}

function subscriptionMatchesScope(row, { targetUsers = null, targetClass = null, targetChannel = null, excludeUserId = null }) {
  if (excludeUserId && row.user_id === excludeUserId) return false;

  if (targetUsers) {
    return targetUsers.has(row.user_id);
  }

  const cleanChannel = String(targetChannel || '').trim();
  if (cleanChannel.startsWith('class_')) {
    if (row.role === 'admin') return true;
    if (row.role === 'teacher') {
      return getTeacherAllowedClasses(row).map(normalizeClassChannel).includes(cleanChannel);
    }
    return normalizeClassChannel(row.class_name) === cleanChannel;
  }

  const cleanClass = String(targetClass || '').trim();
  const isClassScoped = Boolean(cleanClass && cleanClass.toLowerCase() !== 'all' && cleanClass.toLowerCase() !== 'all classes');
  if (isClassScoped) {
    if (row.role === 'admin') return true;
    if (row.role === 'teacher') {
      return getTeacherAllowedClasses(row).includes(cleanClass);
    }
    return String(row.class_name || '').trim() === cleanClass;
  }

  return true;
}

/**
 * Send Web Push notifications to all eligible active subscribers matching scope.
 */
export async function dispatchPushNotifications(env, notification, scope = {}) {
  if (!env?.DB) return { total: 0, sent: 0, failed: 0, removed: 0, errors: [] };

  const rawChannel = String(scope.targetChannel || notification?.channel || '').trim();
  if ((rawChannel.startsWith('dm_') || rawChannel.startsWith('grp_')) && (!scope.targetUsers || scope.targetUsers.size === 0)) {
    return { total: 0, sent: 0, failed: 0, removed: 0, errors: [] };
  }

  await ensurePushSubscriptionsTable(env);

  let rows = [];
  try {
    const queryRes = scope.excludeUserId
      ? await env.DB.prepare(`
          SELECT ps.id, ps.user_id, ps.endpoint, ps.p256dh, ps.auth,
                 p.role, p.teacher_type, p.class_name, p.assigned_classes
          FROM push_subscriptions ps
          JOIN profiles p ON ps.user_id = p.id
          WHERE p.account_status = 'active' AND ps.user_id != ?
        `).bind(scope.excludeUserId).all()
      : await env.DB.prepare(`
          SELECT ps.id, ps.user_id, ps.endpoint, ps.p256dh, ps.auth,
                 p.role, p.teacher_type, p.class_name, p.assigned_classes
          FROM push_subscriptions ps
          JOIN profiles p ON ps.user_id = p.id
          WHERE p.account_status = 'active'
        `).all();
    rows = queryRes?.results || [];
  } catch (err) {
    return { total: 0, sent: 0, failed: 0, removed: 0, errors: [err.message] };
  }

  const targets = rows.filter((row) => subscriptionMatchesScope(row, scope));
  if (targets.length === 0) {
    return { total: 0, sent: 0, failed: 0, removed: 0, errors: [] };
  }

  const vapidConfig = await getOrCreateVapidConfig(env);
  const settled = await Promise.allSettled(
    targets.map((sub) => sendWebPushToSubscription(env, sub, notification, vapidConfig))
  );

  let sent = 0;
  let failed = 0;
  let removed = 0;
  const errors = [];
  for (const r of settled) {
    if (r.status === 'fulfilled' && r.value.ok) {
      sent++;
    } else {
      failed++;
      if (r.status === 'fulfilled') {
        if (r.value.removed) removed++;
        if (r.value.error) errors.push(r.value.error);
      } else if (r.reason) {
        errors.push(r.reason.message || String(r.reason));
      }
    }
  }

  return { total: targets.length, sent, failed, removed, errors };
}

/**
 * Unified notification emitter:
 * 1) Fires instant same-isolate WebSocket notification broadcast
 * 2) Dispatches RFC 8291 Web Push to all matching background/closed devices via ctx.waitUntil
 */
export async function emitNotification(env, ctx, notification, scope = {}) {
  broadcastNotificationEvent(notification, scope);
  const pushPromise = dispatchPushNotifications(env, notification, scope).catch((err) => {
    console.error('dispatchPushNotifications error:', err);
    return { total: 0, sent: 0, failed: 0, removed: 0, errors: [err.message] };
  });

  if (ctx && typeof ctx.waitUntil === 'function') {
    ctx.waitUntil(pushPromise);
    return null;
  }
  return await pushPromise;
}
