# VIDYASPHERE: MASTER ARCHITECTURE & SYSTEM PLAN

> **Project Name:** VidyaSphere (*Vidya* = Supreme Knowledge + *Sphere* = Global Edge Ecosystem)  
> **Target Platform:** Cloudflare Workers, Cloudflare D1 (SQLite), Cloudflare Static Assets, VidyaSphere Cloud (7-Day Rolling Releases & Encrypted Repo Archives)  
> **Development Environment:** Termux (Android aarch64)  
> **Developer Resource Constraints:** Strict 1GB/day mobile data limit, zero runtime npm packages, zero build frameworks  
> **Version:** 2.1 (Phases 1–7 Implemented)

---

## 1. ARCHITECTURAL OVERVIEW & PRINCIPLES

1. **Phase 1 — School Core & Governance:** Direct student/teacher registration (zero activation/staff codes), 1-click Admin & Class Teacher approvals, PBKDF2 + 256-bit DB session auth, Role Hierarchy with Lead Root Admin (`@admin`) immunity, and 30-day auto-expiring Official Notice Board.
2. **Phase 2 — Standard-Scoped Study Notes Library:** Standard-scoped study materials (students see own standard, teachers see assigned classes, admin sees all) with **25MB max direct uploads**, **NO file expiry** (valid full academic year), daily quotas (**10/day student**, **20/day teacher**, **unlimited admin**), Teacher Verified badges, and unlimited Google Drive links.
3. **Phase 3 — Academic Q&A & School Polls:** Peer Q&A forum with Accepted Solutions, Faculty Endorsement, search & delete, paired with duplicate-proof school polls (`UNIQUE(poll_id, user_id)`), early close, and moderation.
4. **Phases 4–6 — Realtime Chat, PWA & Teacher Studio:** Native `WebSocketPair` + adaptive 3s incremental sync, quote replies, emoji reactions, pinning, consent-first DMs, private study groups, Material You (M3) UI, and dedicated **Teacher Studio** (`/teacher/index.html`) for chapter lessons, 5-min auto-graded MCQ quizzes, daily homework, and scoped class management.
5. **Phase 7 — Zero-Bloat Two-Stage Cloud Storage & Encrypted Archiving:** Keeps Cloudflare D1 lightweight while preserving notes and chat history permanently across the academic year.
6. **Zero External Runtime Packages:** Pure Native Web APIs (`Request`, `Response`, `fetch`, `crypto.subtle`, `WebSocketPair`, `CompressionStream`, `DecompressionStream`).
7. **Zero-CLI Client Delivery:** Vanilla HTML5, CSS3, and ES Modules with Tailwind CSS & Lucide Icons via direct browser CDNs.

---

## 2. TECHNOLOGY MATRIX

| Layer | Technology | Delivery / Runtime Mechanism |
| :--- | :--- | :--- |
| **Frontend UI** | HTML5, CSS3, Vanilla JS (ES Modules) | Static assets served via Worker `[assets]` (`client/`, 17 mobile-first M3 pages, `viewport-fit=cover`, zero external font CDNs) |
| **Styling & Icons** | Tailwind CSS CDN + Lucide Icons CDN | Direct `<script>` CDN tags (Zero CLI / Zero bundler) |
| **Backend API** | Cloudflare Workers | Pure ES Modules (`worker/index.js`), 0 npm runtime packages |
| **Database** | Cloudflare D1 (SQLite) | Relational metadata + 60KB temporary staging chunks + local `node:sqlite` dev parity |
| **Blob & Archive Storage** | VidyaSphere Cloud (GitHub Releases + Repo Contents) | 7-day rolling Releases for `.gz` notes & `.enc` chat files; `.enc.txt` repo archives |
| **Realtime Engine** | Native `WebSocketPair` + REST Sync | Edge WebSocket chat & `notification` broadcasts, `/api/notifications/feed`, 15-min idle socket reset |
| **Scheduled Cron** | Cloudflare Cron Trigger (`*/15 * * * *`) | 15-min cleanup, D1->Release migration, encrypted chat/audit archiving & idle reset |

---

## 3. PHASE BREAKDOWN (IMPLEMENTED ARCHITECTURE)

