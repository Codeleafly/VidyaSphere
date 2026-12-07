-- Migration 003: Phase 7 Zero-Bloat Encrypted Storage & GitHub Releases Batch Migration
-- Safe additive alterations for Cloudflare D1 / SQLite

ALTER TABLE notes ADD COLUMN is_encrypted INTEGER DEFAULT 0;
ALTER TABLE notes ADD COLUMN enc_key TEXT DEFAULT NULL;
ALTER TABLE notes ADD COLUMN enc_iv TEXT DEFAULT NULL;
ALTER TABLE notes ADD COLUMN storage_state TEXT NOT NULL DEFAULT 'd1_pending' CHECK(storage_state IN ('d1_pending', 'github_release', 'none'));
ALTER TABLE notes ADD COLUMN github_asset_id TEXT DEFAULT NULL;
ALTER TABLE notes ADD COLUMN release_asset_url TEXT DEFAULT NULL;
ALTER TABLE notes ADD COLUMN github_release_tag TEXT DEFAULT NULL;

ALTER TABLE messages ADD COLUMN is_encrypted INTEGER DEFAULT 0;
ALTER TABLE messages ADD COLUMN enc_key TEXT DEFAULT NULL;
ALTER TABLE messages ADD COLUMN enc_iv TEXT DEFAULT NULL;
ALTER TABLE messages ADD COLUMN storage_state TEXT NOT NULL DEFAULT 'none' CHECK(storage_state IN ('d1_pending', 'github_release', 'none'));
ALTER TABLE messages ADD COLUMN github_asset_id TEXT DEFAULT NULL;
ALTER TABLE messages ADD COLUMN release_asset_url TEXT DEFAULT NULL;
ALTER TABLE messages ADD COLUMN github_release_tag TEXT DEFAULT NULL;

UPDATE notes SET storage_state = 'none' WHERE note_type = 'drive_link';
UPDATE messages SET storage_state = 'd1_pending' WHERE has_attachment = 1 AND storage_state = 'none';

CREATE INDEX IF NOT EXISTS idx_notes_storage_pending ON notes(storage_state, is_encrypted, note_type);
CREATE INDEX IF NOT EXISTS idx_messages_storage_pending ON messages(storage_state, is_encrypted, has_attachment);
