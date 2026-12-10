# AGENTS.md — Operational Rules & Constraints for AI Agents

> **Project:** VidyaSphere (Supreme Knowledge Edge Ecosystem)  
> **Target Platform:** Cloudflare Workers, Cloudflare D1 (SQLite), VidyaSphere Cloud (7-Day Rolling Releases & Encrypted Repo Archives), Cloudflare Static Assets  
> **Execution Environment:** Termux on Android (aarch64 Mobile Device)  
> **Primary Rule:** Strict Data Conservation & Zero-Bloat Architecture  

---

## 🚨 ABSOLUTE GUARDRAILS & "NEVER" RULES

### 1. 1GB/Day Mobile Data Cap (STRICTEST CONSTRAINT)
* **NEVER run `npm install`, `pnpm add`, `yarn`, or download any packages.** Every byte of mobile data is precious (1GB/day limit for the entire device).
* **NEVER install or run Docker, heavy compilers, or multi-megabyte binaries.**
* **NEVER install frontend build frameworks (Vite, Webpack, Next.js, PostCSS CLI, Tailwind CLI).**
* **NEVER make unnecessary bulk curl/wget downloads** or run repetitive high-bandwidth network queries.

### 2. Client-Side CDN-Only & Zero Font CDN Rule
* The `client/` folder is 100% Vanilla HTML5, CSS3, and ES Modules (`<script type="module">`).
* **External libraries are permitted ONLY via direct browser CDN `<script>` or `<link>` tags** inside HTML:
  - Tailwind CSS: `<script src="https://cdn.tailwindcss.com"></script>`
  - Lucide Icons: `<script src="https://unpkg.com/lucide@latest"></script>`
* **Zero External Font CDNs:** All typography uses the native system font stack in `client/css/custom.css`; never add Google Fonts or external font stylesheets.
* **Next-Era Mobile-First UI:** All 17 HTML pages must include `viewport-fit=cover` and respect safe-area bottom navigation/sheets (`.vs-safe-pb`, `.vs-bottom-nav`, `.vs-safe-sheet-pb`).
* No bundlers, no compilation steps, zero client node_modules.

### 3. Backend Zero-NPM Rule
* `worker/` runs purely on Native Web APIs available in Cloudflare Workers and Node.js:
  - `fetch`, `Request`, `Response`, `Headers`, `URL`, `FormData`
  - `crypto.subtle` for PBKDF2 hashing, HMAC-SHA256 tokens, SHA-256 digests
  - `CompressionStream('gzip')` and `DecompressionStream('gzip')` for in-memory file compression
  - `WebSocketPair` for realtime chat
* No runtime npm packages may ever be added to `package.json` or imported in `worker/`.

### 4. Git Branch Isolation & Preview-First Deployment (MANDATORY RULE)
* **NEVER code or commit directly on `master` or `main`.** Always create and switch to a new branch first: `git checkout -b <branch-name>`.
* **NEVER deploy directly to Main Production (`wrangler deploy`) without user approval.**
* **MANDATORY 4-STEP CYCLE FOR EVERY UPDATE:**
  1. **New Branch:** Create and checkout a feature/task branch (`git checkout -b feature/<name>`).
  2. **Local Verification:** Perform surgical changes and verify with `node test.js` (Must be 100% PASS).
  3. **Experimental Deploy:** Deploy ONLY to the experimental/preview URL using `wrangler deploy --env preview`. Share the experimental preview URL with the user.
  4. **Main Production Gate:** Deploy to main production (`wrangler deploy` on `master`) ONLY after the user explicitly verifies and commands: *"main me karo"*.

---

## ⚡ COMMAND-FIRST REFERENCE

All commands must be executed from the project root (`/data/data/com.termux/files/home/VidyaSphere`):

> **Termux Wrangler Fix:** On Termux/Android, Node.js `fetch` inside `wrangler` can fail with `fetch failed` due to IPv6 DNS resolution order. Always prefix `wrangler` commands with `NODE_OPTIONS="--dns-result-order=ipv4first"` (e.g., `NODE_OPTIONS="--dns-result-order=ipv4first" wrangler deployments list`).

