-- Schema created by the SLIOps 2.0 Corrective build (app/db.py SCHEMA), captured for upgrade tests.
CREATE TABLE IF NOT EXISTS users (email TEXT PRIMARY KEY, name TEXT NOT NULL, roles TEXT NOT NULL, enabled INTEGER NOT NULL, theme TEXT NOT NULL DEFAULT 'light', subject TEXT UNIQUE);
CREATE TABLE IF NOT EXISTS locations (id TEXT PRIMARY KEY, name TEXT NOT NULL, external_ids TEXT NOT NULL, active INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS records (id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL, owner TEXT NOT NULL REFERENCES users(email), revision INTEGER NOT NULL, state TEXT NOT NULL, payload TEXT NOT NULL, audience TEXT NOT NULL, created TEXT NOT NULL, updated TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS revisions (id TEXT NOT NULL REFERENCES records(id), revision INTEGER NOT NULL, actor TEXT NOT NULL, at TEXT NOT NULL, snapshot TEXT NOT NULL, sha256 TEXT NOT NULL, PRIMARY KEY(id,revision));
CREATE TABLE IF NOT EXISTS audit (id TEXT PRIMARY KEY, at TEXT NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, target TEXT NOT NULL, detail TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS notices (id TEXT NOT NULL, revision INTEGER NOT NULL, email TEXT NOT NULL REFERENCES users(email), acknowledged TEXT, PRIMARY KEY(id,revision,email));
CREATE TABLE IF NOT EXISTS notifications (id TEXT PRIMARY KEY, email TEXT NOT NULL REFERENCES users(email), record_id TEXT NOT NULL, message TEXT NOT NULL, created TEXT NOT NULL, read_at TEXT);
CREATE TABLE IF NOT EXISTS exports (id TEXT PRIMARY KEY, record_id TEXT NOT NULL, revision INTEGER NOT NULL, actor TEXT NOT NULL, at TEXT NOT NULL, snapshot TEXT NOT NULL, sha256 TEXT NOT NULL, renderer TEXT NOT NULL, format TEXT NOT NULL, FOREIGN KEY(record_id,revision) REFERENCES revisions(id,revision));
CREATE TABLE IF NOT EXISTS events (id TEXT PRIMARY KEY, at TEXT NOT NULL, kind TEXT NOT NULL, record_id TEXT NOT NULL, revision INTEGER NOT NULL, payload TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sop_ack (id TEXT NOT NULL, revision INTEGER NOT NULL, email TEXT NOT NULL REFERENCES users(email), at TEXT NOT NULL, PRIMARY KEY(id,revision,email));
CREATE TABLE IF NOT EXISTS signature_templates (email TEXT PRIMARY KEY REFERENCES users(email), object_key TEXT NOT NULL, sha256 TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS event_receipts (consumer TEXT NOT NULL, event_id TEXT NOT NULL REFERENCES events(id), acknowledged_at TEXT NOT NULL, PRIMARY KEY(consumer,event_id));
CREATE TABLE IF NOT EXISTS mx_runs (id TEXT PRIMARY KEY, org_scope TEXT NOT NULL, captured_at TEXT NOT NULL, location_count INTEGER NOT NULL, asset_count INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS mx_entities (run_id TEXT NOT NULL REFERENCES mx_runs(id), kind TEXT NOT NULL, external_id TEXT NOT NULL, payload TEXT NOT NULL, sha256 TEXT NOT NULL, PRIMARY KEY(run_id,kind,external_id));
CREATE TABLE IF NOT EXISTS handover_ack (id TEXT NOT NULL, revision INTEGER NOT NULL, email TEXT NOT NULL REFERENCES users(email), at TEXT NOT NULL, PRIMARY KEY(id,revision,email), FOREIGN KEY(id,revision) REFERENCES revisions(id,revision));
CREATE TABLE IF NOT EXISTS request_keys (actor TEXT NOT NULL REFERENCES users(email), request_key TEXT NOT NULL, request_hash TEXT NOT NULL, record_id TEXT NOT NULL REFERENCES records(id), PRIMARY KEY(actor,request_key));
CREATE TABLE IF NOT EXISTS shift_assignment_locations (
 record_id TEXT NOT NULL REFERENCES records(id), email TEXT NOT NULL REFERENCES users(email), location_id TEXT NOT NULL REFERENCES locations(id), start_at TEXT NOT NULL, end_at TEXT NOT NULL,
 PRIMARY KEY(record_id,email,location_id), UNIQUE(record_id,location_id), CHECK(start_at<end_at)
);
CREATE TABLE IF NOT EXISTS record_assignees (record_id TEXT NOT NULL REFERENCES records(id), email TEXT NOT NULL REFERENCES users(email), PRIMARY KEY(record_id,email));
CREATE TABLE IF NOT EXISTS vendor_section_index (record_id TEXT NOT NULL REFERENCES records(id), section_no INTEGER NOT NULL CHECK(section_no BETWEEN 0 AND 3), owner TEXT NOT NULL REFERENCES users(email), submitted_at TEXT, PRIMARY KEY(record_id,section_no));
CREATE TABLE IF NOT EXISTS document_field_index (record_id TEXT NOT NULL REFERENCES records(id), field_no INTEGER NOT NULL, signer TEXT NOT NULL REFERENCES users(email), page INTEGER NOT NULL CHECK(page>0), signed_at TEXT, PRIMARY KEY(record_id,field_no));
CREATE INDEX IF NOT EXISTS shift_assignment_scope ON shift_assignment_locations(email,location_id,start_at,end_at);
CREATE INDEX IF NOT EXISTS record_assignees_email ON record_assignees(email,record_id);
CREATE INDEX IF NOT EXISTS records_updated ON records(updated,id);
CREATE INDEX IF NOT EXISTS records_kind_updated ON records(kind,updated,id);
CREATE INDEX IF NOT EXISTS records_kind ON records(kind,state);
CREATE INDEX IF NOT EXISTS audit_at ON audit(at);
CREATE INDEX IF NOT EXISTS notifications_email ON notifications(email,read_at);
CREATE INDEX IF NOT EXISTS events_at ON events(at,id);
