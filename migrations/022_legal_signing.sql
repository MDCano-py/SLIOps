-- Self-hosted NDA/MSA signing; additive only; no demo identities, no fake contracts.
CREATE TABLE IF NOT EXISTS wos_legal_envelopes (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 source_type text NOT NULL CHECK (source_type IN ('vendor','hub','onboarding')),
 source_ref text NOT NULL, doc_type text NOT NULL CHECK (doc_type IN ('nda','msa')),
 document_version int NOT NULL DEFAULT 1 CHECK (document_version>0),
 title text NOT NULL, original_object_key text NOT NULL, original_sha256 char(64) NOT NULL,
 original_bytes integer NOT NULL CHECK (original_bytes BETWEEN 100 AND 8388608),
 status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','in_progress','completed','declined','voided')),
 created_by text NOT NULL, reviewed_by text, reviewed_at timestamptz,
 final_object_key text, final_sha256 char(64), completion_manifest jsonb,
 manifest_signature text, manifest_public_key text, completed_at timestamptz,
 void_reason text, created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE (source_type,source_ref,doc_type,document_version),
 CHECK ((status='completed') = (completed_at IS NOT NULL)),
 CHECK (status!='completed' OR (final_object_key IS NOT NULL AND final_sha256 IS NOT NULL AND completion_manifest IS NOT NULL AND manifest_signature IS NOT NULL))
);
CREATE TABLE IF NOT EXISTS wos_legal_signers (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 envelope_id uuid NOT NULL REFERENCES wos_legal_envelopes(id),
 signer_email text NOT NULL, signer_name text NOT NULL, organization text NOT NULL, capacity text NOT NULL,
 signer_kind text NOT NULL CHECK (signer_kind IN ('internal','external')),
 sequence_no integer NOT NULL,
 status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','invited','signed','declined')),
 access_token_hash char(64), token_expires_at timestamptz,
 otp_hash char(64), otp_salt text, otp_expires_at timestamptz,
 otp_issued_at timestamptz, otp_attempts int NOT NULL DEFAULT 0,
 otp_verified_at timestamptz, verified_session_hash char(64), verified_session_expires_at timestamptz,
 consent_version text, consent_at timestamptz,
 intent_at timestamptz, typed_name text, signer_ip text, signer_user_agent text,
 signed_document_sha256 char(64), signed_at timestamptz,
 UNIQUE (envelope_id,signer_email), UNIQUE (envelope_id,sequence_no),
 CHECK (status!='signed' OR (signed_at IS NOT NULL AND consent_at IS NOT NULL AND intent_at IS NOT NULL AND signed_document_sha256 IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS wos_legal_signers_token_idx ON wos_legal_signers(access_token_hash) WHERE access_token_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS wos_legal_envelopes_source_idx ON wos_legal_envelopes(source_type,source_ref,doc_type,status);
CREATE TABLE IF NOT EXISTS wos_legal_events (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), envelope_id uuid NOT NULL REFERENCES wos_legal_envelopes(id),
 seq integer NOT NULL, event_type text NOT NULL, actor_email text, occurred_at timestamptz NOT NULL,
 details jsonb NOT NULL, previous_hash char(64), event_hash char(64) NOT NULL,
 UNIQUE (envelope_id,seq)
);
-- Deletion and alteration of recorded evidence must be prevented at the DB layer.
CREATE OR REPLACE FUNCTION wos_legal_block_evidence_changes() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'Legal evidence is append-only'; END $$;
DROP TRIGGER IF EXISTS wos_legal_events_immutable ON wos_legal_events;
CREATE TRIGGER wos_legal_events_immutable BEFORE UPDATE OR DELETE ON wos_legal_events FOR EACH ROW EXECUTE FUNCTION wos_legal_block_evidence_changes();
CREATE OR REPLACE FUNCTION wos_legal_protect_final_envelope() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF OLD.status='completed' THEN RAISE EXCEPTION 'Completed envelope is immutable'; END IF;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS wos_legal_envelopes_immutable ON wos_legal_envelopes;
CREATE TRIGGER wos_legal_envelopes_immutable BEFORE UPDATE OR DELETE ON wos_legal_envelopes FOR EACH ROW EXECUTE FUNCTION wos_legal_protect_final_envelope();
CREATE OR REPLACE FUNCTION wos_legal_protect_signed_signer() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF OLD.status='signed' THEN RAISE EXCEPTION 'Signed signer evidence is immutable'; END IF;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS wos_legal_signers_immutable ON wos_legal_signers;
CREATE TRIGGER wos_legal_signers_immutable BEFORE UPDATE OR DELETE ON wos_legal_signers FOR EACH ROW EXECUTE FUNCTION wos_legal_protect_signed_signer();