| Purpose | Command | Notes |
| :--- | :--- | :--- |
| **Local Dev Server** | `node dev.js` | Uses Node.js native `DatabaseSync` (`node:sqlite`) on port 8787. Avoids `workerd EPIPE` Termux crash. |
| **Automated Tests** | `node test.js` | Runs full master verification suite in-memory. Must PASS 100% before any task is complete. |
| **Experimental / Preview Deploy** | `NODE_OPTIONS="--dns-result-order=ipv4first" wrangler deploy --env preview` | Deploys to isolated preview worker (`vidyasphere-preview`). Main URL is NEVER touched. |
| **Main Production Deploy** | `NODE_OPTIONS="--dns-result-order=ipv4first" wrangler deploy` | ONLY executed when user explicitly approves promoting to main. |
| **D1 Remote Schema** | `NODE_OPTIONS="--dns-result-order=ipv4first" wrangler d1 execute vidyasphere-db --remote --file=./schema.sql` | Updates remote production schema when database structure changes. |
| **D1 Remote Query** | `NODE_OPTIONS="--dns-result-order=ipv4first" wrangler d1 execute vidyasphere-db --remote --command="SELECT COUNT(*) FROM profiles"` | Runs ad-hoc read/maintenance query on Cloudflare D1. |
| **Cloudflare Tail Logs** | `NODE_OPTIONS="--dns-result-order=ipv4first" wrangler tail` | Streams live production Worker logs. |

---

## 🌐 CLOUDFLARE HOSTING & PRODUCTION WORKFLOW

* **Live Status:** This project is already live and hosted on Cloudflare Workers and Cloudflare D1.
* **Wrangler CLI:** Pre-installed globally in Termux. AI agents must use `wrangler` commands directly for deployment, D1 maintenance, and secrets configuration.
* **Continuous Updates (Strict 4-Step Cycle):**
  1. **Branch First:** Always create a new branch: `git checkout -b <branch-name>`.
  2. **Minimal Edits & Local Tests:** Make minimal surgical edits and run `node test.js` until 100% PASS.
  3. **Experimental Deploy:** Deploy to preview environment via `wrangler deploy --env preview` and provide the experimental URL to user.
  4. **Production Deploy (Approval Gate):** NEVER deploy to main unless the user explicitly reviews and commands *"main me karo"*. When approved, merge branch to `master` and run `wrangler deploy`.
  5. If database schema was altered, apply it remotely via `wrangler d1 execute vidyasphere-db --remote --file=./schema.sql`.

---

## 🏛️ ARCHITECTURAL CONVENTIONS

### 1. Database & State (Cloudflare D1 / SQLite)
* Use pure SQLite compatible SQL.
* Store tables with `IF NOT EXISTS`.
* For foreign keys, enforce cascading or indexing where queries join frequently.
* Passwords must ALWAYS be hashed using PBKDF2 (`worker/auth/crypto.js`) with 20,000 iterations and random salts. Plaintext passwords must NEVER be logged or stored.

### 2. High-Entropy Session Auth
* Sessions are stored in the `sessions` table with 256-bit secure tokens (`vss_...`).
* Bearer tokens are validated against the database in `worker/auth/middleware.js`.
* Admin immunity is enforced: Secondary admins cannot suspend or demote the Lead Root Admin (`@admin`).

