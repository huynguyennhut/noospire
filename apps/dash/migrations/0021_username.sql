-- 0021: optional sign-in name for the tenant dash (e.g. "empire"); the admin plane still requires the email.
ALTER TABLE users ADD COLUMN username TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username ON users(username) WHERE username IS NOT NULL;
