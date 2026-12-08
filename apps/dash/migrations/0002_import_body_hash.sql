-- Noospire Dash — idempotency body hash for imports (owner: ingest).
-- Same Idempotency-Key + same body sha256 → replay of the original import (200);
-- same key + different hash → 409. Raw bodies are never stored, only this digest.
ALTER TABLE imports ADD COLUMN body_sha256 TEXT;
