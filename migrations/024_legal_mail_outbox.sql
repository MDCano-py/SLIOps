-- Durable, encrypted-at-rest delivery for legal signing invitations and verification messages.
-- Separate from the user-visible evidence trail. Encryption keys are not stored in PostgreSQL.
CREATE TABLE IF NOT EXISTS wos_legal_mail_outbox (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
 envelope_id UUID NOT NULL REFERENCES wos_legal_envelopes(id),
 message_type TEXT NOT NULL CHECK(message_type IN ('invitation','otp')),
 encrypted_message TEXT NOT NULL,
 expires_at TIMESTAMPTZ,
 attempts INTEGER NOT NULL DEFAULT 0,
 status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','sent','failed','expired')),
 next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
 created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
 sent_at TIMESTAMPTZ,
 last_error_code TEXT
);
CREATE INDEX IF NOT EXISTS idx_wos_legal_outbox_pending
  ON wos_legal_mail_outbox(next_attempt_at,created_at)
  WHERE status='pending';
-- Worker uses row locks/SKIP LOCKED; this is at-least-once delivery.
