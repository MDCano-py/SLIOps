-- 028_vendor_external_submissions.sql
-- Vendor-scoped external portal drafts/submissions (pending employee review).
-- Additive. No live AWS/Appgate changes.

BEGIN;

CREATE TABLE IF NOT EXISTS vendor_external_submissions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  vendor_id UUID NOT NULL,
  contact_id UUID,
  vendor_ref TEXT NOT NULL,
  kind TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'submitted', 'imported', 'rejected')),
  idempotency_key TEXT NOT NULL UNIQUE,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  object_key TEXT,
  content_type TEXT,
  sha256 TEXT,
  bridge_envelope JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  submitted_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_vendor_external_submissions_vendor
  ON vendor_external_submissions (vendor_id, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_vendor_external_submissions_status
  ON vendor_external_submissions (status, submitted_at DESC)
  WHERE status = 'submitted';

COMMIT;
