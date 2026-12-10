# Clean architecture

AuthBridge/approved gateway -> single browser application -> FastAPI modular core -> dedicated PostgreSQL and private S3. Every structured record is a current materialization plus append-only revision and event. A single database transaction writes record, revision, actor audit and event; assigned in-app notifications are written in the same transaction. Concurrency (2.1): rows being changed are locked with SELECT ... FOR UPDATE; cross-record invariants (schedule overlap, one handover per operator/shift, coverage per shift, location registry) take narrowly named transaction-scoped advisory locks; connections come from a pool. Relational projections (shift_assignments, record_assignees, vendor_sections, document_signers) are maintained in the same transaction with foreign keys. Notifications use a transactional outbox delivered by a separate worker. See CHANGES-2.1.md. Test SQLite uses BEGIN IMMEDIATE. Optimistic revisions reject stale client edits. No independent legacy runtimes. Standardized JSON is stored canonically as text for portability and digest stability; PostgreSQL exposes a JSONB/timestamp projection for controlled transformation, not a blanket BI permission. Typed per-domain fields and validation are in the server, not just browser forms.

Hybrid export: freeze the selected revision, validate hash and authorization, persist export record before returning generated PDF/JSON. The PDF renderer is versioned (record-v1); rendering may differ after library upgrades, so preserve signed bytes for legally relevant documents. Actual uploaded PDF objects and each executed signature revision are content-addressed in S3, protected by scanner and hash verification; signature templates are restricted to their owning user. Storage/orphan reconciliation and immutable S3 retention remain deployment work. Do not claim document execution equals certificate-based digital signatures.

AI-ready direction: current records and immutable revisions carry stable identities, source, event times, ingest/write timestamps and schema versions. A high-admin cursor feed has `(at,id)` ordering, and source records can be read via permission-scoped API. Publish only approved datasets through future integration workers; Snowflake Bronze/Silver/Gold, HiveMQ UNS and StarMap governance remain separate from operational transactions. For RAG, ingest approved SOP/note/handover text and extracted document content with access metadata and citation IDs; not unrestricted audit or signature images. For ML/NN, separate source measurements, normalized observations, features, predictions, decisions and measured outcomes; future chemical telemetry from Ignition 8.3/HiveMQ, MaintainX assets, Samsara geofences, ERP, WOS and scheduling. No live ingestion or AI inference is present. Logistics must be an independently enabled domain, not a dependency of forms or Control Room.

Authentication security: no mock identity in production. Standard AuthBridge OIDC or approved trusted gateway, enrolled user check each request, explicit roles. High admin separate. No session revocation registry yet, beyond disable/enrollment change; require Cyber validation. Production only on HTTPS behind approved perimeter. The clean app has no external vendor portal, no PLC control and no direct public S3 URLs.


## 2.2 additions (unified build)

- **Authorization** (`app/core/authorization.py`): one `can_read`/`present` policy.
  - Drafts are private.
  - Documents and vendor cases are participant-only.
  - Shift Log history is site-scoped, with a configurable continuity look-back.
  - Targeted board items are audience-only.
  - Vendor sections are redacted per contributor and stage, and tax IDs are restricted to AP.
- **Vendor concurrency:** each section has its own version. Writers serialize on the case row lock, so contributors editing different sections never conflict.
- **Notification delivery:** claim (lease) → commit → send → record. No transaction is open during network I/O, and expired leases are retried, giving at-least-once delivery.
- **Event delivery:** `/api/data/outbox` with per-consumer receipts. It cannot skip events that commit out of timestamp order. The timestamp feed `/api/data/events` is for inspection only.
- **Idempotency:** the key, route and request hash are stored together; reusing a key with different content returns 409.
- **MaintainX:** read-only snapshots (append-only) are kept separate from the approved site crosswalk. Assets inherit to a site through parent chains.
- **Schedule import:** WOS CSV, DST-safe Central time, preview fingerprint, atomic publish.
- **Integrity:** `python -m app.manage verify` re-hashes history and compares current state with the latest revision.
