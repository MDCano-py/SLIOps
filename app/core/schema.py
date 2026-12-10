"""Versioned, forward-only schema migrations.

Migration 1 is the original SLIOps 2.0 clean schema (unchanged so an existing staging
database upgrades in place). Later migrations add relational projections, the
notification outbox, idempotency keys and export outcome tracking.
"""

from __future__ import annotations

APPEND_ONLY = ("audit", "revisions", "exports", "events", "sop_ack")

V1 = """
CREATE TABLE IF NOT EXISTS users (
    email TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    roles TEXT NOT NULL,
    enabled INTEGER NOT NULL,
    theme TEXT NOT NULL DEFAULT 'light',
    subject TEXT UNIQUE
);
CREATE TABLE IF NOT EXISTS locations (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    external_ids TEXT NOT NULL,
    active INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS records (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    owner TEXT NOT NULL REFERENCES users(email),
    revision INTEGER NOT NULL,
    state TEXT NOT NULL,
    payload TEXT NOT NULL,
    audience TEXT NOT NULL,
    created TEXT NOT NULL,
    updated TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS revisions (
    id TEXT NOT NULL REFERENCES records(id),
    revision INTEGER NOT NULL,
    actor TEXT NOT NULL,
    at TEXT NOT NULL,
    snapshot TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    PRIMARY KEY(id,revision)
);
CREATE TABLE IF NOT EXISTS audit (
    id TEXT PRIMARY KEY,
    at TEXT NOT NULL,
    actor TEXT NOT NULL,
    action TEXT NOT NULL,
    target TEXT NOT NULL,
    detail TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS notices (
    id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    email TEXT NOT NULL REFERENCES users(email),
    acknowledged TEXT,
    PRIMARY KEY(id,revision,email)
);
CREATE TABLE IF NOT EXISTS notifications (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL REFERENCES users(email),
    record_id TEXT NOT NULL,
    message TEXT NOT NULL,
    created TEXT NOT NULL,
    read_at TEXT
);
CREATE TABLE IF NOT EXISTS exports (
    id TEXT PRIMARY KEY,
    record_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    actor TEXT NOT NULL,
    at TEXT NOT NULL,
    snapshot TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    renderer TEXT NOT NULL,
    format TEXT NOT NULL,
    FOREIGN KEY(record_id,revision) REFERENCES revisions(id,revision)
);
CREATE TABLE IF NOT EXISTS events (
    id TEXT PRIMARY KEY,
    at TEXT NOT NULL,
    kind TEXT NOT NULL,
    record_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    payload TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sop_ack (
    id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    email TEXT NOT NULL REFERENCES users(email),
    at TEXT NOT NULL,
    PRIMARY KEY(id,revision,email)
);
CREATE TABLE IF NOT EXISTS signature_templates (
    email TEXT PRIMARY KEY REFERENCES users(email),
    object_key TEXT NOT NULL,
    sha256 TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS records_kind ON records(kind,state);
CREATE INDEX IF NOT EXISTS audit_at ON audit(at);
CREATE INDEX IF NOT EXISTS notifications_email ON notifications(email,read_at);
CREATE INDEX IF NOT EXISTS events_at ON events(at,id)
"""

