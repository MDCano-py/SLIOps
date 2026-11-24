# SLIOps / WOS — Source Audit and Onboarding Feedback
Date: 2026-11-23

## Reviewed sources

- User upload `SLIOps-main (1).zip`, extracted into `SLIOps-main/` (this base source)
- User upload `shift-log (1).html`: standalone working reference with its own `window.storage` persistence; not backed by WOS APIs
- User upload `logistics1.html`: styled logistics page markup, CSV/site summary/week-builder/map layout but **no browser script logic** in supplied file
- Onboarding email from Lance Erdmann (November 16–20) showing site/product/quantity/unit and per-day loadout totals, followed by the next-day operator and driver requirements
- GitHub repository `MDCano-py/SLIOps`, branch `control-room-phase2-secure-base`, read-only source inspection of `015_control_room.sql`, `api/lib/control-room/{routes,permissions,store-postgres}.js`, `hub-control-room.js` (GitHub source is older than latest unreleased onboarding branch).
- Prior October/November WOS Control Room, WOS-100 workflow builder, AuthBridge, NDA/MSA and Ignition Excel context.

## Core diagnosis

1. **This ZIP is stale compared with the later Control Room branch**. Its migrations end at `014_workflow_runtime_notifications.sql`; there are no `cr_*` tables, `api/lib/control-room` module, or Control Room panel in this copy. Do not use it to replace a later running deployment. It is a patch/prototype base only.
2. In the later branch, Control Room stations are intentionally **not seeded**. `015_control_room.sql` creates schema only. `getCurrentShiftContext` reports `needs_bootstrap` when there are no active `cr_stations`. A real production station/unit catalog needs administrator-controlled provisioning. An empty `cr_tasks` table by itself is not a bootstrap error.
3. The later branch's `GET /hub/control-room/current` can call `ensureActiveShift()` and create a shift on view, which is risky; change to explicit start/assign actions. It currently defaults to the first active station without user station scope. Confirm ownership and scope before live rollout.
4. Portal permissions (`redis user:{email}` records / permission catalog) and workflow assignments (`PostgreSQL user_roles`) are separate. Assigning a `manager` workflow role does not confer `admin` or `hub_admin`. UI also gates Admin nav and user settings on those explicit permissions. This plausibly explains the three managers seeing no Admin tab. Confirm via `GET /hub/rbac/users/:email/access` in this patch and `/me` under that user's session. Do not silently grant global admin to all managers.
5. The existing WOS authenticated signature path includes an acknowledgement and workflow advancement, but the uploaded `SIGNATURE_SCOPE_AND_UI_LANGUAGE.md` explicitly excludes ESIGN-grade signed document evidence. NDA/MSA legal-signature GO/NO-GO cannot be lifted by updating UI copy. Must add legal-grade signing with final immutable PDF, final document hash, signer authentication, manifest, signed UTC evidence, disclosure/consent, versioning, secure access, delivery and retention, plus counsel approval.
6. User-provided shift-log reference has the requested tabs: Shift Log, Working Board, Station Handovers, Operator Tasks, SOPs, Ops Calendar, Supervisor Dashboard. It has six configured categories: Ops Preventable; Non-Prev SD; Field Note; Customer Note; Work Order; Shift Change. Later backend's `cr_shift_logs.category` check only allows Operations/Maintenance/Safety/Process/Communication/Other; simply changing HTML option labels would 400 on POST. Need versioned categories with stable keys and migration.
7. Logistics prototype includes filtering by N100/S200/PC. The actual email also includes S300 and Media pallets. Must preserve product identity and units, **never** treat S200 as a synonym for S300 or convert tote/pallet into gallons without approved conversion settings.
8. Existing Ignition/Excel context includes tank and injection data. Instrument/operations figures belong to the site OT/historian source of truth; SLIOps should import controlled read-only observations with source timestamps and asset/site crosswalk, and never write controls.

## Changes made in this ZIP (actual source modifications)

- Add additive `migrations/020_ops_logistics.sql` with real-data-only observation history, import provenance, logistics roster, versioned/published plan, frozen publication manifest, audit log.
- Add `api/lib/ops-intel/*` API adapter under the existing `/hub` router, requiring existing authenticated actor and explicit capabilities for writes.
- Add `ops-logistics.html` and `ops-logistics.js` same-origin WOS logistics planner; links from the Operations sidebar and shares the authenticated `/me` session.
- Add RFC4180 CSV validation/preview, read-only site depletion estimates with stale-data and unknown handling, weekly stops, WOS-directory-verified driver/operator roster and read-only CR schedule when available, optimistic concurrency, publish lock, generated email and XLSX download.
- Add `GET /hub/rbac/access` and `GET /hub/rbac/users/:email/access` diagnostic endpoints: compare portal permission grants to separate workflow role assignments, without any privilege escalation. The latter is admin-protected.
- Add read-only `npm run ops:readiness` to enumerate missing Control Room schema, active stations/units and logistics tables. No seeding, no writes.
- Add `npm run ops:logic-test` with offline tests. No fake users, stations, or mock endpoints in the application itself.

## Not completed / must not be described as working

- Integration of all seven Control Room prototype tabs into current unpublished onboarding branch; this ZIP lacks that branch.
- Real station/unit bootstrap on production, role repair for the three named managers, and end-user acceptance testing.
- Handover uploaded documents in S3, authenticated acknowledgment signing, shift swap approval flow, category CRUD, SOP publishing, unified task feed and escalation.
- Production-grade legal NDA/MSA e-signature and signed PDF package.
- Live scheduled Ignition feed, actual Excel schema mapping, approved chemical truck capacity and route optimization, sender-authorized email dispatch, driver availability/vehicle constraints.
- Apache KIE deployment or automated action on physical operations.
- PostgreSQL integration tests, real browser sessions, SSM host verification, production smoke, security penetration retest and authorized release.

## Safe distinction

`ops_logistics` is an additive planning module, **not** a replacement for `cr_*`, MaintainX, or Ignition. In the latest branch Cursor must reconcile both schedule sources into the approved single workforce calendar before production.
