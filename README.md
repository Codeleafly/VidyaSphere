# 🎓 VidyaSphere — Supreme Knowledge Edge Ecosystem

> **Vidya** (*Supreme Knowledge*) + **Sphere** (*Global Edge Ecosystem*)  
> A high-speed, distraction-free digital ecosystem for school administration, academic notes, teacher studio workflows, student democracy, and realtime collaboration.

[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-F38020?logo=cloudflare&logoColor=white)](https://workers.cloudflare.com/)
[![Cloudflare D1](https://img.shields.io/badge/Database-Cloudflare_D1_(SQLite)-blue)](https://developers.cloudflare.com/d1/)
[![Zero Dependencies](https://img.shields.io/badge/Runtime_npm-0_Packages-brightgreen)](#-zero-npm-architecture)
[![Mobile Data Optimized](https://img.shields.io/badge/Termux_Ready-100%25-blueviolet)](#-quick-start--development)

---

## 🌟 Key Features

1. **🏫 Instant Onboarding, Role Hierarchy & Notice Board**
   - Direct registration with user-selected password for Students and Teachers (Subject Teacher / Class Teacher) — zero activation or staff codes.
   - 1-click approval queue for School Admins and scoped Class Teachers.
   - Lead Root Admin (`@admin`) hierarchy with immunity against secondary admin privilege escalations.
   - Official School Notice Board with priority badges (*Urgent*, *Exam*, *Holiday*, *General*) and automatic 30-day expiry.

2. **📚 Standard-Scoped Study Notes Library (VidyaSphere Cloud)**
   - **Standard-Scoped Visibility:** Students access notes for their own standard/class, Teachers access their assigned classes, and Admins view all classes.
   - **Zero-Expiry Academic Retention:** Direct PDF/image uploads (up to **25MB**) remain active for the **full academic year** with no auto-expiry.
   - **Daily Quotas & Verification:** Students get **10 direct uploads/day**, Teachers get **20 direct uploads/day** with automatic **Teacher Verified** badge, and Admins have unlimited uploads — plus unlimited permanent Google Drive links for everyone.
   - **2-Stage Storage Pipeline:** Notes are gzip-compressed (`CompressionStream('gzip')`), staged in 60KB D1 chunks (`d1_pending`), and migrated via 15-minute Cron (`*/15 * * * *`) as unencrypted `.gz` assets into 7-day rolling VidyaSphere Cloud (GitHub Releases) vaults.

3. **📅 Board Exam Timetables & Class Unit Tests**
   - Admin-managed official board/school exam timetables with live countdowns and optional notice broadcasts.
   - Scoped Class Teacher unit/class test scheduling and editing.

4. **🗳️ Duplicate-Proof School Polls & Elections**
   - Student democracy ledger backed by `UNIQUE(poll_id, user_id)` database constraints to prevent multi-voting.
   - Live percentage bars, early closing, and creator/admin moderation.

5. **❓ Academic Q&A Discussion Forum**
   - Peer-to-peer homework help with **Accepted Solution** marking, **Faculty Endorsed** badges, full-text search, and moderation.

6. **💬 Permanent Realtime Chat, DMs & Study Groups**
   - Built on Cloudflare `WebSocketPair` with incremental polling fallback, quote replies, emoji reactions, pinning, and message search.
   - **Permanent Chat History:** No 7-day message deletion. Messages and audit logs stage briefly in D1 and are archived as encrypted `.enc.txt` files (`VIDYASPHERE-ENC-V1`) inside the storage repository (`chat/` and `audit/`), while `chat_attachment_index` preserves archived attachment downloads permanently.
   - **Encrypted 25MB Chat Attachments & New-Tab Preview:** Compressed (`gzip`) and encrypted in-browser (`AES-256-GCM`) -> staged in 60KB D1 chunks (`d1_pending`) -> migrated to 7-day rolling Releases (`chat_<id>.enc`). Supported attachments (images, PDFs, text/JSON/CSV/Markdown) offer in-memory **Preview** (new tab or inline fallback modal) alongside **Get** download.
   - **Consent-First Privacy:** Strict 1-on-1 DM approval, Teacher DM privacy toggle, and private study group membership.

7. **🔔 Realtime Notification Engine & Center**
   - **Zero-Write Aggregated Feed:** `GET /api/notifications/feed` aggregates class-scoped and role-scoped updates across notices, exams/unit tests, homework, lessons, quizzes, notes, Q&A answers, and chat messages (with `?since=` incremental sync).
   - **Live WebSocket & Browser Alerts:** Routes broadcast instant `notification` events over `WebSocketPair` (shared socket on `chat.html`, visibility-gated socket + 55s fallback polling on other portals), powering the **Notification Bell**, **Notification Center Drawer**, **Enable Live Alerts** browser permission prompt, and toast/chime alerts across Student, Teacher Studio, and Admin portals.

8. **🧑‍🏫 Teacher Studio (`/teacher/index.html`) & Next-Era Mobile-First Material You UI**
   - Mobile-first Material You (M3) + frosted-glass interface across all 17 HTML pages with `viewport-fit=cover`, safe-area bottom nav/sheets (`.vs-safe-pb`, `.vs-bottom-nav`, `.vs-safe-sheet-pb`), bottom-sheet modals, skeleton loaders, dynamic accent themes, and **zero external font CDNs** (native system fonts only).
   - **Non-Download Note Preview:** Study notes default to `inline` disposition for instant **Preview** in a new tab (`?download=1` for explicit **Download**).
   - Chapter lessons (click-to-load YouTube Unlisted embeds & Drive PDFs), 5-minute auto-graded MCQ quizzes (anti-cheat answer stripping), daily homework feed, Class Teacher approvals, and unit tests.

---

## 🏛️ Zero-NPM Architecture

VidyaSphere is engineered with **0 runtime npm packages**:
- **Backend (`worker/`)**: 100% Native Web Standards (`Request`, `Response`, `fetch`, `crypto.subtle`, `WebSocketPair`, `CompressionStream`, `DecompressionStream`).
- **Frontend (`client/`)**: Pure Vanilla HTML5, CSS3, and ES Modules (`<script type="module">`). Styling and icons are loaded strictly via direct browser CDNs (Tailwind CSS CDN and Lucide Icons CDN).
- **Zero Build Step**: No Vite, no Webpack, no `node_modules` footprint.
- **Public UI Branding**: Public, student, and teacher interfaces consistently present **VidyaSphere Cloud** without exposing internal storage or cryptography details.

---

## ⚡ Quick Start & Development

### Prerequisites
- Node.js (v18+ or v22+)
- (Optional) Wrangler CLI for Cloudflare deployments

### Run Local Development Server
```bash
# Starts native Node.js HTTP + SQLite server on port 8787
node dev.js
```
Open your browser at `http://localhost:8787` (or `http://<phone-ip>:8787` on your local network).

### Run Master Verification Suite
```bash
node test.js
```
Runs 92 automated end-to-end integration verification modules in-memory.

---

## 🚀 Cloudflare Deployment

> **Termux Note:** Prefix `wrangler` commands with `NODE_OPTIONS="--dns-result-order=ipv4first"` if DNS resolution fails on Android.

### Preview / Experimental Deployment (Default First Step)
```bash
NODE_OPTIONS="--dns-result-order=ipv4first" wrangler deploy --env preview
```

### Main Production Deployment (After Approval)
```bash
NODE_OPTIONS="--dns-result-order=ipv4first" wrangler deploy
```

### Remote D1 Schema Sync & Secrets
- Schema apply: `NODE_OPTIONS="--dns-result-order=ipv4first" wrangler d1 execute vidyasphere-db --remote --file=./schema.sql`
- Storage secret: `wrangler secret put GITHUB_PAT` (paired with `GITHUB_REPO` in `wrangler.toml`)
- Scheduled Cron (`*/15 * * * *`): runs every 15 minutes for session/notice cleanup, batch file migration, encrypted chat/audit archiving, and idle isolate socket reset.

---

## 📄 License
Academic & School Educational Use &bull; Created with pride for VidyaSphere.
