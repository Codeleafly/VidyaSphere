-- Migration 005: Metadata Index for Archived Chat Attachments
CREATE TABLE IF NOT EXISTS chat_attachment_index (
    message_id TEXT PRIMARY KEY,
    channel TEXT NOT NULL,
    file_name TEXT NOT NULL,
    file_type TEXT NOT NULL,
    file_size INTEGER NOT NULL DEFAULT 0,
    is_encrypted INTEGER NOT NULL DEFAULT 1,
    enc_key TEXT,
    enc_iv TEXT,
    storage_state TEXT NOT NULL DEFAULT 'github_release',
    github_asset_id TEXT,
    release_asset_url TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
