-- Driver App (/driver/) sessions from a My Jobs link, with an opt-in "Remember me" (owner, 30 Dec 2026).
-- Held in D1 rather than KV so that sign-out takes effect at once on every Worker instance.
-- Only a SHA-256 hash of the session token is stored, never the token itself.
--   remember = 0: one 12-hour session, never renewed.
--   remember = 1: 30 days, renewed at most once a day while in use, never past absolute_expires_at
--                 (90 days after sign-in).
-- Older KV sessions (dps_ tokens issued before this table) keep working until their own expiry and are
-- not renewed.
CREATE TABLE IF NOT EXISTS driver_app_sessions (
  token_hash TEXT PRIMARY KEY,
  profile_key TEXT NOT NULL,
  driver_name TEXT NOT NULL,
  remember INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  renewed_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  absolute_expires_at TEXT NOT NULL,
  revoked_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_driver_app_sessions_profile ON driver_app_sessions (profile_key);

-- Driver Portal (/driver-portal/) account sessions get the same opt-in. Existing rows (remember = 0)
-- keep their current expiry and are not renewed.
ALTER TABLE driver_sessions ADD COLUMN remember INTEGER NOT NULL DEFAULT 0;