V2 = """
CREATE INDEX IF NOT EXISTS records_updated ON records(updated,id);
CREATE INDEX IF NOT EXISTS records_kind_updated ON records(kind,updated,id);
CREATE INDEX IF NOT EXISTS audit_actor ON audit(actor,at);
CREATE INDEX IF NOT EXISTS audit_action ON audit(action,at);
CREATE INDEX IF NOT EXISTS audit_target ON audit(target,at);

-- Relational projections of the current record state. Maintained in the same
-- transaction as every record write; they carry real foreign keys and make
-- scheduling, assignment and signature queries plain SQL.
CREATE TABLE IF NOT EXISTS record_assignees (
    record_id TEXT NOT NULL REFERENCES records(id),
    email TEXT NOT NULL REFERENCES users(email),
    PRIMARY KEY(record_id,email)
);
CREATE INDEX IF NOT EXISTS record_assignees_email ON record_assignees(email);
CREATE TABLE IF NOT EXISTS shift_assignments (
    shift_id TEXT NOT NULL REFERENCES records(id),
    email TEXT NOT NULL REFERENCES users(email),
    location_id TEXT NOT NULL REFERENCES locations(id),
    starts_at TEXT NOT NULL,
    ends_at TEXT NOT NULL,
    shift_type TEXT NOT NULL,
    published INTEGER NOT NULL,
    PRIMARY KEY(shift_id,email,location_id)
);
CREATE INDEX IF NOT EXISTS shift_assignments_window ON shift_assignments(published,starts_at,ends_at);
CREATE INDEX IF NOT EXISTS shift_assignments_email ON shift_assignments(email,starts_at);
CREATE TABLE IF NOT EXISTS vendor_sections (
    record_id TEXT NOT NULL REFERENCES records(id),
    idx INTEGER NOT NULL,
    label TEXT NOT NULL,
    owner TEXT NOT NULL REFERENCES users(email),
    submitted_at TEXT,
    PRIMARY KEY(record_id,idx)
);
CREATE TABLE IF NOT EXISTS document_signers (
    record_id TEXT NOT NULL REFERENCES records(id),
    idx INTEGER NOT NULL,
    email TEXT NOT NULL REFERENCES users(email),
    signed_at TEXT,
    method TEXT,
    PRIMARY KEY(record_id,idx)
);

-- Transactional notification outbox: written with the business change, delivered by the worker.
CREATE TABLE IF NOT EXISTS outbox (
    id TEXT PRIMARY KEY,
    notification_id TEXT NOT NULL REFERENCES notifications(id),
    email TEXT NOT NULL,
    channel TEXT NOT NULL,
    payload TEXT NOT NULL,
    status TEXT NOT NULL,
    attempts INTEGER NOT NULL,
    next_attempt_at TEXT NOT NULL,
    created TEXT NOT NULL,
    delivered_at TEXT,
    last_error TEXT
);
CREATE INDEX IF NOT EXISTS outbox_pending ON outbox(status,next_attempt_at);

-- Duplicate-submission protection for create/submit endpoints.
CREATE TABLE IF NOT EXISTS idempotency (
    actor TEXT NOT NULL,
    key TEXT NOT NULL,
    route TEXT NOT NULL,
    response TEXT,
    at TEXT NOT NULL,
    PRIMARY KEY(actor,key)
);

-- Outcome of every authorized export (rendered bytes hash, or the failure).
CREATE TABLE IF NOT EXISTS export_outcomes (
    export_id TEXT PRIMARY KEY,
    at TEXT NOT NULL,
    status TEXT NOT NULL,
    output_sha256 TEXT,
    bytes INTEGER,
    error TEXT
)
"""


def _run(q, script: str):
    script = "\n".join(line for line in script.splitlines() if not line.strip().startswith("--"))
    for sql in script.split(";"):
        if sql.strip():
            q.execute(sql)


def _immutable(q, tables):
    if q.sqlite:
        for table in tables:
            for op in ("UPDATE", "DELETE"):
                q.execute(
                    f"CREATE TRIGGER IF NOT EXISTS immutable_{table}_{op.lower()} BEFORE {op} ON {table} "
                    "BEGIN SELECT RAISE(ABORT,'immutable history'); END"
                )
        return
    q.execute(
        "CREATE OR REPLACE FUNCTION sliops_immutable() RETURNS trigger LANGUAGE plpgsql AS "
        "$$ BEGIN RAISE EXCEPTION 'immutable history'; END; $$"
    )
    for table in tables:
        q.execute(f"DROP TRIGGER IF EXISTS immutable_history ON {table}")
        q.execute(
            f"CREATE TRIGGER immutable_history BEFORE UPDATE OR DELETE ON {table} "
            "FOR EACH ROW EXECUTE FUNCTION sliops_immutable()"
        )


