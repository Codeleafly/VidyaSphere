-- Migration 004: Phase 7.1 Chunked 25MB Chat Attachments + Encrypted GitHub Repo Archives
-- Safe additive tables & indexes for Cloudflare D1 / SQLite

CREATE TABLE IF NOT EXISTS message_attachment_chunks (
    message_id TEXT NOT NULL,
    chunk_index INTEGER NOT NULL DEFAULT 0,
    chunk_data BLOB NOT NULL,
    PRIMARY KEY (message_id, chunk_index),
    FOREIGN KEY (message_id) REFERENCES messages(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS chat_archives (
    id TEXT PRIMARY KEY,
    channel TEXT NOT NULL,
    archive_date TEXT NOT NULL,
    repo_path TEXT NOT NULL,
    github_sha TEXT,
    raw_url TEXT NOT NULL,
    enc_key TEXT NOT NULL,
    enc_iv TEXT NOT NULL,
    message_count INTEGER NOT NULL DEFAULT 0,
    first_msg_at TEXT,
    last_msg_at TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS audit_archives (
    id TEXT PRIMARY KEY,
    archive_date TEXT NOT NULL,
    repo_path TEXT NOT NULL,
    github_sha TEXT,
    raw_url TEXT NOT NULL,
    enc_key TEXT NOT NULL,
    enc_iv TEXT NOT NULL,
    log_count INTEGER NOT NULL DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_chat_archives_channel ON chat_archives(channel, last_msg_at DESC);
