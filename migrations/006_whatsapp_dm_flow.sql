-- Migration 006: WhatsApp-Style Direct Messaging Lifecycle & Safe Table Rebuild
-- Rebuilds direct_chats to expand status CHECK constraint and add blocked_by, unverified_count, saved_at.
-- Maps legacy 'pending' -> 'unverified', 'accepted' -> 'saved', and 'rejected' -> 'blocked' (attributing blocked_by to non-requester).

PRAGMA defer_foreign_keys = ON;

CREATE TABLE IF NOT EXISTS direct_chats_new (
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

INSERT OR IGNORE INTO direct_chats_new (
    id, user1_id, user2_id, status, requested_by, blocked_by, unverified_count, saved_at, created_at, updated_at
)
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
    CASE
        WHEN status IN ('rejected', 'blocked') THEN (CASE WHEN user1_id = requested_by THEN user2_id ELSE user1_id END)
        ELSE NULL
    END,
    0,
    CASE
        WHEN status IN ('accepted', 'saved') THEN COALESCE(updated_at, created_at)
        ELSE NULL
    END,
    created_at,
    updated_at
FROM direct_chats;

DROP TABLE direct_chats;

ALTER TABLE direct_chats_new RENAME TO direct_chats;