def m1(q):
    _run(q, V1)
    _immutable(q, APPEND_ONLY)
    if not q.sqlite:
        q.execute(
            "CREATE OR REPLACE VIEW record_analytics AS SELECT id,kind,title,owner,revision,state,"
            "payload::jsonb AS payload,audience::jsonb AS audience,created::timestamptz AS created,"
            "updated::timestamptz AS updated FROM records"
        )


def m2(q):
    _run(q, V2)
    cols = {c.lower() for c in _columns(q, "notifications")}
    if "dedupe_key" not in cols:
        q.execute("ALTER TABLE notifications ADD COLUMN dedupe_key TEXT")
    if "kind" not in cols:
        q.execute("ALTER TABLE notifications ADD COLUMN kind TEXT")
    q.execute("CREATE UNIQUE INDEX IF NOT EXISTS notifications_dedupe ON notifications(dedupe_key)")
    _immutable(q, ("export_outcomes",))
    # Backfill projections for any records created by the 2.0 build.
    from app.core.records import project, unpack

    for row in q.all("SELECT * FROM records"):
        project(q, unpack(row))


def _columns(q, table):
    if q.sqlite:
        return [r["name"] for r in q.all(f"PRAGMA table_info({table})")]
    return [r["column_name"] for r in q.all("SELECT column_name FROM information_schema.columns WHERE table_name=?", (table,))]


V3 = """
-- Per-consumer event receipts (from 2.0 Corrective): at-least-once delivery that cannot skip
-- events committed out of timestamp order.
CREATE TABLE IF NOT EXISTS event_receipts (
    consumer TEXT NOT NULL,
    event_id TEXT NOT NULL REFERENCES events(id),
    acknowledged_at TEXT NOT NULL,
    PRIMARY KEY(consumer,event_id)
);
-- MaintainX read-only snapshots (raw source observations, append-only).
CREATE TABLE IF NOT EXISTS mx_runs (
    id TEXT PRIMARY KEY,
    org_scope TEXT NOT NULL,
    captured_at TEXT NOT NULL,
    location_count INTEGER NOT NULL,
    asset_count INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS mx_entities (
    run_id TEXT NOT NULL REFERENCES mx_runs(id),
    kind TEXT NOT NULL,
    external_id TEXT NOT NULL,
    payload TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    PRIMARY KEY(run_id,kind,external_id)
);
CREATE INDEX IF NOT EXISTS mx_runs_latest ON mx_runs(org_scope,captured_at,id);
-- Versioned incoming-handover acknowledgements by receiving operators.
CREATE TABLE IF NOT EXISTS handover_ack (
    id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    email TEXT NOT NULL REFERENCES users(email),
    at TEXT NOT NULL,
    PRIMARY KEY(id,revision,email),
    FOREIGN KEY(id,revision) REFERENCES revisions(id,revision)
);
CREATE INDEX IF NOT EXISTS handover_ack_email ON handover_ack(email,at);
CREATE INDEX IF NOT EXISTS shift_assignments_site ON shift_assignments(email,location_id,starts_at,ends_at)
"""


def m3(q):
    _run(q, V3)
    _immutable(q, ("event_receipts", "mx_runs", "mx_entities", "handover_ack"))
    idem = {c.lower() for c in _columns(q, "idempotency")}
    if "request_hash" not in idem:  # Payload-aware idempotency.
        q.execute("ALTER TABLE idempotency ADD COLUMN request_hash TEXT")
    out = {c.lower() for c in _columns(q, "outbox")}
    if "claimed_until" not in out:  # Delivery claims let the worker send outside transactions.
        q.execute("ALTER TABLE outbox ADD COLUMN claimed_until TEXT")


