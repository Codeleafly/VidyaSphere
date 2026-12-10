-- Migration 007: Reset legacy 'pending' direct_chats to WhatsApp-style 'unverified' (idempotent)
UPDATE direct_chats
SET status = 'unverified',
    blocked_by = NULL,
    unverified_count = 0,
    updated_at = COALESCE(updated_at, created_at, CURRENT_TIMESTAMP)
WHERE status = 'pending';
