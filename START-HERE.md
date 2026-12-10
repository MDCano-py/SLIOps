# SLIOps Next — Cursor engineering handoff

**Authority:** This is a handoff of the latest `SLIOps-Core-Requirements-Corrective.zip`, not a finished product or a new architecture. The executable application is at the repository root. The old SLIOps master is a separate, quarantined reference; it is not bundled. Do not open both repositories as a multi-root Cursor workspace.

## First session
1. Read `AGENTS.md`, `CURSOR-PROMPT.md`, `docs/handoff/PRODUCT-REQUIREMENTS.md`, `docs/handoff/ACCEPTANCE-CRITERIA.md` and `docs/handoff/RELEASE-GATE.md` in that order.
2. Follow `POWERSHELL-SETUP.md` to extract, initialize a clean private repository and open Cursor. Do not configure a remote or push until approved company tooling and secret scanning are in place.
3. Establish baseline tests with pinned dependencies on a disposable local database. Record the actual results against a commit SHA; historic reports are not current evidence. The latest supplied report is 108 passing SQLite tests / 5 PostgreSQL-only skips (113 total), not a production sign-off.
4. Work through the mandatory acceptance criteria, implement changes in this repository, and commit each coherent workstream. Start with P0 forms and external signing. Keep the application functional throughout. Do not introduce new intelligence features.
5. Prepare isolated EC2 infrastructure independently using `docs/handoff/DEPLOYMENT-BOUNDARY.md`. Do not deploy over the old environment or release to employees until all mandatory gates pass.

## Document authority and navigation
- `AGENTS.md` and `.cursor/rules/00-sliops.mdc`: persistent instructions.
- `docs/handoff/PRODUCT-REQUIREMENTS.md`: consolidated scope, including all non-negotiable core items.
- `docs/handoff/ACCEPTANCE-CRITERIA.md`: observable completion tests and release gates.
- `docs/handoff/IMPLEMENTATION-STATUS.md`: honest starting state, update with actual evidence.
- `docs/handoff/DECISION-REGISTER.md`: confirmed decisions versus proposed defaults.
- `docs/handoff/ARCHITECTURE.md`: invariant design and data boundaries.
- `docs/handoff/INTEGRATION-CONTRACTS.md`: configuration and authorized external dependencies.
- `docs/handoff/LEGACY-REFERENCE-PROTOCOL.md`: exact reference paths and safe migration protocol.
- `docs/handoff/DEPLOYMENT-BOUNDARY.md`: fresh isolated environment and rollback safeguards.
- `docs/handoff/RELEASE-GATE.md`: definition of done, sign-offs and work sequence.
- Existing `docs/CORE-REQUIREMENTS-CLOSURE.md`, `docs/SOURCE-FORM-INVENTORY.md`, `docs/DECISIONS.md`, `docs/TRACEABILITY-MATRIX.md`, `docs/STAGING-DEPLOYMENT.md` and `docs/history/` are evidence/reference. Earlier status reports are superseded by the actual source and the current handoff criteria. The existing staging checklist's disabled-safety-forms condition is for pre-pilot testing only; it is NOT a production acceptance criterion.

Treat company code and documents as confidential; use only company-approved AI tooling and privacy settings. No credential files, actual data, legacy repository or Git history are included. Real inputs are supplied through approved access, not chat or Git. No changes to live infrastructure have been performed.
