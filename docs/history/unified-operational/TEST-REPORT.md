# Verification of this operational package

## Independently executed in this environment

| Check | Result |
|---|---|
| Unmodified supplied 2.2 baseline | 68 collected, 63 passed, 5 PostgreSQL-only skipped |
| Modified package | 79 collected, 74 passed, 5 PostgreSQL-only skipped |
| New tests | 11 passed (see `tests/test_final_operational.py`) |
| Python source compilation | Passed |
| JavaScript ES module syntax | Passed |
| Real PostgreSQL | Not available in this environment; no independent new PostgreSQL or concurrency pass claimed |
| Chromium production-CSP smoke | Attempted; browser policy returned `ERR_BLOCKED_BY_ADMINISTRATOR` before navigation. New UI interactions require browser acceptance. |

The new tests cover shift completion/cancellation, selected operator notices and dual-role gating, handover suggestion provenance, amendment history and authorization, site-aware receiving acknowledgements, workflow template validation/authorization and runtime branches, structured request fields, XLSX import and PDF preview. All data and identities in these tests are temporary fixtures. They are not production seeds.

The supplied 2.2 reports recorded 68/68 on real PostgreSQL 16 and 11 browser checks. Those reports and logs are retained under `history/upstream-2.2/`. They apply to the supplied upstream ZIP, not to these modifications. The raw local results and blocked browser attempt are adjacent to this file. No dependency vulnerability scan, live infrastructure check, production load test or employee acceptance has been completed.

**Release disposition: isolated staging only.** See `OPERATIONAL-RELEASE.md` for remaining requirements, design decisions and acceptance gates.