### 3. Two-Stage Zero-Bloat Storage, Realtime Notifications & File Preview
* **Notes:** Unencrypted gzipped `.gz` files (up to 25MB, **no expiry** — full academic year) staged briefly in 60KB `note_files` chunks (`d1_pending`) and migrated via `*/15 * * * *` Cron to 7-day rolling Releases (`notes-<year>-w<start>`). Daily limits: 10/day student, 20/day teacher, unlimited admin; standard-scoped visibility (students see own standard, teachers see assigned classes, admin sees all). Permanent Google Drive links are supported as zero-storage alternatives. `PATCH`/`PUT /api/notes/:id` supports metadata-only edits (preserving existing cloud release assets) as well as file replacement (cleaning up old release assets), and `GET /api/notes/:id/file` streams 302 asset redirects cleanly without leaking auth headers, defaulting to `inline` disposition for non-download new-tab **Preview** (`?download=1` forces `attachment` download).
* **Chat:** Permanent chat history (no 7-day delete). Up to 25MB attachments are encrypted in-browser (`AES-256-GCM` + `gzip`), staged in 60KB `message_attachment_chunks` (`d1_pending`), and migrated to 7-day rolling Releases (`chat_<id>.enc`). Supported attachments (images, PDFs, text/JSON/CSV/Markdown) open in-memory in a new tab (or inline fallback modal) via `Preview` alongside `Get` download. Unpinned chat messages & audit logs are archived after 20-min staging as encrypted `.enc.txt` files in the storage repo (`chat_archives`, `audit_archives`), while `chat_attachment_index` preserves archived attachment access. `PUT`/`PATCH`, `DELETE`, `/pin`, `/react`, and quote-reply lookups operate seamlessly across both live D1 `messages` and paginated `chat_archives` (>50 archive batches) with 409 SHA conflict recovery. Direct 1-on-1 DMs follow a WhatsApp-style lifecycle (`unverified` / `saved` / `blocked` / `invite_pending`, migrated via `migrations/006_whatsapp_dm_flow.sql` adding `blocked_by`, `unverified_count`, `saved_at` and mapping `accepted` → `saved`, `rejected` → `blocked`, `pending` → `unverified`, plus idempotent `migrations/007_reset_pending_dms.sql`): `POST /api/chat/dms/start` (and `/request` alias) opens a DM immediately by `@username`, Roll #, or `userId` in `unverified` state with unlimited direct messaging until the recipient clicks `Save Chat` (`POST /api/chat/dms/:id/save`), replies (auto-upgrading to `saved`), or clicks `Block`. Blocking sets `blocked_by` and locks both sides (blocking `start` reset, `/react`, `/pin`, edit, and attachment access for the blocked user); only the blocked participant can send a single `/invite` (`invite_pending`, `409` duplicate) and only `blocked_by` can `/accept`/`/save` or `/unblock` back to `saved`. Original `fullName` (`@username` + class/division/roll or faculty designation) is displayed across the DM directory, sidebar, header, banners, and notifications (with `blocked` DMs excluded from notification feeds).
* **Cross-Module Editing & Hardening:** `PATCH`/`PUT` editing is wired across Notes, Announcements, Q&A (`questions` & `answers`), Polls (locking options once votes exist), Homework, Lessons, Exams (partial updates preserve omitted fields), and Quizzes, alongside CORS `PATCH` support and `safeDecodeParam` (`400` on malformed `%` URI segments).
* **Realtime Notifications & Web Push Engine:** `worker/routes/notifications.js` (`GET /api/notifications/feed` using single-roundtrip `env.DB.batch` to stay within D1 compound-SELECT limits) + `worker/utils/webPush.js` (zero-NPM RFC 8291 `aes128gcm` + ES256 VAPID JWT, `push_subscriptions` D1 table, persistent `/sw.js`, VAPID secrets, startup `v2_webpush` permission check/re-prompt, automatic 404/410 cleanup) + `broadcastNotificationEvent` in `worker/routes/chat/ws.js` deliver class/role-scoped live and closed-browser alerts across Student, Teacher Studio, and Admin portals via `client/js/notifications.js` (Notification Bell, Notification Center Drawer with `Test` push alert, shared WS on `chat.html`, visibility-gated WS & adaptive polling: 60s with WS/Push, 45s fallback).
* **Cron & Idle Reset:** `*/15 * * * *` runs session/rate-limit/notice cleanup, a single lightweight `EXISTS` pre-check to skip Stage-2 migration & archiving when idle, `last_activity_ms` 15-minute throttled D1 activity tracking, and 15-minute idle WebSocket state reset.
* **UI Branding Rule:** Public, student, and teacher UI must say **VidyaSphere Cloud** and never expose internal terms like `AES`, `GitHub`, `Decrypting`, or `Encrypting`.

---

## 🤖 SUBAGENT ORCHESTRATION & PROMPTING STANDARDS

* **No Prompt Pollution or Roleplay:** Never write `"You are ..."` persona preambles or repeat `AGENTS.md` rules inside subagent prompts (`AGENTS.md` is already auto-loaded into every agent's context). Keep prompts compact and zero-fluff.
* **Goal + Boundaries + Verification Contract:** Structure every subagent task strictly around:
  1. **Exact Goal:** Specific behavior or fix to deliver.
  2. **Boundaries:** Target branch/files and whether git commit/deploy is permitted or deferred to a later stage.
  3. **Verification Harness:** Exact checks to run (`node test.js`, `node --check`, live URL checks) with full autonomy to read logs and fix failures iteratively before returning.
* **Precision Context & File Isolation:** Point subagents to exact target files/routes instead of full-repo scans, and avoid launching parallel subagents that edit overlapping files.
* **Explore -> Implement -> Audit -> Deploy Staging:** Run complex epics sequentially (Builder -> Bug/Security Auditor -> Docs/Deployer) and instruct subagents to return concise executive summaries rather than raw command logs.

---

## 💬 USER COMMUNICATION GUIDELINES

* **Language:** Respond in clear, friendly, and natural **Hinglish** (Hindi + English mixed in Latin script) as requested by the user.
* **Tone:** Respectful, practical, proactive, and conscious of mobile device constraints (battery, 1GB data limit, Termux CPU).
* **Clickable Links:** Always provide clickable Markdown links `[filename](file:///path/to/file)` for every file referenced or updated.
* **Verification:** Always confirm tests pass (`node test.js`) before telling the user the work is done.
