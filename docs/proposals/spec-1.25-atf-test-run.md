# Proposed SPEC 1.25: `atf_test_run` (run one ATF test)

Status: **approved by the owner 2026-11-30** with tier `atf` only and cleanup in `atf_run_results` plus the sweep; applied to SPEC.md as 1.25. The owner asked whether deleting the suite deletes the runs: it doesn't (PDI read 2026-11-30: `sys_atf_test_suite_result.test_suite` has no cascade rule, link rows cascade-delete, test results keep the test and its name). Milestone M27 in PLAN.md. The direction (a temporary suite in a scratch update set, cleaned up after the run) was approved at Q2 (2026-11-21); this is the detailed change.

## Why

The CI/CD API runs suites only (SPEC §11.4 item 4). Today the assistant has to create a suite, link the test, run it, and leave the suite behind. `atf_test_run` does that in one call and cleans up, without touching the user's own update set.

## Proposed changes

### §11.4 item 4 (replaces the "planned for v1.1" text) and §11.6 (new row; ATF 19 → 20)

`atf_test_run` · inputs `testId`, `browserName?`, `browserVersion?`, `osName?`, `osVersion?`, `runInCloud?`, `performanceRun?`, `skipRunnerCheck?` · tier **`atf`** · tables `sys_atf_test_suite`, `sys_atf_test_suite_test`, `sys_update_set`, SN-CICD `POST /api/sn_cicd/testsuite/run`.

1. **Checks first (read-only):** the test exists and is active; the same runner check as `atf_suite_run` (a test with UI steps needs a fresh scheduled or cloud runner, else `ATF_RUNNER_MISSING`); steps that run script need `elevated` too (as for authoring, §6.1).
2. **Scratch update set:** switchboard uses its own in-progress update set named `[switchboard-tmp] ATF runs` (created on first use, then reused; never committed). It makes that set current, creates the suite and the link, then **switches back to the user's previous set** in the same call. The user's update set never records the temporary records, and the call does not need a non-default current set (§8.13 item 1 doesn't apply). If switching back fails, the call returns an error naming both sets.
3. **Temporary suite:** named `[switchboard-tmp] <test name>` (cut to fit the field), description `Created by switchboard atf_test_run; safe to delete.`, one link to the test. Then the run starts like `atf_suite_run` (no retry). The result is `{ progressId, status, tempSuite: { sysId, name }, cleanup: "after_results" }`.
4. **Cleanup** (delete the link, then the suite, through the scratch set; run results are kept):
   - in **`atf_run_results`**, when the result's suite is a switchboard temporary suite, the run has finished, and the instance allows it (`atf` on, not read-only, not a production instance). The result says `tempSuiteCleanup: deleted | left | failed` with a reason. It stays a read tool otherwise.
   - at the start of each **`atf_test_run`** (a sweep): finished temporary suites from earlier runs, up to 10 per call. This catches runs whose results were never read, server restarts, and production instances (where `atf_test_run` itself already needs confirmation, so the sweep is covered by it).
   - Only suites with both the name prefix and the description marker are ever deleted, and never one with a run still pending or running.
5. **[verify on a PDI]** before code relies on it: deleting a suite keeps its `sys_atf_test_suite_result` and `sys_atf_test_result` rows (the reference cascade rule on `sys_atf_test_suite_result.test_suite`), and what happens to the suite link. If deleting the suite would delete the results, cleanup removes only the link and leaves the (inactive) suite in the scratch set, and this proposal comes back to the owner.

### §8.15 count

116 → **117** (ATF 20). Still ≤ 120.

### §7.7

No new error codes. `ATF_RUNNER_MISSING`, `DEFAULT_UPDATE_SET` (not raised by this tool) and `TIMEOUT_UNKNOWN_OUTCOME` (the run POST) apply as for `atf_suite_run`.

## Choices for the owner (recommendation first)

1. **Tier:** `atf` only (recommended). The update-set switch is internal and always switched back, and `atf` already allows creating suites. The alternative is `atf` + `write`, since §8.13 item 2 treats making a set current as a `write` action.
2. **Cleanup in `atf_run_results`:** yes, as above (recommended; it's the approved direction). The alternative is cleanup only by the sweep in the next `atf_test_run`, so `atf_run_results` never writes.

## Security

- No new endpoint; the same SN-CICD call as `atf_suite_run`.
- Deletes are limited to records switchboard marked as its own and that aren't running.
- Off unless the `atf` tier is on. Production instances follow §5.2 (tier allowed, `--allow-production-elevated`, confirmation).

## PDI check (M27)

Run one demo-style server test alone; read the results; confirm the suite and link are gone, the results remain, the user's current update set is unchanged and recorded nothing, and the scratch set holds only switchboard's own records. Test records use the `[switchboard-verify]` prefix and are cleaned up.