### 🏫 PHASE 1: SCHOOL FOUNDATION & ADMIN CORE
* **Database Tables:** `profiles`, `sessions`, `announcements`, `audit_logs`, `rate_limits`, `school_settings`.
* **Auth (`worker/auth/crypto.js`, `worker/auth/middleware.js`):** PBKDF2-HMAC-SHA256 (20,000 iterations + random salt) and 256-bit DB-backed Bearer tokens (`vss_...`).
* **Endpoints (`worker/routes/auth.js`, `worker/routes/admin.js`, `worker/routes/announcements.js`):**
  * `POST /api/auth/register`, `POST /api/auth/login`, `GET /api/auth/me`, `PUT /api/auth/change-password`, `PUT /api/auth/profile`, `PUT /api/auth/preferences`, `POST /api/auth/logout`.
  * `GET /api/admin/registrations`, `POST /api/admin/approve`, `POST /api/admin/reject`, `POST /api/admin/teacher-profile`, `GET /api/admin/students`, `POST /api/admin/student-status`, `POST /api/admin/change-role`, `DELETE /api/admin/users/:id`, `GET /api/admin/stats`, `GET /api/admin/audit-logs`, `GET /api/admin/audit-archives/:id/raw`, `GET/POST /api/admin/settings`, `GET /api/admin/storage/status`, `POST /api/admin/storage/migrate`.
  * `GET /api/announcements`, `POST /api/admin/announcements`, `DELETE /api/admin/announcements/:id` (30-day auto-expiry).

### 📚 PHASE 2: STANDARD-SCOPED ACADEMIC NOTES LIBRARY
* **Database Tables:** `notes`, `note_files` (60KB D1 staging chunks), `note_reports`.
* **Access & Quotas (`worker/routes/notes.js`):**
  * Standard-scoped visibility: Students see only their own standard; Teachers see their assigned classes; Admins see all.
  * Direct uploads up to **25MB**, **NO file expiry** (active full academic year).
  * Daily quotas: **10/day** (Student), **20/day** (Teacher + Verified badge), **Unlimited** (Admin), plus unlimited Google Drive links.
* **Storage & Preview:** Unencrypted gzipped `.gz` blobs staged in `note_files` (`d1_pending`) and migrated by Cron into 7-day rolling GitHub Releases (`notes-<year>-w<start>`, `note_<id>.gz`). `GET /api/notes/:id/file` defaults to `Content-Disposition: inline` for non-download new-tab **Preview** (via `openBlobPreview` with inline modal fallback) and uses `?download=1` for explicit `attachment` **Download**.
* **Endpoints:** `GET /api/notes`, `POST /api/notes/upload`, `GET /api/notes/:id/access`, `GET /api/notes/:id/file`, `PUT /api/notes/:id`, `DELETE /api/notes/:id`, `POST /api/notes/:id/report`.

### 🗳️ PHASE 3: ACADEMIC Q&A FORUM & SCHOOL POLLS
* **Database Tables:** `questions`, `answers`, `polls`, `poll_votes`.
* **Endpoints (`worker/routes/qa.js`, `worker/routes/polls.js`):**
  * Q&A: `GET/POST /api/qa/questions`, `GET/DELETE /api/qa/questions/:id`, `POST /api/qa/questions/:id/answers`, `DELETE /api/qa/answers/:id`, `POST /api/qa/answers/:id/accept`, `POST /api/qa/answers/:id/endorse`.
  * Polls: `GET/POST /api/polls`, `POST /api/polls/:id/vote` (`409` duplicate block), `POST /api/polls/:id/close`, `DELETE /api/polls/:id`.

