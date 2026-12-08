-- S1 identity (owner: identity). Additive to 0005_platform_foundation.sql.

-- Email verification is required only for accounts that registered themselves (self-serve signup).
-- Accounts created by invite (the invite link proves the mailbox), OAuth with a provider-verified
-- email, operator bootstrap scripts and fixtures are not gated. The org-write gate is:
--   email_verify_required = 1 AND email_verified_at IS NULL  →  403 email_unverified
ALTER TABLE users ADD COLUMN email_verify_required INTEGER NOT NULL DEFAULT 0;

-- Admin TOTP: a pending secret during (re-)enrolment, and the last accepted 30 s step
-- (replay guard: a code for a step ≤ totp_last_step is refused).
ALTER TABLE platform_admins ADD COLUMN totp_pending_enc TEXT;
ALTER TABLE platform_admins ADD COLUMN totp_last_step INTEGER;

CREATE INDEX idx_mail_outbox_status ON mail_outbox(status, created_at);
CREATE INDEX idx_webauthn_challenge ON webauthn_challenges(challenge, purpose);
CREATE INDEX idx_auth_tokens_created ON auth_tokens(user_id, purpose, created_at);
