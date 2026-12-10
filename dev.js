/**
 * VidyaSphere Native Termux Local Dev Server
 * Zero npm dependencies, 100% Pure Node.js Built-ins
 * Solves Android/Termux 'workerd EPIPE' binary incompatibility
 * 
 * Usage: node dev.js
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import worker from './worker/index.js';

const PORT = process.env.PORT || 8787;
const HOST = '0.0.0.0';
const DB_FILE = './vidyasphere.db';

// 1. Initialize SQLite Database
const isNewDb = !fs.existsSync(DB_FILE);
const sqlite = new DatabaseSync(DB_FILE);

// Ensure idempotent Phase 6 additive columns on pre-existing local SQLite databases
function ensurePhase6Columns(db) {
  const columnAdditions = [
    ['profiles', 'teacher_type', `TEXT DEFAULT NULL CHECK(teacher_type IN ('subject', 'class'))`],
    ['profiles', 'assigned_classes', `TEXT DEFAULT '[]'`],
    ['profiles', 'assigned_subjects', `TEXT DEFAULT '[]'`],
    ['profiles', 'teacher_designation', `TEXT DEFAULT ''`],
    ['profiles', 'teacher_info', `TEXT DEFAULT ''`],
    ['profiles', 'allow_student_dms', `INTEGER DEFAULT 1`],
    ['notes', 'is_teacher_verified', `INTEGER DEFAULT 0`],
    ['answers', 'is_faculty_endorsed', `INTEGER DEFAULT 0`],
    ['answers', 'endorsed_by', `TEXT`],
    ['messages', 'is_pinned', `INTEGER DEFAULT 0`],
    ['messages', 'pinned_by', `TEXT`],
    ['messages', 'reply_to_id', `TEXT DEFAULT NULL`],
    ['messages', 'reply_preview', `TEXT DEFAULT NULL`],
    ['messages', 'reactions_json', `TEXT DEFAULT '{}'`],
    ['exams', 'exam_type', `TEXT NOT NULL DEFAULT 'board' CHECK(exam_type IN ('board', 'unit_test'))`],
    ['notes', 'is_encrypted', `INTEGER DEFAULT 0`],
    ['notes', 'enc_key', `TEXT DEFAULT NULL`],
    ['notes', 'enc_iv', `TEXT DEFAULT NULL`],
    ['notes', 'storage_state', `TEXT NOT NULL DEFAULT 'd1_pending'`],
    ['notes', 'github_asset_id', `TEXT DEFAULT NULL`],
    ['notes', 'release_asset_url', `TEXT DEFAULT NULL`],
    ['notes', 'github_release_tag', `TEXT DEFAULT NULL`],
    ['messages', 'is_encrypted', `INTEGER DEFAULT 0`],
    ['messages', 'enc_key', `TEXT DEFAULT NULL`],
    ['messages', 'enc_iv', `TEXT DEFAULT NULL`],
    ['messages', 'storage_state', `TEXT NOT NULL DEFAULT 'none'`],
    ['messages', 'github_asset_id', `TEXT DEFAULT NULL`],
    ['messages', 'release_asset_url', `TEXT DEFAULT NULL`],
    ['messages', 'github_release_tag', `TEXT DEFAULT NULL`],
  ];

  for (const [table, col, def] of columnAdditions) {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all();
    if (!cols.some(c => c.name === col)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def};`);
    }
  }

  db.exec(`UPDATE profiles SET class_name = '', division = '', roll_number = '' WHERE id = 'admin-root-001' OR is_root_admin = 1 OR username = 'admin';`);
}

// Idempotent rebuild for pre-existing direct_chats tables lacking WhatsApp-style DM columns/CHECK constraints
export function ensureDirectChatsMigration(db) {
  const row = db.prepare(`SELECT sql FROM sqlite_master WHERE type='table' AND name='direct_chats'`).get();
  if (!row || !row.sql) return;
  const ddl = row.sql;
  if (
    ddl.includes('blocked_by') &&
    ddl.includes("'unverified'") &&
    ddl.includes("'saved'") &&
    ddl.includes("'blocked'") &&
    ddl.includes("'invite_pending'") &&
    ddl.includes('unverified_count') &&
    ddl.includes('saved_at')
  ) {
    db.exec(`UPDATE direct_chats SET status = 'unverified', blocked_by = NULL, unverified_count = 0 WHERE status = 'pending';`);
    return;
  }

  const cols = db.prepare(`PRAGMA table_info(direct_chats)`).all().map(c => c.name);
  const hasBlockedBy = cols.includes('blocked_by');
  const hasUnverifiedCount = cols.includes('unverified_count');
  const hasSavedAt = cols.includes('saved_at');

  db.exec('BEGIN IMMEDIATE;');
  try {
    db.exec('PRAGMA defer_foreign_keys = ON;');
    db.exec('DROP TABLE IF EXISTS direct_chats_new;');
    db.exec(`
      CREATE TABLE direct_chats_new (
        id TEXT PRIMARY KEY,
        user1_id TEXT NOT NULL,
        user2_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'unverified' CHECK(status IN ('unverified', 'saved', 'blocked', 'invite_pending', 'pending', 'accepted', 'rejected')),
        requested_by TEXT NOT NULL,
        blocked_by TEXT DEFAULT NULL,
        unverified_count INTEGER NOT NULL DEFAULT 0,
        saved_at DATETIME DEFAULT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(user1_id, user2_id),
        FOREIGN KEY (user1_id) REFERENCES profiles(id) ON DELETE CASCADE,
        FOREIGN KEY (user2_id) REFERENCES profiles(id) ON DELETE CASCADE,
        FOREIGN KEY (requested_by) REFERENCES profiles(id) ON DELETE CASCADE
      );
    `);

    const blockedByExpr = hasBlockedBy
      ? `COALESCE(blocked_by, CASE WHEN status = 'rejected' THEN (CASE WHEN user1_id = requested_by THEN user2_id ELSE user1_id END) ELSE NULL END)`
      : `CASE WHEN status = 'rejected' THEN (CASE WHEN user1_id = requested_by THEN user2_id ELSE user1_id END) ELSE NULL END`;
    const countExpr = hasUnverifiedCount ? `COALESCE(unverified_count, 0)` : `0`;
    const savedAtExpr = hasSavedAt
      ? `COALESCE(saved_at, CASE WHEN status IN ('accepted', 'saved') THEN COALESCE(updated_at, created_at) ELSE NULL END)`
      : `CASE WHEN status IN ('accepted', 'saved') THEN COALESCE(updated_at, created_at) ELSE NULL END`;

    db.exec(`
      INSERT INTO direct_chats_new (id, user1_id, user2_id, status, requested_by, blocked_by, unverified_count, saved_at, created_at, updated_at)
      SELECT
        id,
        user1_id,
        user2_id,
        CASE status
          WHEN 'pending' THEN 'unverified'
          WHEN 'accepted' THEN 'saved'
          WHEN 'rejected' THEN 'blocked'
          ELSE status
        END,
        requested_by,
        ${blockedByExpr},
        ${countExpr},
        ${savedAtExpr},
        created_at,
        updated_at
      FROM direct_chats;
    `);
    db.exec(`DROP TABLE direct_chats;`);
    db.exec(`ALTER TABLE direct_chats_new RENAME TO direct_chats;`);
    db.exec('COMMIT;');
  } catch (err) {
    db.exec('ROLLBACK;');
    throw err;
  }
}

if (isNewDb) {
  console.log('📦 Initializing local database schema & seed data...');
  sqlite.exec(fs.readFileSync('./schema.sql', 'utf8'));
  sqlite.exec(fs.readFileSync('./seed.sql', 'utf8'));
  console.log('✓ Database initialized: vidyasphere.db');
} else {
  // Ensure schema tables & Phase 6 columns exist in case of partial runs
  sqlite.exec(fs.readFileSync('./schema.sql', 'utf8'));
  ensurePhase6Columns(sqlite);
  ensureDirectChatsMigration(sqlite);
}

// 2. Cloudflare D1 Native Adapter
function createD1Adapter(db) {
  function createStatement(query, boundParams = []) {
    return {
      _sql: query,
      bind(...args) {
        return createStatement(query, args);
      },
      async first() {
        return db.prepare(query).get(...boundParams) || null;
      },
      async all() {
        return { results: db.prepare(query).all(...boundParams) || [] };
      },
      async run() {
        const res = db.prepare(query).run(...boundParams);
        return {
          success: true,
          changes: res.changes,
          lastRowId: res.lastInsertRowid,
          meta: { changes: Number(res.changes || 0), last_row_id: res.lastInsertRowid },
        };
      }
    };
  }

  return {
    prepare(sql) { return createStatement(sql); },
    async batch(stmts) {
      return Promise.all(stmts.map(async s => {
        if (/^\s*(SELECT|WITH|PRAGMA)\b/i.test(s._sql || '')) {
          const r = await s.all();
          return { success: true, results: r.results || [] };
        }
        return s.run();
      }));
    }
  };
}

// 3. Environment Context (reads .dev.vars if present, never committed to git)
function loadDevVars() {
  const vars = {};
  if (!fs.existsSync('./.dev.vars')) return vars;
  for (const line of fs.readFileSync('./.dev.vars', 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx === -1) continue;
    const k = trimmed.slice(0, eqIdx).trim();
    let v = trimmed.slice(eqIdx + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    if (k) vars[k] = v;
  }
  return vars;
}
const devVars = loadDevVars();

const env = {
  DB: createD1Adapter(sqlite),
  ADMIN_PASSWORD: process.env.ADMIN_PASSWORD || devVars.ADMIN_PASSWORD || 'shishuvan@2026',
  JWT_SECRET: process.env.JWT_SECRET || devVars.JWT_SECRET || 'vidyasphere_edge_super_secret_key_2026_change_in_production',
  GITHUB_PAT: process.env.GITHUB_PAT || devVars.GITHUB_PAT || '',
  GITHUB_REPO: process.env.GITHUB_REPO || devVars.GITHUB_REPO || 'Codeleafly-Storage/vidyasphere-storage',
  VAPID_PUBLIC_KEY: process.env.VAPID_PUBLIC_KEY || devVars.VAPID_PUBLIC_KEY || '',
  VAPID_PRIVATE_KEY: process.env.VAPID_PRIVATE_KEY || devVars.VAPID_PRIVATE_KEY || '',
  VAPID_SUBJECT: process.env.VAPID_SUBJECT || devVars.VAPID_SUBJECT || 'mailto:admin@vidyasphere.internal',
  STORAGE: {
    async put(key, buf) { return true; },
    async get(key) { return null; },
    async delete(key) { return true; }
  }
};

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

// 4. HTTP Server
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost:8787'}`);

  // Handle API & Dynamic SEO Routes via Worker
  if (url.pathname.startsWith('/api/') || url.pathname === '/sitemap.xml' || url.pathname === '/robots.txt') {
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (v) headers.set(k, Array.isArray(v) ? v.join(', ') : v);
    }

    const bodyBuffer = await new Promise((resolve) => {
      const chunks = [];
      req.on('data', chunk => chunks.push(chunk));
      req.on('end', () => resolve(Buffer.concat(chunks)));
    });

    const webReq = new Request(url.href, {
      method: req.method,
      headers,
      body: ['GET', 'HEAD'].includes(req.method) ? undefined : bodyBuffer
    });

    try {
      const pendingTasks = [];
      const ctx = {
        waitUntil(promise) {
          pendingTasks.push(Promise.resolve(promise).catch(() => {}));
        }
      };
      const workerRes = await worker.fetch(webReq, env, ctx);
      if (pendingTasks.length > 0) Promise.allSettled(pendingTasks);
      res.writeHead(workerRes.status, Object.fromEntries(workerRes.headers.entries()));
      const resBuf = Buffer.from(await workerRes.arrayBuffer());
      res.end(resBuf);
    } catch (err) {
      console.error('API Error:', err);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: err.message }));
    }
    return;
  }

  // Handle Static Files (from ./client/)
  let cleanPath;
  try {
    cleanPath = decodeURIComponent(url.pathname);
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Bad Request');
    return;
  }
  if (cleanPath === '/') cleanPath = '/index.html';
  if (cleanPath === '/favicon.ico') cleanPath = '/icon.png';

  const clientRoot = path.resolve('./client');
  let filePath = path.resolve(clientRoot, cleanPath.replace(/^\/+/, ''));
  if (filePath !== clientRoot && !filePath.startsWith(clientRoot + path.sep)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }

  // If directory, look for index.html
  if (fs.existsSync(filePath) && fs.statSync(filePath).isDirectory()) {
    filePath = path.join(filePath, 'index.html');
  } else if (!fs.existsSync(filePath) && !path.extname(filePath) && fs.existsSync(`${filePath}.html`)) {
    filePath = `${filePath}.html`;
  }

  if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': contentType });
    fs.createReadStream(filePath).pipe(res);
  } else {
    res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<h1>404 Not Found</h1><p>VidyaSphere Edge Portal</p>');
  }
});

server.listen(PORT, HOST, () => {
  console.log("\n========================================================");
  console.log("   🎓 VIDYASPHERE NATIVE LOCAL SERVER IS RUNNING        ");
  console.log("========================================================");
  console.log(`🌐 Local URL:   http://localhost:${PORT}`);
  console.log(`📱 Network URL: http://0.0.0.0:${PORT}`);
  console.log(`📁 Database:    SQLite (vidyasphere.db persistent)`);
  console.log("--------------------------------------------------------");
  console.log("🔑 Admin Username: admin");
  console.log("🔑 Admin Password: shishuvan@2026");
  console.log("========================================================");
  console.log("Press Ctrl+C to stop the server anytime.\n");
});