V4 = """
CREATE TABLE IF NOT EXISTS form_schemas (
    id TEXT PRIMARY KEY,
    form_key TEXT NOT NULL,
    version INTEGER NOT NULL,
    status TEXT NOT NULL,
    title TEXT NOT NULL,
    definition TEXT NOT NULL,
    source_label TEXT NOT NULL,
    source_hash TEXT NOT NULL,
    approval_reference TEXT,
    created_by TEXT NOT NULL REFERENCES users(email),
    created_at TEXT NOT NULL,
    published_by TEXT,
    published_at TEXT,
    UNIQUE(form_key, version)
);
CREATE INDEX IF NOT EXISTS form_schemas_lookup ON form_schemas(form_key, status, version);
CREATE TABLE IF NOT EXISTS external_invitations (
    id TEXT PRIMARY KEY,
    document_id TEXT NOT NULL REFERENCES records(id),
    field_index INTEGER NOT NULL,
    recipient_email TEXT NOT NULL,
    recipient_name TEXT NOT NULL,
    status TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    token_expires TEXT NOT NULL,
    otp_hash TEXT,
    otp_expires TEXT,
    otp_attempts INTEGER NOT NULL,
    otp_sends INTEGER NOT NULL,
    last_otp_at TEXT,
    session_hash TEXT,
    session_expires TEXT,
    created_by TEXT NOT NULL REFERENCES users(email),
    created_at TEXT NOT NULL,
    signed_at TEXT,
    revoked_at TEXT,
    evidence_sha256 TEXT
);
CREATE INDEX IF NOT EXISTS external_invitations_document ON external_invitations(document_id, field_index);
CREATE TABLE IF NOT EXISTS external_evidence (
    id TEXT PRIMARY KEY,
    invitation_id TEXT NOT NULL,
    document_id TEXT NOT NULL,
    at TEXT NOT NULL,
    recipient_email TEXT NOT NULL,
    consent INTEGER NOT NULL,
    method TEXT NOT NULL,
    document_sha256 TEXT NOT NULL,
    field_index INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS external_deliveries (
    id TEXT PRIMARY KEY,
    invitation_id TEXT NOT NULL,
    channel TEXT NOT NULL,
    payload TEXT NOT NULL,
    status TEXT NOT NULL,
    attempts INTEGER NOT NULL,
    next_attempt_at TEXT NOT NULL,
    created TEXT NOT NULL,
    delivered_at TEXT,
    last_error TEXT,
    claimed_until TEXT
);
CREATE INDEX IF NOT EXISTS external_deliveries_pending ON external_deliveries(status, next_attempt_at)
"""


def m4(q):
    _run(q, V4)
    _immutable(q, ("external_evidence",))


V5 = """
CREATE TABLE IF NOT EXISTS mx_sync_status (
    org_scope TEXT NOT NULL,
    captured_at TEXT NOT NULL,
    run_id TEXT,
    location_count INTEGER NOT NULL,
    asset_count INTEGER NOT NULL,
    work_order_count INTEGER NOT NULL,
    status TEXT NOT NULL,
    detail TEXT NOT NULL,
    PRIMARY KEY(org_scope, captured_at)
);
CREATE INDEX IF NOT EXISTS mx_sync_status_latest ON mx_sync_status(captured_at DESC);
CREATE TABLE IF NOT EXISTS bc_observations (
    id TEXT PRIMARY KEY,
    vendor_key TEXT NOT NULL,
    company_name TEXT NOT NULL,
    status TEXT NOT NULL,
    source_ref TEXT NOT NULL,
    observed_at TEXT NOT NULL,
    evidence TEXT NOT NULL,
    actor TEXT NOT NULL,
    detail TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS bc_observations_vendor ON bc_observations(vendor_key, observed_at DESC);
CREATE TABLE IF NOT EXISTS migration_batches (
    id TEXT PRIMARY KEY,
    change_reference TEXT NOT NULL,
    mode TEXT NOT NULL,
    status TEXT NOT NULL,
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    summary TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS migration_rows (
    batch_id TEXT NOT NULL REFERENCES migration_batches(id),
    source_table TEXT NOT NULL,
    source_id TEXT NOT NULL,
    source_sha256 TEXT NOT NULL,
    disposition TEXT NOT NULL,
    native_id TEXT,
    detail TEXT NOT NULL,
    PRIMARY KEY(batch_id, source_table, source_id, source_sha256)
)
"""


def m5(q):
    _run(q, V5)
    _immutable(q, ("bc_observations", "migration_batches", "migration_rows"))


MIGRATIONS = [(1, m1), (2, m2), (3, m3), (4, m4), (5, m5)]
