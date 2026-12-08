-- VIDYASPHERE DATABASE CLEAN RESET SCRIPT
-- Completely wipes all tables in foreign-key-safe order for a 100% fresh start

DROP TABLE IF EXISTS homework;
DROP TABLE IF EXISTS quiz_attempts;
DROP TABLE IF EXISTS quizzes;
DROP TABLE IF EXISTS lessons;
DROP TABLE IF EXISTS exams;
DROP TABLE IF EXISTS school_settings;
DROP TABLE IF EXISTS note_files;
DROP TABLE IF EXISTS note_reports;
DROP TABLE IF EXISTS notes;
DROP TABLE IF EXISTS poll_votes;
DROP TABLE IF EXISTS polls;
DROP TABLE IF EXISTS answers;
DROP TABLE IF EXISTS questions;
DROP TABLE IF EXISTS message_attachment_chunks;
DROP TABLE IF EXISTS message_attachments;
DROP TABLE IF EXISTS chat_attachment_index;
DROP TABLE IF EXISTS chat_archives;
DROP TABLE IF EXISTS audit_archives;
DROP TABLE IF EXISTS messages;
DROP TABLE IF EXISTS group_members;
DROP TABLE IF EXISTS chat_groups;
DROP TABLE IF EXISTS direct_chats;
DROP TABLE IF EXISTS sessions;
DROP TABLE IF EXISTS audit_logs;
DROP TABLE IF EXISTS rate_limits;
DROP TABLE IF EXISTS announcements;
DROP TABLE IF EXISTS profiles;
