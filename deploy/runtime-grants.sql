-- Run ONLY against an isolated sliops_v2_staging* database, as schema owner.
-- psql -X --set=ON_ERROR_STOP=1 --set=expected_database=sliops_v2_staging \
--     --set=runtime_role=sliops_app "$SCHEMA_OWNER_DSN" -f deploy/runtime-grants.sql
\set ON_ERROR_STOP on
SELECT current_database() = :'expected_database'
    AND current_database() ~ '^sliops_v2_staging(_[a-zA-Z0-9]+)?$'
    AND current_user <> :'runtime_role'
    AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'runtime_role'
        AND NOT rolsuper AND NOT rolcreaterole AND NOT rolcreatedb AND NOT rolbypassrls AND NOT rolreplication)
    AS isolated_ok \gset
\if :isolated_ok
\else
    \echo Refusing grant changes: incorrect staging database or unsuitable runtime role
    \quit 3
\endif
BEGIN;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT CONNECT ON DATABASE :"expected_database" TO :"runtime_role";
GRANT USAGE ON SCHEMA public TO :"runtime_role";
GRANT SELECT, INSERT, UPDATE ON users, locations, records, notices, notifications,
    outbox, idempotency, signature_templates, form_schemas, external_invitations, external_deliveries TO :"runtime_role";
GRANT SELECT, INSERT, UPDATE, DELETE ON record_assignees, shift_assignments,
    vendor_sections, document_signers TO :"runtime_role";
GRANT SELECT, INSERT ON revisions, audit, events, exports, export_outcomes,
    sop_ack, handover_ack, event_receipts, mx_runs, mx_entities, external_evidence, mx_sync_status,
    bc_observations, migration_batches, migration_rows TO :"runtime_role";
GRANT SELECT ON schema_migrations TO :"runtime_role";
-- Effective permissions, including inherited grants, must not allow history mutation.
SELECT NOT has_schema_privilege(:'runtime_role', 'public', 'CREATE')
    AND NOT EXISTS (SELECT 1 FROM unnest(ARRAY['revisions','audit','events','exports',
        'export_outcomes','sop_ack','handover_ack','event_receipts','mx_runs','mx_entities',
        'external_evidence','mx_sync_status','bc_observations','migration_batches','migration_rows','schema_migrations']) AS t(name)
        WHERE has_table_privilege(:'runtime_role', 'public.' || t.name, 'UPDATE,DELETE,TRUNCATE'))
    AS permissions_ok \gset
\if :permissions_ok
    COMMIT;
\else
    ROLLBACK;
    \echo Refusing grants: runtime role has unsafe effective permissions
    \quit 4
\endif