### 💬 PHASES 4–6: REALTIME CHAT, NOTIFICATIONS, EXAMS & TEACHER STUDIO
* **Database Tables:** `messages`, `message_attachments`, `message_attachment_chunks`, `direct_chats`, `chat_groups`, `group_members`, `exams`, `lessons`, `quizzes`, `quiz_attempts`, `homework`.
* **Chat (`worker/routes/chat/*`):** WebSocket (`/api/chat/ws`), REST messages with quote replies/reactions/pinning/search, consent-first DMs (`/api/chat/dms*`), private study groups (`/api/chat/groups*`), and non-download new-tab attachment **Preview** (images, PDFs, text) alongside **Get** download.
* **Realtime Notifications (`worker/routes/notifications.js`, `client/js/notifications.js`):** Zero-extra-table `GET /api/notifications/feed` (class/role-scoped with `?since=`) + WebSocket `notification` broadcasts (`broadcastNotificationEvent`) across announcements, exams, homework, lessons, quizzes, notes, Q&A answers, and chat messages; powers Notification Bell, Notification Center Drawer, Browser `Notification` permission prompt, and deep links across Student, Teacher Studio, and Admin portals.
* **Next-Era Mobile-First UI (`client/css/custom.css`, `client/js/ui.js`, `client/js/layout.js`):** 17 responsive Material You (M3) pages with `viewport-fit=cover`, safe-area mobile bottom navigation & bottom-sheet modals (`.vs-safe-pb`, `.vs-bottom-nav`, `.vs-safe-sheet-pb`), skeleton shimmers, 44px+ touch targets, and zero external font CDNs.
* **Exams (`worker/routes/exams.js`):** Board/School exams (`/api/admin/exams*`) + scoped Class Teacher unit tests (`/api/teacher/exams*`).
* **Teacher Studio (`worker/routes/teacher.js`, `lessons.js`, `quizzes.js`, `homework.js`):** Chapter lessons, anti-cheat 5-min MCQ quizzes (`UNIQUE(quiz_id, student_id)`), daily homework feed, scoped class student approvals, and DM privacy toggle.

### 🔐 PHASE 7: TWO-STAGE STORAGE, 7-DAY ROLLING RELEASES & ENCRYPTED REPO ARCHIVES
1. **Notes Storage (Unencrypted `.gz` on 7-Day Rolling Releases):**
   * Direct note uploads are compressed with `CompressionStream('gzip')` into 60KB `note_files` chunks (`storage_state = 'd1_pending'`).
   * Cron migrates them as unencrypted `note_<id>.gz` assets to 7-day rolling Releases (`notes-<year>-w<start>`) and deletes `note_files` chunks. Files have **no expiry** and remain available for the full academic year.
2. **Chat Permanent History & Encrypted 25MB Attachments:**
   * **No 7-day chat deletion:** Chat history is permanent.
   * **Chat Attachments (up to 25MB):** Compressed & encrypted in-browser (`AES-256-GCM` + `gzip`) -> uploaded to 60KB D1 staging chunks (`message_attachment_chunks`, `storage_state = 'd1_pending'`) -> Cron migrates to 7-day rolling Releases (`chat-<year>-w<start>`, `chat_<id>.enc`) and purges D1 chunks. Keys (`enc_key`, `enc_iv`) are served only to authenticated, channel-authorized users via `/api/chat/attachments/:id/access`.
   * **Encrypted Chat & Audit Repo Archives (`.enc.txt`):** Unpinned messages and audit logs older than 20 minutes are compressed + AES-256-GCM encrypted (`VIDYASPHERE-ENC-V1`) and committed to the storage repository (`chat/<channel>/*.enc.txt`, `audit/*.enc.txt`), tracked in `chat_archives` / `audit_archives`, and purged from D1.
   * **Archived Attachment Continuity:** `chat_attachment_index` preserves attachment metadata, keys, and Release asset URLs after chat message rows move to `chat_archives`.
3. **15-Minute Cron (`*/15 * * * *`) & Idle Reset:**
   * Purges expired `sessions`, `rate_limits`, and 30-day `announcements`.
   * Runs `migratePendingStorageToGitHub` + `archiveChatAndAuditToGitHub`.
   * Closes idle WebSocket state via `resetIdleSockets()` when Worker activity has been idle `>= 15` minutes.
4. **UI Branding Isolation:**
   * Public, student, and teacher UI surfaces display **VidyaSphere Cloud** and never expose internal terms (`AES`, `GitHub`, `Decrypting`, `Encrypting`).
5. **Local Dev Fallback:**
   * Without `GITHUB_PAT` (e.g. `node dev.js` or `node test.js`), items safely stay in D1 (`d1_pending`) with zero external API calls.
