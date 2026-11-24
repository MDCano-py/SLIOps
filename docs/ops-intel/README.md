# Additive WOS Operations Logistics slice

Runs on the provided old `SLIOps-main` base; it is **not** a replacement for the newer canonical WOS/SLIOps repository. See `CURRENT_STATE_AUDIT.md` and `CURSOR_HANDOFF.md` first.

Local (with real approved PostgreSQL/SSO env and installed npm dependencies):

```bash
npm ci
npm run ops:logic-test
npm run ops:readiness
# migration ONLY against a disposable or approved staging database:
# npm run db:migrate
npm run start:staging
```

Route: `/ops-logistics.html` behind the same WOS session. API: `/api/maintainx?path=/hub/ops-intel/...`

Read-only GET `/status`, `/sites`, `/plan?week=YYYY-MM-DD`; POST `/import/preview`; write endpoints require `ops_logistics.manage` (or admin/hub_admin). Import also requires `ops_logistics.import`. The client never sends audit actor identity; it comes from the WOS session. Writes are server-gated, not only hidden in the UI. Plan `PUT` requires expected version and does not update a published plan. Publishing requires provisioned WOS driver assignments for every scheduled delivery day, frozen with the plan; exported email and `.xlsx` read from the frozen publication record. There is no live email send.

Accepted CSV headers (case/space tolerant):

`site,customer,chemical,tank cap,current vol,avg daily,measured at,state,latitude,longitude`

Required: `site`, `chemical`, `tank cap`, `current vol`. Optional daily usage yields unknown days until empty; missing measurement time is flagged as stale. All inputs validated against units (gallons). A material production file with different headers needs explicit mapping approval before automation.

This module imports **observations, not prescriptions**. No PLC, Ignition, OPC UA, or control writes. Site and product history provenance stays with the imported snapshot.

Testing note: `node --test scripts/ops/logic.test.js` runs without DB. A real integration test requires installed dependencies, PostgreSQL staging, schema migrations, and authorized Entra/AuthBridge sessions. Node in analysis environment was v22.16.0 while the uploaded package requests Node 20.x; reconcile the actual build runtime with the canonical branch before release.
