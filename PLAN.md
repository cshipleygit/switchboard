# switchboard: Implementation Plan (living document)

> **Every session:** read this file first, then CLAUDE.md, then only the SPEC.md sections your milestone cites.
> Work on **one milestone**. Before ending, update: the milestone checklist, the Status block, the PDI tables, and the Handoff notes.

## Status

|                    |                                                                                                      |
| ------------------ | ---------------------------------------------------------------------------------------------------- |
| **Current phase**  | d) Domain modules                                                                                    |
| **Next milestone** | **M16: Update sets** (alone, Opus), then M15, M17, M18 in parallel                                  |
| **Blockers**       | None. At M20: owner enables `sn_atf.runner.enabled`.                                         |
| **Spec version**   | 1.10 (2026-11-22), the M10 and M11 follow-ups applied                                                |
| **Open questions** | None. M13, M14 and M19 are merged into `main`. The M14 and M19 worktrees under `.claude/worktrees/` (and the locked leftovers) must be removed before `npm run lint` passes again |

---

## Phases and milestones

Legend: effort S ≈ under half a session, M ≈ one session, L ≈ one full, dense session (split if it overruns).
Model: **Opus 5.5 / high** for core, security, ATF and final review; **Sonnet 5.5 / medium** for routine modules, tests and docs.
"PDI check" always means the owner's PDI only, credentials from `.env` only (see CLAUDE.md).

### a) Spec

#### M0: Specification ✅

- [x] Scoping questions answered (name, priorities, HTTP in v1, per-user mode)
- [x] Official docs confirmed for all core APIs (SPEC §0)
- [x] Read-only PDI metadata probe (ATF/Flow/update set tables, ATF step inputs, plugins, roles)
- [x] SPEC.md, PLAN.md, CLAUDE.md, `.gitignore`, `.env.example` written
- Files: `SPEC.md`, `PLAN.md`, `CLAUDE.md`, `.gitignore`, `.env.example`

### b) Core build

#### M1: Repository scaffold ✅ · S · Sonnet 5.5 / medium

Goal: an empty but fully wired TypeScript project with a safe first commit.

- [x] Confirm `.gitignore` covers `.env` and `.env.*` (except `.env.example`) **before** `git init`; then `git init`; run `git check-ignore .env` (must print `.env`) _(first commit left for the owner to request, per CLAUDE.md)_
- [x] `package.json` (name `@cshipleygit/switchboard-mcp`, `type: module`, `bin`, `engines: { node: ">=22" }`, scripts: build, lint, typecheck, test, test:coverage, docs:tools)
- [x] `tsconfig.json` (strict, NodeNext, `outDir dist`), eslint flat config + typescript-eslint, prettier
- [x] vitest config with global `MockAgent` + `disableNetConnect()` setup file
- [x] `LICENSE` (MIT, © 2026 Chance Shipley), stub `README.md`, `CHANGELOG.md` (Unreleased)
- [x] `src/bin.ts` printing the version; `src/` folder skeleton per SPEC §2.2 (empty index files)
- [x] `.github/workflows/ci.yml` (lint, typecheck, test on Node 22/24 × ubuntu/windows/macos; actions pinned by SHA)
- Files: root config files, `src/bin.ts`, `test/setup.ts`, `.github/workflows/ci.yml`
- Verify: `npm run lint && npm run typecheck && npm test && npm run build` pass; `git status` shows no `.env`. No PDI check.

#### M2: Config, secrets references, logging and redaction ✅ · M · Opus 5.5 / high

Goal: SPEC §3, §12.2, §12.4.

- [x] `config/schema.ts` (zod; the full SPEC §3.2 schema; error messages with JSON paths)
- [x] `config/paths.ts` (OS config dirs), `config/load.ts` (file mode, env mode, `--env-file` via Node's loader, `SWITCHBOARD_READ_ONLY`)
- [x] `config/secrets.ts` (`env:` / `keychain:` refs; reject inline secrets → `CONFIG_INLINE_SECRET`)
- [x] `logging/logger.ts` (JSON lines → stderr, levels, optional 0600 file), `logging/redact.ts` (key-based + known-secret-value scrubbing)
- [x] Unit tests: schema accept/reject matrix, env mode defaults (environment defaults to production), redaction (100% coverage)
- Files: `src/config/*`, `src/logging/*`, `test/unit/config/*`, `test/unit/logging/*`
- Verify: tests pass; a test asserts that a known secret value never appears in any log output.

#### M3: Input validation ✅ · M · Opus 5.5 / high

Goal: SPEC §10 plus the upload path containment from §12.3.

- [x] `validation/identifiers.ts` (table, field, dot-walk, sys_id, number, alias, text)
- [x] `validation/encoded-query.ts` (tokeniser, operator allow-list, `javascript:` allow-list, free-text escaping)
- [x] `validation/fields.ts` (field maps, size caps, system-field rules from §6.4)
- [x] `validation/paths.ts` (realpath containment in `uploads.allowedDirs`)
- [x] Exhaustive tests including bypass attempts (100% coverage)
- Files: `src/validation/*`, `test/unit/validation/*`
- Verify: tests pass. PDI check (read-only, optional): confirm caret behaviour in values (SPEC §10.2.3) and that each allow-listed `gs.*` helper works in a `sys_user` query; record in Platform facts.

#### M4: ServiceNow HTTP client and Basic auth ✅ · L · Opus 5.5 / high

Goal: SPEC §7 and the `basic` mode of §4.

- [x] `sn/urls.ts` (fixed templates, origin and prefix assertion), `sn/client.ts` (undici, timeouts, no redirects, JSON/non-JSON detection)
- [x] `sn/retry.ts` (GET-only retry policy; POST/PATCH/DELETE rules; `TIMEOUT_UNKNOWN_OUTCOME`)
- [x] `sn/errors.ts` (SPEC §7.7 mapping), `sn/shape.ts` (display-value compaction, truncation, size cap), `sn/paging.ts`
- [x] `sn/choices.ts` and `sn/references.ts` (caches, label → value, reference resolution)
- [x] `auth/provider.ts`, `auth/basic.ts`
- [x] `scripts/pdi-smoke.ts`: a read-only, PDI-host-locked smoke check through the new client (`sys_user` me + roles)
- Files: `src/sn/*`, `src/auth/provider.ts`, `src/auth/basic.ts`, `scripts/pdi-smoke.ts`, tests
- Verify: unit tests with MockAgent; **PDI check:** `pdi-smoke` succeeds read-only. Record `instance_check` prerequisites (the `gs.getUserID()` constant query) in Platform facts.

#### M5: OAuth password and client-credentials grants, token cache, keychain ✅ · M · Opus 5.5 / high

Goal: SPEC §4.1–4.2 (non-interactive OAuth).

- [x] Confirm `@napi-rs/keyring` is maintained, MIT-compatible and prebuilt for win/mac/linux; add it as an **optionalDependency** (decision already made, SPEC §2.1). 2.1.2: MIT, published 2026-10-19, no runtime deps, prebuilds for win32 x64/ia32/arm64, darwin x64/arm64, linux x64/arm64 (gnu+musl), arm, riscv64, freebsd. Local Windows round trip OK (synthetic value, deleted)
- [x] `auth/oauth-password.ts`, `auth/oauth-client-credentials.ts`, `auth/token-cache.ts` (single-flight refresh), `auth/keychain.ts` + `auth/file-store.ts` with `credentialStore` = auto | keychain | file (SPEC §4.2). Plus `oauth-token.ts` (token endpoint), `oauth-common.ts`, `credential-store.ts` (selector), `accounts.ts`
- [x] Owner setup checklist (in Handoff notes): OAuth application registry entry on the PDI; client-credentials property (**verified**: absent on the PDI, must be created); put `SN_CLIENT_ID`/`SN_CLIENT_SECRET` in `.env`
- [x] **PDI check:** `npm run pdi:smoke -- --mode oauth_password` and `npm run pdi:smoke -- --mode oauth_client_credentials` both pass (2026-11-22), after the owner added the `useraccount` auth scope to the OAuth entity
- Files: `src/auth/*`, tests
- Verify: unit tests (expiry, 401 → one refresh, concurrent refresh); **PDI check:** both grants obtain a token and call `sys_user` me (read-only).

#### M6: Per-user OAuth (authorization code + PKCE) ✅ · M · Opus 5.5 / high

Goal: SPEC §4.3–4.4.

- [x] `auth/oauth-user-pkce.ts` (verifier/challenge, state, loopback listener, exchange, storage; plus the `oauth_user` provider and `logout` with revocation)
- [x] `cli/login.ts`, `cli/logout.ts` (commander wiring in `cli/main.ts`; helpers `cli/instance.ts`, `cli/io.ts`, `cli/browser.ts`)
- [x] PKCE/public-client options **verified** on the PDI (read-only `sys_dictionary`/`sys_documentation`/`sys_properties`, see Platform facts); revocation endpoint confirmed in the docs
- [x] Owner setup: Public Client OAuth entity `switchboard-cli`, redirect `http://127.0.0.1:8766/callback`, `useraccount` scope; `SN_PKCE_CLIENT_ID` in `.env`
- [x] **PDI check passed (2026-11-22):** owner signed in with `switchboard login pdi` (shown as `cshipley`); server-side refresh + `sys_user` me OK; `logout pdi` revoked the refresh token (confirmed in `oauth_credential`)
- Files: `src/auth/oauth-user-pkce.ts`, `src/cli/{main,login,logout,instance,io,browser}.ts`, `src/bin.ts`, tests
- Verify: unit tests (state mismatch, timeout, code exchange); **PDI check:** the owner runs `switchboard login pdi` in their own browser (Claude never types the password), then a read-only `sys_user` me call shows the owner's identity.
- Note for later: the least-privilege check with a second, non-admin PDI user (SPEC §15.3) runs at M26. The owner picks the user then.

#### M7: Permission engine ✅ · L · Opus 5.5 / high

Goal: SPEC §5, §6, §9.

- [x] `permissions/tiers.ts`, `permissions/production.ts` (incl. `--allow-production-elevated`)
- [x] `permissions/classifier.ts` (denylist, elevated set, ATF set, CMDB hierarchy, `sys_metadata` rule, fail-closed, cache; plus `passwordFields`)
- [x] `permissions/confirm.ts` (HMAC tokens, single use, expiry) + MRTR elicitation path (SDK v2 API read from the docs; module is SDK-independent, M8 wires it)
- [x] `permissions/profiles.ts` (groups and profiles; SPEC §9 counts asserted exactly against a SPEC §8 catalogue fixture)
- [x] **PDI check passed (read-only, 2026-11-22):** `npm run pdi:classify`, see Platform facts
- Files: `src/permissions/*`, tests (100% coverage)
- Verify: unit tests. **PDI check (read-only):** classify a sample (`incident`, `cmdb_ci_server`, `cmdb_rel_ci`, `sys_script_include`, `sys_atf_step`, `sys_properties`, `sys_ui_policy`, a `u_`/`x_` table if present) and record in Platform facts.

#### M8: MCP server, stdio transport, tool framework, meta tools ✅ · M · Opus 5.5 / high

Goal: SPEC §2.3–2.5, §7.7 result envelope, §8.1 (and §4.5 once SPEC 1.5 is applied).

- [x] **First:** owner approved the "Proposed SPEC 1.5" draft (2026-11-22); applied to SPEC.md with the 1.5 changelog row
- [x] SPEC 1.5: `requiredRoles` on `defineTool`; startup role discovery (`server/roles.ts`, parallel, 5 s budget, fails open to unknown); role filter step (`permissions/roles.ts` + `filterTools`, used by `create-server.ts`); `roleFilter` config + `SWITCHBOARD_ROLE_FILTER`; `permissions_describe` `roles`/`missing_role`; 403 hint naming the missing roles. Unit tests with synthetic role sets (known/unknown, admin, multi-instance where one instance has the role, filled 500-row limit)
- [x] SPEC 1.5 **PDI check passed** (read-only, 2026-11-22): inherited rows are included; the marker is `inherited` (Platform facts). The `admin`-holds-every-role marker stays open for M26
- [x] Added `@modelcontextprotocol/server` 2.4.0 (pinned); supported protocol versions recorded (Platform facts)
- [x] SDK accessor for the client's declared elicitation capability found; `FormElicitation` mapped onto `inputRequired.elicit` (Decisions log)
- [x] `server/define-tool.ts`, `server/results.ts`, `server/execute.ts`, `server/create-server.ts` (registration filter, sorted order), `server/runtime.ts`, `server/roles.ts`, `server/stdio.ts`, `cli/serve.ts`
- [x] Tools: `instance_list`, `instance_check`, `permissions_describe`
- [x] In-process MCP client test on both eras (list and call tools; error envelope; confirmation by token and by elicitation; role filter; 403 hint)
- [x] **PDI check passed:** `instance_check` on the PDI through `dist/bin.js` (`npm run pdi:serve`)
- Files: `src/server/*`, `src/cli/serve.ts`, `src/tools/meta/*`, `src/permissions/roles.ts`, `src/sn/identity.ts`, `scripts/stdio-smoke.ts`, `scripts/pdi-serve.ts`, tests
- Verify: tests; `dist/bin.js` over stdio locally (`npm run smoke:stdio`, both eras, in place of the Inspector); **PDI check:** `instance_check` on the PDI.

#### M9: Streamable HTTP transport ✅ · M · Opus 5.5 / high

Goal: SPEC §2.4, §12.6.

- [x] `server/http.ts` via `@modelcontextprotocol/node` 2.1.2 (`createMcpHandler` + `toNodeHandler`; loopback default, bearer hash check, Host/Origin checks, size and rate limits, `--allow-remote` rules); pure guards in `server/http-guards.ts`
- [x] `cli/token.ts` (create/list/revoke; show once; store hash) + `config/write.ts` (validated atomic rewrite)
- [x] `serve --transport http` with `--host`, `--port`, `--path`, `--allow-remote`, `--tls-cert`, `--tls-key`, `--behind-proxy`
- [x] SPEC §2.1 marker checked on HTTP: 2026-07-28 and all five 2025-era versions negotiate (Platform facts)
- Files: `src/server/http.ts`, `src/server/http-guards.ts`, `src/cli/token.ts`, `src/config/write.ts`, `src/cli/serve.ts`, `src/cli/main.ts`, `scripts/http-smoke.ts`, tests
- Verify: tests (401 without token, wrong Host, disallowed Origin, oversize body; all pass); `npm run smoke:http` against `dist/bin.js` on both eras (in place of the Inspector, as in M8). No PDI check in this milestone.

### c) Generic tools

#### M10: Generic read tools ✅ · M · Sonnet 5.5 / medium

Goal: SPEC §8.2 read tools (10).

- [x] `table_query`, `table_get`, `table_aggregate`, `table_schema`, `table_find`, `choice_list`, `record_lookup`, `journal_list`, `attachment_list`, `attachment_download`
- [x] Reusable helpers for M12 (Handoff notes, "For M12"): `readJournal`, `listAttachments`, `queryRecords`, `getRecord`, `readTableSchema`, `lookupFields`, `servicesFor`
- [x] **PDI check passed (read-only, 2026-11-22):** `npm run pdi:generic`, rows 4–13 below
- Files: `src/tools/generic/*`, tests
- Verify: unit tests per tool; **PDI check:** each tool read-only; fill in the PDI table.

#### M11: Generic write tools and attachments ✅ · M · Opus 5.5 / high

Goal: SPEC §8.2 write tools (5) with table-tier enforcement.

- [x] `table_create`, `table_update`, `table_delete`, `attachment_upload`, `attachment_delete`
- [x] Update-set discipline hook for `sys_metadata` targets (stub until M16; refuses on the Default set)
- [x] **PDI check passed (writes, 2026-11-22):** `scripts/pdi-generic-write.ts`, rows 14–18 below; nothing left behind
- Files: `src/tools/generic/*`, tests
- Verify: unit tests (every tier path, denylist, password fields, confirmation); **PDI check (writes):** create/update/delete a `[switchboard-verify]` incident and an attachment, then clean up.

### d) Domain modules (in the owner's priority order: ITSM → Developer → CMDB)

#### M12: Incident and problem ✅  · M · Sonnet 5.5 / medium

- [x] SPEC §8.3 (6 tools) and §8.4 (5 tools); shared task-table helpers in `src/tools/itsm/` (ids by number, reference/choice resolution, field body, POST/PATCH, shared search query)
- [x] **PDI check run (2026-11-22):** `npm run pdi:itsm -- --writes`; test incident and problem created, noted, updated, resolved and deleted (0 `[switchboard-verify]` leftovers). Link works through `incident.parent` (owner pointed at PRB0007601; SPEC 1.9 corrected §8.4)
- Files: `src/tools/incident/*`, `src/tools/problem/*`, `src/tools/itsm/*`, `scripts/pdi-itsm.ts`, tests
- Verify: unit tests; **PDI check:** read tools, plus create → note → resolve a `[switchboard-verify]` incident and link a test problem; clean up.

#### M13: Change ✅ · M · Sonnet 5.5 / medium

- [x] SPEC §8.5 (9 tools); `requiredRoles` per SPEC (read: itil/sn_change_read/change_manager; write: itil/change_manager; `change_search` uses the Table API, no roles)
- [x] **PDI check run (2026-11-22):** `npm run pdi:change [-- --writes]`; all 9 tools OK (`change_conflict_check` needs planned dates and a CI, row 37). Test change deleted, 0 leftovers
- Files: `src/tools/change/*`, `scripts/pdi-change.ts`, tests
- Verify: unit tests; **PDI check:** create a normal change, add a task, run a conflict check, read next states; list standard templates.

#### M14: Catalog, approvals, knowledge ✅ · M · Sonnet 5.5 / medium

- [x] SPEC §8.6 (7 tools), §8.7 (5 tools) including the KM API → Table fallback
- [x] Investigate the KM API's HTTP 400 on the PDI (plugin vs parameters); record it: **plugin missing** (Platform facts)
- [x] **PDI check run (2026-11-22):** `scripts/pdi-catalog.ts` (reads, then `--writes`), rows 39–50 below; nothing left behind
- Files: `src/tools/catalog/*`, `src/tools/knowledge/*`, tests
- Verify: unit tests; **PDI check:** search/get items; order a harmless demo item; read the RITM's variables; approval list; KB search/get; create/update a draft article.

#### M15: Users, groups and roles · S · Sonnet 5.5 / medium

- [ ] SPEC §8.8 (8 tools); runtime tier resolver for groups that carry roles
- Files: `src/tools/identity/*`, tests
- Verify: unit tests (W vs E resolution); **PDI check:** add/remove a test user in a role-less test group; grant/revoke a harmless role on a test user (E, confirmed).

#### M16: Update sets, CI/CD progress, update-set discipline · M · Opus 5.5 / high

- [ ] SPEC §8.10 (11 tools) and §8.13 (a shared helper used by M11, M17, M20)
- [ ] Confirm the `sys_user_preference` mechanics and the `sys_update_xml` name format on the PDI
- Files: `src/tools/updateset/*`, `src/sn/update-set-guard.ts`, tests
- Verify: unit tests; **PDI check:** create an update set, set it current, write a test script include (with M17) and confirm it landed; complete it. Retrieve/preview/commit/back-out are verified only if a second instance exists (otherwise mark "n/a – single PDI" with owner approval).

#### M17: Developer artifacts and properties · M · Sonnet 5.5 / medium

- [ ] SPEC §8.11 (7 tools); confirm each artifact type's script field names
- Files: `src/tools/dev/*`, tests
- Verify: unit tests; **PDI check:** list/get each type; create/update a `[switchboard-verify]` script include in a test update set; `script_search`; `property_get`; `property_set` on a custom test property.

#### M18: Flow Designer (read) and reporting · M · Sonnet 5.5 / medium

- [ ] SPEC §8.12 (9 tools); confirm the flow component link fields, `sys_flow_log` linkage, `sys_report` fields, PA availability
- Files: `src/tools/flow/*`, `src/tools/reporting/*`, tests
- Verify: unit tests; **PDI check:** all 9 read-only.

#### M19: CMDB ✅ · M · Sonnet 5.5 / medium

- [x] SPEC §8.9 (9 tools); confirm the IRE payload/data-source parameter and the `discovery_source` value (confirmed, see Platform facts)
- [x] Files: `src/tools/cmdb/{common,read,write,index}.ts`, `test/unit/tools/cmdb/cmdb.test.ts`, `test/helpers/cmdb.ts`, `scripts/pdi-cmdb.ts` (`npm run pdi:cmdb [-- --writes]`)
- [x] Verify: unit tests; **PDI check (run 2026-11-22, passed):** class list/describe; upsert a `[switchboard-verify]` `cmdb_ci_linux_server`, relate it, update it, delete the relation, then delete the CI via `table_delete`.

### e) ATF

#### M20: ATF authoring · L · Opus 5.5 / high

- Owner action at the start: enable `sn_atf.runner.enabled` on the PDI (ATF › Administration › Properties). Then confirm it read-only.
- [ ] SPEC §11.1–11.3 and §11.6 authoring tools (15: env check, step config list/get, test list/get/create/update, step add/update/remove/reorder, suite list/get/create/add_tests/remove_test)
- [ ] First evaluate glide_var writes via the Table API (`inputs.<element>`) against the `sys_variable_value` fallback; record the decision
- [ ] Confirm boolean and `template_value` encodings by reading existing demo steps
- Files: `src/tools/atf/*`, `src/sn/atf-inputs.ts`, tests
- Verify: unit tests (serialisation per `internal_type`, ordering, partial failure); **PDI check:** in a test update set, create a suite plus a test with Impersonate → Record Insert → Record Query steps; open it in the PDI UI (the owner looks) to confirm the inputs display correctly.

#### M21: ATF execution · M · Opus 5.5 / high

- Prerequisite: `sn_atf.runner.enabled=true` (set by the owner at M20).
- [ ] `atf_suite_run`, `atf_run_status`, `atf_run_results` (resultId ↔ suite result mapping, step-result link field)
- [ ] Complete `atf_environment_check` (agent status values)
- Files: `src/tools/atf/*`, tests
- Verify: unit tests; **PDI check:** run the M20 suite (server steps only), poll status, fetch results; then a deliberately failing variant shows the failing step.

### f) CLI

#### M22: Setup wizard, doctor, tools listing · M · Sonnet 5.5 / medium

- [ ] Confirm each client's config path/keys in its official docs (SPEC §13.1 step 4), plus VS Code Copilot's tool limit; record them
- [ ] `cli/setup/wizard.ts` + `clients/{claude-desktop,claude-code,cursor,vscode}.ts` (merge, backup, atomic write, no secrets; **ask project vs user scope every time**; VS Code/Copilot first-class)
- [ ] `cli/doctor.ts` (read-only checks incl. the Basic-auth 401 hint), `switchboard tools`, `config validate|path`
- Files: `src/cli/*`, tests (temp dirs; assert no secret strings in written files)
- Verify: unit tests; manual wizard run into a temp HOME; **PDI check:** `doctor pdi`.

### g) Docs and packaging

#### M23: Documentation · M · Sonnet 5.5 / medium

- [ ] README (SPEC §17), `docs/tools.md` generator, `SECURITY.md`, `CONTRIBUTING.md` (clean-room rule), CHANGELOG entries
- Verify: generator output matches the registered tools (113); links checked.

#### M24: Packaging and release automation · M · Sonnet 5.5 / medium

- [ ] `files` whitelist; `npm pack --dry-run` review; `server.json` (confirm the registry schema); Dockerfile (non-root); release workflow (npm provenance, GHCR, changelog)
- Verify: `npm pack` contents contain no `.env`/fixtures with real data; `docker build` and `docker run … --help` succeed locally.

### h) Final review

#### M25: Security review · M · Opus 5.5 / high

- [ ] Checklist: no `exec`/shell; every URL via `sn/urls.ts`; no redirects; GET-only retries; redaction coverage; denylist/password fields; confirmation on all ✓c tools; production rules; HTTP transport checks; upload containment; file modes; `npm audit`; dependency review; secrets grep of the repo and `npm pack` output
- Verify: findings fixed or logged with owner approval.

#### M26: Correctness and spec coverage · M · Opus 5.5 / high

- [ ] Walk SPEC §8/§11 tool by tool against the code; all 113 PDI rows verified (or approved n/a); acceptance criteria SPEC §18
- [ ] Run `scripts/pdi-verify.ts` (read-only, then `--writes`) and record the results
- [ ] Least-privilege check with a second, non-admin PDI user in per-user mode (SPEC §15.3); the owner picks the user and signs in
- Verify: the PDI table is complete; tag `v1.0.0` only with owner approval.

### Post-v1 backlog (each needs an approved SPEC change first)

#### M27: Single-test ATF runs (`atf_test_run`) · M · Opus 5.5 / high · target v1.1

Goal: run one test without the user building a suite (SPEC §11.4 item 4).

- [ ] Propose the SPEC change (tool #114) and get owner approval
- [ ] Temporary suite `[switchboard-tmp] <test>` in a scratch update set → link → run → clean up the suite and link after the run (also from `atf_run_results`); report leftovers if cleanup fails
- Verify: unit tests (cleanup on success, failure and timeout); **PDI check:** run one demo-style server test alone; confirm nothing is left behind.

#### Later ideas (not scheduled)

- v2: shared multi-user HTTP server with brokered per-user OAuth (SPEC §1.2).
- `ai` tier tools, if Now Assist becomes available to test (SPEC §6.1).

---

## Decisions log

| Date       | Decision                                                                                                                                      | Reason                                                                                                                      |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| 2026-11-21 | Project name **switchboard**; npm `@cshipleygit/switchboard-mcp`; CLI `switchboard`                                                           | Owner's choice; avoids ServiceNow trademarks ("ServiceNow", "Now")                                                          |
| 2026-11-21 | Target MCP spec **2026-07-28** with official TypeScript SDK **v2** (`@modelcontextprotocol/server`)                                           | v2 is the current stable line; v1.x is maintenance-only and won't get 2026-07-28 support                                    |
| 2026-11-21 | Streamable HTTP transport ships in v1 (localhost + bearer token)                                                                              | Owner's choice                                                                                                              |
| 2026-11-21 | Per-user mode = local authorization code + PKCE login; a shared multi-user HTTP broker is v2                                                  | Owner's choice; simpler and truly per-user                                                                                  |
| 2026-11-21 | Priority order: ITSM core → Developer tooling → CMDB → ATF                                                                                    | Owner's priorities (all four selected; ordered by dependency)                                                               |
| 2026-11-21 | No arbitrary script execution tool in v1                                                                                                      | No documented REST API for it; biggest risk surface                                                                         |
| 2026-11-21 | Generic writes use table-hierarchy classification; fail closed to `elevated`                                                                  | SPEC §6.3                                                                                                                   |
| 2026-11-21 | Tools whose tier is disabled everywhere are not registered                                                                                    | Smaller tool lists for clients; deterministic `tools/list`                                                                  |
| 2026-11-21 | ATF step inputs are written as `sys_variable_value` rows (document `sys_atf_step`); glide_var writes via the Table API to be evaluated at M20 | Confirmed storage on the PDI                                                                                                |
| 2026-11-21 | The owner's personal admin user is not used for API calls; a dedicated `switchboard` integration user is                                      | Basic auth returned 401 for the personal (Human-type) admin user although UI login worked; the dedicated user authenticates |
| 2026-11-21 | Docs cite unversioned (latest = Brazil) URLs; the PDI runs **Australia Patch 7**; the PDI is authoritative when they differ                   | `glide.war` read from the PDI                                                                                               |
| 2026-11-21 | Node `engines >=22`                                                                                                                           | Node 20 reached end of life 2026-04-30 (owner accepted the recommendation, Q1)                                              |
| 2026-11-21 | Single-test ATF runs deferred to v1.1 (M27) via a temporary suite                                                                             | Owner, Q2                                                                                                                   |
| 2026-11-21 | Default profile `standard`                                                                                                                    | About 34 tools with default read-only tiers; fits Copilot/Cursor limits (Q3)                                                |
| 2026-11-21 | No `ai` tier tools                                                                                                                            | No Now Assist available to test, on the PDI (Q4)                                                                            |
| 2026-11-21 | `credentialStore` auto/keychain/file; keychain lib as an optionalDependency                                                                   | Open-source users get the keychain; locked-down installs can force file-only (Q6)                                           |
| 2026-11-21 | Setup wizard asks project vs user scope every time; VS Code/Copilot first-class                                                               | The owner's team uses GitHub Copilot in VS Code (Q7)                                                                        |
| 2026-11-21 | Docker image on GHCR `ghcr.io/cshipleygit/switchboard`                                                                                        | Owner, Q8                                                                                                                   |
| 2026-11-21 | Support the latest two ServiceNow release families                                                                                            | Owner, Q9                                                                                                                   |
| 2026-11-21 | Plan a non-admin least-privilege check (M26)                                                                                                  | Owner, Q10                                                                                                                  |
| 2026-11-21 | TypeScript pinned to **6.0.3**, not 7.x; all devDependencies pinned exact | typescript-eslint 8.73 peers `typescript <6.1.0`; revisit when it supports 7 |
| 2026-11-21 | Runtime dep `zod` **4.6.7** (exact; imported as `zod/v4`); devDep `@vitest/coverage-v8` 5.1.1 | zod is named in SPEC §2.1; the coverage provider enforces the SPEC §15.1 gates. CI now runs `test:coverage` |
| 2026-11-21 | Config file is strict JSON (no comments or trailing commas); every object is strict (unknown keys rejected) | Catches typos and secrets in unexpected keys. SPEC §3.2's jsonc block is illustrative. Owner approved; SPEC 1.2 |
| 2026-11-21 | Auth field names: `username`, `password`, `clientId`, `clientSecret`, `redirectPort` (oauth_user, default 8766). `password`/`clientSecret` must be refs; `username`/`clientId` may be literal or ref | SPEC §3.2 only shows `basic`. Owner approved; SPEC 1.2 |
| 2026-11-21 | `defaultInstance` optional when exactly one instance exists; env-mode alias is `default` | Small configs; a fixed name in env mode. Owner approved; SPEC 1.2 |
| 2026-11-21 | `SWITCHBOARD_READ_ONLY`: unset/empty/`0`/`false`/`no`/`off` = off; any other value = on | A kill switch should fail safe. Owner approved; SPEC 1.2 |
| 2026-11-21 | Redaction is a superset of SPEC §12.2: keys match by suffix after lower-casing and removing `-`/`_` (e.g. `clientSecret`, `X-Api-Key`, `user_password`); strings also scrub `Basic/Bearer …`, `key=value` and `"key": "value"`; known secrets are scrubbed as substrings when ≥ 6 chars (whole-string match below that), plus their URL-encoded form | Exact-match only would miss secrets embedded in error text or URLs |
| 2026-11-21 | JSON parse errors report line/column only, never V8's message | V8 messages can quote the input, which may contain a secret |
| 2026-11-21 | `javascript:` detection percent-decodes until stable (not just once), applies NFKC, strips whitespace/control/format chars, then lower-cases; allow-list matches are exact per `@`-separated value part | Stricter than SPEC §10.2.4 ("decode once"); double encoding, zero-width and full-width tricks are rejected |
| 2026-11-21 | Encoded-query extras: empty segments (stray `^`) rejected; `EQ` only last; `^OR` must follow a condition; unary operators (ISEMPTY, ISNOTEMPTY, ANYTHING, EMPTYSTRING, VALCHANGES) take no value; field-comparison operators need a field name; `DYNAMIC` needs a sys_id | Fail closed on shapes the SPEC grammar doesn't define |
| 2026-11-21 | Writes refuse **every** `sys_*` field (FIELD_FORBIDDEN), except `sys_scope`/`sys_package` when the tool opts in; field names `__proto__`/`constructor`/`prototype` are rejected | Reading of SPEC §6.4 (the listed fields are examples of sys_*); prototype-pollution guard |
| 2026-11-21 | `readContainedFile` re-checks after opening: O_NOFOLLOW (POSIX), dev/inode match with the vetted file, re-resolved realpath still contained, and a read cap of max+1 bytes | Closes the swap-a-symlink race between check and open (SPEC §12.3) |
| 2026-11-21 | Upload paths must be absolute | The server's working directory is not meaningful to the user |
| 2026-11-21 | `undici` 8.13.1 moved to runtime `dependencies` | SPEC §2.1 names it as the only HTTP library |
| 2026-11-21 | `SnClient` accepts only branded `SnUrl`s from `sn/urls.ts` and re-checks the origin; path segments `''`/`.`/`..` are refused; query strings use `%20`, not `+` | Enforces SPEC §7.1 in the type system; dot segments would survive `encodeURIComponent` |
| 2026-11-21 | Client details: response cap 32 MiB (`RESULT_TOO_LARGE`); after a 401 the provider may refresh once and that retry gets a fresh attempt budget; a non-JSON or unparsable 2xx body → `SN_UNAVAILABLE` with the hibernation hint; error bodies may be non-JSON; TLS certificate errors are never retried | Gaps in SPEC §7.3/§7.7 filled conservatively |
| 2026-11-21 | Choices: no `language` filter on `sys_choice` (values de-duplicated); references: exact `=` match on the target's match fields joined with `^OR`, sys_id input passes through unchecked | Simplest reading of SPEC §7.5–7.6; revisit at M12 if the PDI shows duplicate languages |
| 2026-11-22 | M12: the `sys_choice` language question is closed: `incident.state` on the PDI has only `en` rows (6 rows, 6 distinct values), so no language filter is needed | Read-only check at M12. Revisit only if a multi-language instance appears |
| 2026-11-22 | M12: problem ↔ incident link is `incident.parent` (task.parent = the problem sys_id), not `incident.problem_id` | `problem_id` has no dictionary row on the PDI (a query on it matched all incidents). Owner supplied PRB0007601; INC0000001 has `parent` = its sys_id. SPEC 1.9 applied (owner approved) |
| 2026-11-21 | `@napi-rs/keyring` **2.1.2** as an exact-pinned optionalDependency, loaded by a dynamic import of a variable specifier plus a shape check (`AsyncEntry`) | Meets the SPEC §2.1 checks; a missing or broken native build means "no keychain", never a crash or a build error |
| 2026-11-21 | `AuthProvider.onUnauthorized(rejectedHeader?)` receives the `Authorization` value the failed request sent (SnClient passes it; never called for unauthenticated requests) | Concurrent 401s share one refresh; a late 401 for a replaced token just retries. Optional parameter, so the SPEC §4 signature still holds |
| 2026-11-21 | OAuth token requests go through `SnClient` with `authenticate: false`, marked idempotent (retried only on network errors, 429, 502–504), 64 KiB response cap. 400/401 from `oauth_token.do` → `AUTH_FAILED` marked as a rejection. Responses are checked: header-safe `access_token`, integer `expires_in` 1 s–366 d (number or digit string), `token_type` Bearer if present | SN-OAUTHPARAMS (client auth in the form body); fail closed on odd responses. The rejection body format is not documented, so only the status is used |
| 2026-11-21 | **Login latch:** once the instance rejects the password or client secret, the provider sends no more token requests until restart (`AUTH_FAILED` "will not try again") | Account lockout (SPEC §4.2, CLAUDE.md): a wrong password is sent once, not on every tool call |
| 2026-11-21 | 401-triggered refreshes at most once per 30 s per instance; proactive refresh 60 s before expiry, or halfway through lifetimes under 2 min | Bounds load when a valid token keeps getting 401 (e.g. no REST access) |
| 2026-11-21 | `oauth_password`: stored refresh token first; if rejected, delete it and use the password grant; a network/5xx failure of the refresh grant is thrown (password not tried). Stored record = JSON `{v:1, origin, clientId, username, refreshToken}`; a record for another origin/client/user is deleted, not used. Store failures log a warning and fall back to memory | Avoids sending the password when not needed; a token never crosses configurations |
| 2026-11-21 | `credentials.json` = `{version:1, entries:{<account>: <value>}}`. POSIX: dir 0700, file 0600, and a group/other-readable file is refused. Atomic temp + rename; writes serialised and re-read first. `keychain:` refs resolve from whichever store `credentialStore` selects. Keychain probe = one read of a fixed account, never a write | SPEC §4.2; fail closed the way ssh does with open key files |
| 2026-11-21 | The redactor gains `unregisterSecret`; replaced access tokens are unregistered | Otherwise the known-secret set grows with every refresh |
| 2026-11-21 | Scripts compile with `tsconfig.scripts.json` into git-ignored `build/`; `npm run pdi:smoke` = build + `node --env-file=.env`. `version.ts` finds package.json by walking up | Runs real `src` code without adding a TS runner dependency |
| 2026-11-22 | Runtime deps `commander` **15.0.0** and `open` **11.0.4** (exact). Not commander 15.1.0: published 2026-11-07, under two weeks old | Both named in SPEC §2.1/§12.1. `open` uses `execFile` (no shell); on Windows a base64 `-EncodedCommand` PowerShell `Start` with the URL single-quoted (all quote variants doubled). switchboard also hands it only URLs matching `^https://host[:port]/[A-Za-z0-9-._~%/?&=]*$`; anything else is printed for the user to open |
| 2026-11-22 | PKCE: verifier = base64url of 32 random bytes (43 chars), S256; `state` = 16 random bytes as hex | ServiceNow docs: `state` must not contain special characters; `glide.oauth.state.parameter.required` is true on the PDI |
| 2026-11-22 | Callback listener: binds `127.0.0.1` only (exclusive), answers only `GET /callback` with `Host` exactly `127.0.0.1:<port>`; 404 for other paths (the wait goes on); a missing, wrong or duplicated `state`, or an OAuth `error`, **ends** the login; fixed HTML pages (nothing echoed; CSP `default-src 'none'`, no-store, no-referrer); settles after the page is flushed; 5 min timeout; Ctrl+C aborts | Fail closed on a possibly forged callback (RFC 8252 loopback pattern) |
| 2026-11-22 | `oauth_user` stored record = `{v:1, mode:"oauth_user", origin, clientId, refreshToken}` at `<alias>:refresh`. Login requires a refresh token (`LOGIN_NO_REFRESH_TOKEN` otherwise) | Same binding rule as M5; an access-token-only login could not outlive the CLI process |
| 2026-11-22 | `oauth_user` provider: no stored token → `AUTH_REQUIRED` with no request; rejected refresh → re-read the store once (a newer login may have replaced it), else delete + `AUTH_REQUIRED`; the store is re-read whenever no token is held, so a login while the server runs needs no restart. `client_secret` is sent only when configured | SPEC §4.2; never opens a browser from a tool call |
| 2026-11-22 | `logout <alias>` deletes the alias's stored refresh token whatever the mode, and first revokes it with the documented `GET /oauth_revoke_token.do?token=…` (no auth), only on the record's own origin; `--no-revoke` skips that. A failed revocation still deletes the local copy, exit 1 | t_RevokeOAuthToken; a token never goes to another origin |
| 2026-11-22 | After login the CLI makes one read-only `sys_user` `gs.getUserID()` call and prints `user_name` (control/format chars stripped). On failure the sign-in is kept, exit 1, with the `useraccount` hint on a 403 | M6 verify step; the M5 403 lesson |
| 2026-11-22 | Until M8, `switchboard` with no command prints help (exit 1); M8 makes `serve` the default | Only `login`/`logout` exist yet |
| 2026-11-22 | Classifier order: denylist name → `sys_variable_value` (atf only with `document=sys_atf_step`, else elevated) → ATF names → elevated names/prefixes → hierarchy: **extension of any denylisted table → denied**, extension of any elevated-set table → elevated, `sys_metadata` descendant → elevated, `cmdb`/`cmdb_rel_ci` or their extensions → cmdb_write, else write. ATF membership is by name only (an extension of an ATF table falls to the `sys_metadata` rule) | SPEC §6.3 names "all extensions" only for `discovery_credentials`/`sysauto`; the PDI shows every extension of a denylisted table is credential, certificate, OAuth-secret or log data (e.g. `oauth_jwt`, `sys_auth_profile_oauth2`, `sys_ca_certificate`, `cloud_credential`, `import_log`, `var_dictionary`). `cmdb_rel_ci` is a root table on the PDI, so it is named explicitly. Owner approved; SPEC 1.4 |
| 2026-11-22 | Hierarchy lookups: `sys_db_object` `name=<t>`, fields `name,super_class.name`, one table at a time; `""` = root; a missing/non-string/invalid parent value, a cycle, more than 20 tables, an error or a missing row → `elevated` (`table_not_found` for the target itself, else `hierarchy_unknown` + the error code). Parent links cached 1 h, at most 10,000 (oldest inserted evicted), single-flight, failures not cached | Fail closed; a missing field must not read as "root" (fail open). The PDI returns `"super_class.name": ""` for roots |
| 2026-11-22 | `TableClassifier.passwordFields(table)`: `sys_dictionary` `nameIN<chain>^internal_type=password^ORinternal_type=password2` (cached 1 h); throws when it can't be read, so callers fail closed | SPEC §6.3 item 1; values confirmed on the PDI |
| 2026-11-22 | Permission failures are `SnError`s: `TIER_DISABLED` (not enabled, read-only mode, denylisted table) or `PRODUCTION_BLOCKED` (not in `allowTiers`, needs `--allow-production-elevated`), with `data: {tier, instance, reason}` and a hint naming the config key (`instances.<alias>.tiers` / `.production.allowTiers`) or, in env mode, `SWITCHBOARD_TIERS` / `SN_ENVIRONMENT` | SPEC §7.7 "names the tier and the config key that enables it" |
| 2026-11-22 | Confirmation: `confirmToken` exactly as SPEC §6.5 (8-byte big-endian ms expiry ‖ HMAC-SHA256); args binding drops `confirmToken` and `instance` and binds the **resolved** alias; expiry strictly increasing per process (two tokens for one call never collide); MAC checked before expiry. MRTR `requestState` has the same layout but a key derived as `HMAC(processKey, "switchboard elicitation state")`, so a state can never be used as a `confirmToken` (that would skip the human prompt). States are single use too. Anything but `{action:"accept", content:{confirm:true}}` → `{status:"declined", summary}` (non-error) | Domain separation; SPEC doesn't define the decline result. Owner approved; SPEC 1.4 |
| 2026-11-22 | `confirm.ts` stays SDK-independent: it returns a decision (`proceed` / `elicit` with wire `elicitation/create` form params + `requestState` / `token_required` / `declined`); switchboard verifies `requestState` itself instead of the SDK's `createRequestStateCodec` | No SDK dependency until M8; one HMAC scheme for both paths |
| 2026-11-22 | SPEC §9 `service_desk`: "(read tools only)" applies to `identity` only | The only reading that gives the SPEC's 35 tools; every §9 count then matches exactly |
| 2026-11-22 | Registration filter: a tool with a tier resolver is filtered by its lowest tier (`group_member_add` → write, `atf_test_create` → atf); `by_table` tools stay when any of write, cmdb_write, elevated, atf is active on some instance. `hidden` lists every dropped tool with `profile` or `tier` and a sentence for `permissions_describe` | SPEC §2.5 |
| 2026-11-22 | MCP SDK pinned exactly: `@modelcontextprotocol/server` **2.4.0** (dependency, Apache-2.0) and `@modelcontextprotocol/client` **2.4.0** (devDependency, for in-process tests and the stdio scripts). Both pull `@modelcontextprotocol/core` 2.4.0; zod stays 4.6.7 (deduped) | SPEC §2.1 (pin exact). 2.4.0 released 2026-10-23 |
| 2026-11-22 | Client capability accessor (SPEC §6.5): `ctx.mcpReq.envelope['io.modelcontextprotocol/clientCapabilities']` on 2026-07-28 requests, else `server.server.getClientCapabilities()` (2025-era `initialize`; deprecated in the SDK but the source of truth there). Form elicitation counts as supported when `elicitation.form` is present or `elicitation` is `{}` (no `url`-only). `FormElicitation` maps onto `inputRequired.elicit({ mode: 'form', message, requestedSchema })`; on re-entry `ctx.mcpReq.requestState()` (raw string, no SDK verify hook) and `ctx.mcpReq.inputResponses.confirm`. The legacy shim re-enters with both, so one handler path serves both eras | Read from the SDK 2.4.0 type definitions and runtime; confirmed by in-process tests on both eras |
| 2026-11-22 | Framework: `defineTool` derives annotations from the tier (R → readOnly + idempotent; writes → `destructiveHint: false` explicitly, since MCP defaults it to true; deletes and always-confirm tools → destructive), appends `CONFIRMATION_DESCRIPTION_NOTE` to destructive tools, adds a `confirmToken` input to every non-read tool (any write can need confirmation on production), and refuses at load: >400-char descriptions (note included), inputs without `.describe()`, a missing `instance` input, static-tier writes without a confirmation `summary`, `requiredRoles` on meta/generic tools. Static-tier tools are gated by the framework before the handler; `by_table` tools call `ctx.gate()` themselves | SPEC §2.5, §6.5, §8, §17 |
| 2026-11-22 | Meta tools take the shared `instance?` input (SPEC §8: on every tool): `instance_check` targets it; `instance_list` and `permissions_describe` use it as a filter (omit = all). `instance_list` also returns `url`, `production` and `default` (config only, no secrets) | SPEC §8 shared inputs; helps the model pick an instance |
| 2026-11-22 | New error codes (SPEC 1.6 §7.7): an unexpected exception in a tool → `INTERNAL_ERROR` with a "switchboard bug" hint (details only in the log); a `ConfigError` on first use of an instance (e.g. an unset `env:` variable) → `CREDENTIALS_UNRESOLVED` with `reason: CONFIG_SECRET_UNRESOLVED`. Role discovery treats `CREDENTIALS_UNRESOLVED` as `auth` | Owner approved; SPEC 1.6 |
| 2026-11-22 | The role query counts only active grants: `user=<id>^state=active` (SPEC 1.6 §4.5). PDI re-check: still 121 roles (all 122 rows are active) | Owner approved; pending or inactive grants don't give access |
| 2026-11-22 | `SnRequestOptions.retryUnauthorized: false` (new) lets role discovery skip the provider's one refresh-and-retry after a 401 | SPEC §4.5 "never retries a 401" |
| 2026-11-22 | Instance clients are built lazily on first use and the promise (including a failure) is cached; startup discovery is the first use. An instance whose credentials can't be resolved doesn't stop the server: its roles are `unknown` (`auth`) and its tool calls return the error | One broken instance must not block the others |
| 2026-11-22 | `serve` flags in M8: `--transport` (stdio only; http refused until M9), `--profile`, `--config`, `--env-file`, `--read-only` (sets `SWITCHBOARD_READ_ONLY=1`), `--allow-production-elevated`, `--log-level`. `SWITCHBOARD_ROLE_FILTER` is read in env mode only (SPEC §3.2) | SPEC §13; HTTP flags arrive with M9 |
| 2026-11-22 | The MCP Inspector was not installed; `scripts/stdio-smoke.ts` (`npm run smoke:stdio`) drives the built `dist/bin.js` over real stdio with the SDK's own client, once per era, with no network | Same check without a new download |
| 2026-11-22 | `@modelcontextprotocol/node` pinned at **2.1.2** (latest; Apache-2.0; peer `@modelcontextprotocol/server ^2.4.0`; its version line is separate from server/client). It brings `hono` and `@hono/node-server` as transitive dependencies | SPEC §2.1 names the package; pin exact |
| 2026-11-22 | HTTP serving = the SDK's `createMcpHandler(factory, { legacy: 'stateless' (default), maxRequestBodySize: 1 MiB })` wrapped by `toNodeHandler` (same 1 MiB bound for chunked bodies), on plain `node:http`/`node:https`. One factory serves both eras; no session IDs; 2025-era GET/DELETE get 405. switchboard's own guards run first (the SDK's Host/Origin guards check hostnames without the port and take hostname lists, not the exact host:port and origin list SPEC §2.4 asks for) | SPEC §2.4; SDK 2.4.0 type docs |
| 2026-11-22 | Guard order and answers: Host (403) → Origin (403) → path (404, query ignored) → bearer (401 + `WWW-Authenticate: Bearer`) → per-token rate limit (429 + `Retry-After`) → `Content-Length` > 1 MiB (413). Bodies are JSON-RPC errors with `id: null`; every rejection sets `Connection: close` (the body may be unread) and logs a warn line with `status` and `reason` only. No server instance is built for a rejected request | DNS-rebinding defence first; no JSON-RPC before auth |
| 2026-11-22 | Host check (SPEC 1.7 §2.4, `allowedHostHeaders`): the bound `host:port` (case-insensitive; IPv6 in brackets), plus on a loopback bind `localhost`, `127.0.0.1` and `[::1]` with the same port; a non-loopback bind accepts only its exact host:port. Wildcard binds (`0.0.0.0`, `::`) are refused at startup: no single Host value would match. Loopback = `localhost`, `127.0.0.0/8` or `::1` | Owner chose the loopback alias (2026-11-22): rebinding still fails (attacker names never match) and clients using `localhost` work; wildcard refusal proposed for SPEC 1.8 |
| 2026-11-22 | Tokens: `randomBytes(32)` base64url (43 chars), stored as `sha256:<hex>` in `http.tokenHashes`; verification hashes the presented token and compares with `timingSafeEqual` against every stored digest. Token id = first 12 hex characters of the hash; `token revoke <id>` takes a unique prefix of ≥ 8 hex characters. `token create` prints the token on stdout only (id and notes on stderr). The server reads hashes at startup, so a create or revoke takes effect on restart. Tokens need a config file (env mode is refused) | SPEC §2.4, §13 |
| 2026-11-22 | `config/write.ts` `updateConfigFile`: reads the raw JSON, applies the change, validates with the load schema, writes temp + rename (0644 on POSIX). The file is rewritten as 2-space JSON (custom formatting is not kept). M22's wizard can reuse it | SPEC §12.3 |
| 2026-11-22 | `http.allowedOrigins` only lets a listed Origin pass the check; there is no CORS handling (no preflight answers or `Access-Control-*` headers), so in-browser clients still can't call the server | Not in SPEC §2.4; default empty list rejects every browser origin |
| 2026-11-22 | Generic reads are **not** blocked by the denylist; the only read-side rule is password redaction: `password`/`password2` dictionary fields (`TableClassifier.passwordFields`, fails closed when the dictionary can't be read) are replaced by `[REDACTED]` in `table_query`/`table_get`, and `table_aggregate` refuses to group by or total them (`FIELD_FORBIDDEN`). A dot-walked field is redacted when its last segment is a password field of the table or one of `user_password`, `password`, `password2`, `client_secret` (the walk's target table is not looked up: best effort) | SPEC §6.3 item 1 says "always redacted in reads" and the denylist says "never writable"; `table_schema` and the classifier themselves read denylisted tables (`sys_db_object`, `sys_dictionary`) |
| 2026-11-22 | `src/sn/services.ts` `servicesFor(client)` holds one `TableClassifier` and one `ChoiceCache` per `SnClient` (WeakMap). `InstanceRuntime` is untouched, so M11 can reuse `servicesFor` for its write classification instead of editing `runtime.ts` in parallel | The classifier was to be wired into `InstanceRuntime` at M11; M10 needed it first, and M10/M11 run on separate branches |
| 2026-11-22 | `ChoiceCache` takes an optional `ancestors` lookup; `servicesFor` passes `classifier.hierarchy`. A field's choices then come from the nearest table in the class chain that defines any (`incident.priority` → `task`). Without `ancestors` the cache behaves as before | PDI: `incident.priority` has no `sys_choice` rows of its own; SPEC §7.6 says `name=<table>` only, which would return nothing |
| 2026-11-22 | `table_aggregate`: `orderBy` is `{by, desc?}` with `by` = `count`, `avg:`/`sum:`/`min:`/`max:<field>` or a groupBy field, **sorted by switchboard** (the PDI ignores `sysparm_orderby` in every form tried); `having` is ServiceNow's `aggregate^field^operator^value` (`count^*^>^10`), checked with a regex; `limit` caps groups (default and cap `maxRecords`); numeric text becomes numbers, empty text `null`; groups look like `{group: {field: value}, stats}` | PDI probe 2026-11-22; SPEC §8.2 lists `having?`/`orderBy?` without a shape |
| 2026-11-22 | `record_lookup` reads the dictionary first (`lookupFields`: has `number`? display field? else `name`) and only queries a field the table has. A sys_id input is checked with one GET and echoed. Numbers are upper-cased; matching is exact through `resolveReference` | The Table API silently ignores a query on a field that doesn't exist and returns every record, so a blind `number=…` could resolve to the wrong record; `sys_user` has no `display=true` row, so `name` is the fallback |
| 2026-11-22 | `table_query` accepts an unknown field in the query as ServiceNow does (no dictionary check); its description warns about it | Checking every query field would cost a dictionary read per call; reads are harmless, M11 writes use sys_ids. Revisit if it bites |
| 2026-11-22 | `attachment_download` also checks the encoded content against `limits.maxResultBytes` (default 256 KiB) and says which setting to raise; the default `maxBytes` is 262144 (256 KiB) since SPEC 1.10, and `maxResultBytes` is documented as the real cap | `successResult` already refuses results over `maxResultBytes`; the message is clearer. Owner chose this at SPEC 1.10 |
| 2026-11-22 | Generic writes to ATF tables (`sys_atf_*`, `atf_*_variable`, `sys_variable_value` of `sys_atf_step`) need `atf` **and** `elevated` | A generic write can't tell whether a step, step input or step config runs script (SPEC §6.1); fail closed. The ATF tools (M20) make the finer call. Stricter than the literal SPEC §6.3 item 3 (tier `atf`): SPEC follow-up in the M11 handoff note |
| 2026-11-22 | Script-length fields (100,000 chars, SPEC §10.3) are chosen by name: `script` as a whole name part (`script`, `client_script`, `script_true`, `u_script`) plus `css`, `html`, `template`, `xml`; everything else 10,000 | No extra dictionary read per write. A long value in another field is refused, never sent cut |
| 2026-11-22 | Update-set stub (M11, until M16): for any target whose hierarchy contains `sys_metadata` (an unreadable hierarchy counts as metadata), read `sys_user_preference` `user=javascript:gs.getUserID()^name=sys_update_set`; refuse with `DEFAULT_UPDATE_SET` when there is no row, more than one value, a non-sys_id value, a missing set, or `is_default` not `false`. With `updateSet.requireNonDefault: false` the write goes ahead and reports what it found (or `{sysId: null, name: null}`). No `updateSetId?` and no `sys_update_xml` check yet | Fail closed until M16 confirms the preference semantics (SPEC §8.10 marker) |
| 2026-11-22 | Generic write order: validate input → classify (denylist, tiers via `assertTiers`) → password fields → update-set stub → `ctx.gate` (confirmation) → write. `table_delete` and `attachment_upload` read the record first (`NOT_FOUND` before asking; number/name for the summary, never a password field). `attachment_delete` classifies the attachment's `table_name` (`ZZ_YY<table>` image-field rows by `<table>`; anything else that isn't a table name → `elevated`) | Refusals cost no write and come before the confirmation prompt, so nothing the user confirms then fails on a rule switchboard already knew |
| 2026-11-22 | Two codes added to `ErrorCode`: `PATH_FORBIDDEN` (any refused upload `path`, SPEC §8.2) and `DEFAULT_UPDATE_SET` (SPEC §8.13). `contentType` is a bare media type (`type/subtype`, no parameters); `fileName` has no path separators, reserved or control characters | Codes named in SPEC §8 but missing from §7.7; SPEC follow-up in the M11 handoff note |
| 2026-11-22 | Input that fails the zod schema itself (a malformed table name or sys_id) is rejected by the SDK before the handler, with the SDK's own error text, not the `VALIDATION_ERROR` envelope; `ValidationError`s raised inside handlers (queries, fields, free text) do use the envelope | Table/sys_id inputs carry a zod regex so clients see the rule in the JSON schema; the handler re-validates with `src/validation` |

---

## Platform facts verified on the PDI (non-tool)

| Fact                                                                                                                         | Verified      | Date       | Notes                                                                                                                                                                                                                                                |
| ---------------------------------------------------------------------------------------------------------------------------- | ------------- | ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PDI release                                                                                                                  | yes           | 2026-11-21 | `glide.war` = `glide-australia-02-11-2026__patch7-09-17-2026_…`                                                                                                                                                                                      |
| Basic auth with the dedicated integration user                                                                               | yes           | 2026-11-21 | Integration user: Identity type **Machine**, **Internal Integration User** checked, `admin` role; works. Personal admin user (Identity type **Human**): 401 "User is not authenticated" despite a working UI login. No auth-policy changes were made |
| ATF tables and fields (SPEC §11.1)                                                                                           | yes           | 2026-11-21 | `sys_dictionary` read; 171 tests / 1,887 steps of demo data                                                                                                                                                                                          |
| Step inputs stored in `sys_variable_value` (`document=sys_atf_step`, `document_key`, `variable`→`atf_input_variable`)        | yes           | 2026-11-21 | Sample rows read                                                                                                                                                                                                                                     |
| Input definitions for 10 common step configs                                                                                 | yes           | 2026-11-21 | SPEC §11.1 table                                                                                                                                                                                                                                     |
| `sn_atf.runner.enabled`                                                                                                      | yes (= false) | 2026-11-21 | Owner to enable before M21                                                                                                                                                                                                                           |
| `sn_atf.schedule.enabled`                                                                                                    | yes (= false) | 2026-11-21 | Not needed                                                                                                                                                                                                                                           |
| Plugins active: CI/CD REST API, ATF, Flow Engine                                                                             | yes           | 2026-11-21 | `v_plugin`                                                                                                                                                                                                                                           |
| Roles exist: `itil`, `sn_cicd.sys_ci_automation`, `atf_test_designer`, `atf_test_admin`, `knowledge_admin`, `sn_change_read` | yes           | 2026-11-21 | `sn_change_writer` not found                                                                                                                                                                                                                         |
| Scopes present: `sn_chg_rest` 26.0.0, `sn_sc`, `sn_cmdb_ws`                                                                  | yes           | 2026-11-21 |                                                                                                                                                                                                                                                      |
| Knowledge REST API (`/api/sn_km_api/knowledge/articles`) | **no: plugin missing** | 2026-11-22 | M14 investigation (read-only). Every `GET` under `/api/sn_km_api/knowledge/…` (with or without `query`, `limit`, `offset`, `fields`; also `/articles/featured`) answers **HTTP 400** `{"error":{"message":"Requested URI does not represent any resource","detail":null}}`: the path does not exist, it is not a parameter problem. Confirmed: no `sn_km_api` row in `sys_scope` (only `sn_km_center`, `sn_km_uib`, `sn_km_portal`, `sn_kmf*` …), no `sys_ws_operation` for namespace `sn_km_api`; the `Knowledge` REST definition on the instance (namespace `now`) holds only `/api/now/v1/knowledge/search/facets`. Plugins `com.glideapp.knowledge`, `com.snc.knowledge_advanced` are active, so the KM REST API plugin is a separate, uninstalled one. `mapHttpError` already reports this 400 as `SN_API_UNAVAILABLE` (SPEC §7.7). switchboard falls back to `kb_knowledge` and remembers the miss per instance for 10 minutes |
| Service Catalog REST API (`/api/sn_sc/servicecatalog/…`, M14) | yes | 2026-11-22 | `items?sysparm_text=…` works (needs no text; `sysparm_limit`/`sysparm_offset`; `X-Total-Count` present; empty result is `[]`, not an error). `items/{id}` returns `variables` (`name`, `label`, `type` int, `friendly_type`, `mandatory`, `read_only`, `active`, `choices` [{label, value, price…}], `value`, `help_text`, `max_length`, `order`; containers appear as `friendly_type` `container_start/end`). `catalogs?sysparm_limit=` lists catalogs. `order_now` (POST, body `sysparm_quantity` string, `variables`, `sysparm_requested_for`) returns `{sys_id, number, request_id, request_number, table: sc_request}` with `number` = the **REQ** number |
| Requested items, approvals, KB tables (M14) | yes | 2026-11-22 | `sc_req_item` > `task` (`state` choices come from `task`: Open 1, Work in Progress 2, Closed Complete 3, Pending -5 …); `requested_for` is a field on `sc_req_item`. Variable values: `sc_item_option_mtom` (`request_item`) → `sc_item_option` (`value`, `item_option_new`) → `item_option_new` (`name`, `question_text`, `type`, inherited from `question`); the dot-walk with `sysparm_display_value=all` works. `sysapproval_approver.state` choices: not requested, cancelled, not_entitled, requested, not_required, approved, rejected (values = label lower-cased, `_` for spaces); `source_table` is empty for rows created through the Table API. `kb_knowledge`: `workflow_state` is a `workflow` field (a draft article created by POST gets `draft`), `kb_category` references `kb_category` (`label`, `parent_id` = the KB), `text` is `translated_html`; `kb_knowledge_base.title` is the matchable name. A new article keeps `workflow_state=draft` |
| Flow tables `sys_hub_flow`, `sys_flow_context`, `sys_hub_*_instance_v2`, `sys_flow_log`                                      | yes (exist)   | 2026-11-21 | Link fields to verify at M18                                                                                                                                                                                                                         |
| Integration user's roles; `instance_check` prerequisites                                                                    | yes           | 2026-11-21 | `npm run pdi:smoke` (2 GETs via `SnClient`, ~260 ms): `sys_id=javascript:gs.getUserID()` → exactly 1 `sys_user`; `identity_type=machine`, `internal_integration_user=true`, active. `sys_user_has_role` with `role.name` → 121 roles incl. `admin`, `itil`, `sn_change_read`, `sn_change_write`, `sn_cicd.sys_ci_automation`, `sn_incident_write`, `sn_problem_write`, `user_admin`. `sysparm_fields=role.name` returns the key `role.name`. `.env` has no `SN_ENVIRONMENT`, so env mode reports `production` (safe default) |
| Boolean/`template_value` encoding in step values                                                                             | no            |            | M20                                                                                                                                                                                                                                                  |
| `sys_update_xml` name format; current-update-set preference                                                                  | no            |            | M16                                                                                                                                                                                                                                                  |
| `javascript:gs.*` helpers in the allow-list (all 44 date helpers + `getUserID`)                                            | yes           | 2026-11-21 | Aggregate API counts on `sys_user` (644 users with `sys_created_on`). `sys_id=javascript:gs.getUserID()` → 1. A non-existent helper evaluates to empty (lt 0 / ge 644); every allow-listed helper gave a different, chronologically consistent boundary (e.g. created ≥ beginningOfLastYear 43, ≥ ThisYear 36, ≥ LastQuarter 14, ≥ daysAgo(1) 10). Hours/minutes helpers match "now", as expected with no users created in the last hour. A bad argument (`daysAgo('x')`) silently evaluates to about now, so the integer-only argument rule matters |
| `^^` in encoded queries                                                                                                     | partly        | 2026-11-21 | Evidence says `^^` is a literal caret, not a separator: `active=true^^ORactive=false` → 1 and `active=true^^active=false` → 1 (active=643, inactive=1); a separator would give 644 and 0. Not proven for string fields (no test data with `^`). switchboard still rejects `^` in free text and empty segments, which is safe either way |
| OAuth properties and `oauth_entity` fields (read-only, Basic auth) | yes | 2026-11-21 | `glide.oauth.inbound.ropc.grant_type.disabled` = false (password grant allowed); `com.snc.platform.security.oauth.is.active` = true; `glide.oauth.inbound.client.credential.grant_type.enabled` **does not exist** (create it: boolean, true). `oauth_entity` fields: `user` = "OAuth Application User" (ref `sys_user`), `public_client` (boolean), `redirect_url`, `client_type`, `access_token_lifespan`, `refresh_token_lifespan`. 13 `type=client` entities, none for switchboard yet. PKCE field: not found under guessed names (M6) |
| OAuth grants obtain a token and call `sys_user` me | yes | 2026-11-22 | Entity `switchboard` (Application Registry, OAuth Application User = the integration user, **auth scope `useraccount` added**) + property `glide.oauth.inbound.client.credential.grant_type.enabled=true`. Without the `useraccount` auth scope on the entity, `oauth_token.do` still returns 200 but the Table API answers the Bearer token with **403** (Basic works for the same user). After adding it: **client_credentials** token 200 (~350 ms), `sys_user` me 200, roles 200; **password** token 200 (~260 ms), same two GETs 200. Both act as the same integration user (Machine, Internal Integration User, 121 roles). No 401 at any point |
| PKCE / public-client options on `oauth_entity` (read-only, Basic auth) | yes | 2026-11-22 | `oauth_entity` extends `sys_metadata`. Fields: `public_client` "Public Client" (hint: PKCE in the authorization flow or JWT Bearer grant), `use_pkce` "Always use PKCE" (PKCE for the auth code flow even without Public Client), `code_challenge_method` (choice, default `S256`), `auth_code_lifespan` (default 60 s), `skip_authorize` "Disable consent screen", `redirect_url`, `revoke_token_url` (outbound use). Properties: `glide.oauth.state.parameter.required=true`, `glide.oauth.pkce.skip_client_secret_validation=false`, `glide.oauth.pkce.external.code_verifier_size=43`. A public client's token requests may omit `client_secret` (confirmed by the M6 PDI check) |
| Per-user OAuth (`oauth_user`) end to end | yes | 2026-11-22 | Entity `switchboard-cli` (Public Client, redirect `http://127.0.0.1:8766/callback`, scope `useraccount`, no OAuth Application User). `switchboard login pdi` (owner's own terminal and browser; consent page lists `useraccount`): the loopback redirect was accepted, the code exchange **without `client_secret`** returned access + refresh tokens, `sys_user` me = `cshipley`, stored in Windows Credential Manager. Server-side provider: refresh grant without secret + `sys_user` me 200 (~460 ms), identity_type **human**. So OAuth Bearer works for the Human-type user that Basic auth rejected (M0). `logout pdi`: `oauth_revoke_token.do` 2xx; `oauth_credential` shows the refresh token's `expires` moved to the logout time (was 100 days); the provider then returns `AUTH_REQUIRED` with no request. An access token issued before logout stays valid until its own expiry (30 min); switchboard holds those only in memory. `oauth_credential` also showed the auth code expiring at use |

| Table classification sample (M7, `npm run pdi:classify`, read-only, Basic auth, ~40 GETs) | yes | 2026-11-22 | `incident` > `task` → write; `cmdb_ci_server` > `cmdb_ci_computer` > `cmdb_ci_hardware` > `cmdb_ci` > `cmdb` → cmdb_write; **`cmdb_rel_ci` is a root** (no super class) → cmdb_write via the explicit name; `sys_script_include`, `sys_properties`, `sys_ui_policy`, `sys_hub_flow` (> `sys_hub_flow_base` > `sys_hub_flow_block` > `sys_metadata`) → elevated by name; `catalog_script_client` > `sys_script_client` and `sysauto_script` > `sysauto` → elevated as extensions; `sys_ui_view`, `item_option_new` (> `question`) → elevated via `sys_metadata`; `sys_atf_step` > `sys_metadata` → atf; **`atf_input_variable` > `sys_atf_variable` > `var_dictionary` > `sys_dictionary` > `sys_metadata`** → atf (name rule first); `sys_variable_value` is a root; `sys_user`, `sys_user_group`, `kb_knowledge`, `sys_choice` are roots → write; `oauth_entity` → denied; custom `u_cmdb_qb_result_…` > `cmdb_qb_result_base` → write. Roots return `"super_class.name": ""`. Direct extensions of denylisted tables: ~25 `*_credentials` + `cloud_credential`, `sn_docker_spoke_docker_repositories_list` (of `discovery_credentials`), `oauth_jwt`, `oauth_oidc_entity`, `oauth_entity_cimd`, `sys_auth_profile_oauth2`, `sys_ca_certificate`, `sys_user_certificate`, `sys_authenticator_certificate`, `var_dictionary`, `sys_df_data_dictionary`, and ~190 `*_log*` tables of `syslog`/`syslog000N` |
| `internal_type` values for password fields | yes | 2026-11-22 | `password` (e.g. `sys_user.user_password`, `cmdb_ci_router.password`, `pwd_*`) and `password2` (e.g. `discovery_credentials.password`, `oauth_entity.client_secret`, `ldap_server_config.password`). `passwordFields('sys_user')` = `user_password` |
| `sys_user_has_role` includes inherited roles (SPEC §4.5) | yes | 2026-11-22 | `npm run pdi:serve` (read-only, Basic auth; dictionary + Aggregate API counts). Fields: `inherited` (boolean), `granted_by` (ref), `included_in_role` (ref), `included_in_role_instance` (ref), `inh_count`, `inh_map`, `state` (string), `role`, `user`. Integration user: 122 rows, **121 `inherited=true`**, 1 direct; `granted_by` set on all 122; all `state=active`; 121 distinct role names (one name appears twice). So the role lookup sees group and contained roles; `inherited` is the marker. The user holds `admin` (inherited), so whether `admin` alone satisfies every role check is still open (M26 least-privilege check) |
| MCP protocol versions (SDK 2.4.0) | yes (stdio + HTTP) | 2026-11-22 | `serveStdio` negotiates **2026-07-28** (via `server/discover`) and falls back to the 2025-era `initialize` for **2025-11-25, 2025-06-18, 2025-03-26, 2024-11-05, 2024-10-07** (SDK constants `SUPPORTED_MODERN_PROTOCOL_VERSIONS` / `SUPPORTED_PROTOCOL_VERSIONS`). Confirmed in-process and via `dist/bin.js` for 2026-07-28 and 2025-11-25. **HTTP (M9, `createMcpHandler` + `@modelcontextprotocol/node` 2.1.2):** the SDK client negotiates 2026-07-28 (auto) and 2025-11-25 (legacy) over a real loopback socket and via `dist/bin.js` (`npm run smoke:http`); a raw 2025-era `initialize` for each of the five older versions is answered with that version and no `mcp-session-id`. Note: the SDK's `LATEST_PROTOCOL_VERSION` constant is 2025-11-25 (the latest 2025-era version), not 2026-07-28 |
| Aggregate API behaviour (`/api/now/stats`, M10 probe, read-only) | yes | 2026-11-22 | Grouped result: `[{stats:{count:"27"}, groupby_fields:[{field, value}]}]`; ungrouped: `{stats:{count:"67"}}`; `avg`/`sum`/`min`/`max` come as `stats.avg.<field>` etc., values are strings (`"0.9200"`, `""` for an empty sum). **`sysparm_orderby` has no effect** (`COUNT`, `-COUNT`, `DESC^COUNT`, … all return the default order). **`sysparm_having` needs four `^`-separated parts**: `count^*^>^10` works (field must be non-blank, `*` is fine), `count^^>^10` → 400 "Field name cannot be blank", `count^>^1` → 400 "Expected 4 but got 3". A group-by or query field that does not exist is ignored (no error) |
| Table API ignores unknown query fields (M10) | yes | 2026-11-22 | `incident` with `sysparm_query=no_such_field_x=1` → `X-Total-Count` 67 (all rows); combined with `active=true` → 40 (the bad condition is dropped). The Aggregate API does the same |
| `sys_dictionary` raw values (M10) | yes | 2026-11-22 | `internal_type` raw is the type name (`reference`, `string`), `reference` raw is the target **table name** (`sys_user`), booleans are `"true"`/`"false"`, `max_length` is numeric text. `sys_user` has **no** `display=true` row (its `name` field is `display:false`); `task.number` is the display field. `incident` has 91 fields across `incident` + `task` |
| `sys_journal_field` (M10) | yes | 2026-11-22 | Readable by the integration user (admin); `name` is the record's own table (`incident`, not `task`), `element` is `comments`/`work_notes`, `element_id` the sys_id. Non-admin readability is still open (M26) |
| Attachment API (M10) | yes | 2026-11-22 | `GET /api/now/attachment` takes `sysparm_query` (`table_name=…^table_sys_id=…`), `sysparm_limit`, `sysparm_offset`, and returns `X-Total-Count` (3097 on the PDI); rows carry `size_bytes` as text, `content_type`, `file_name`, `table_name`, `table_sys_id`, `download_link`. `GET /api/now/attachment/{id}/file` returns the raw bytes |
| Incident ↔ problem link (M12) | yes | 2026-11-22 | **`incident.parent`** holds the problem sys_id (INC0000001 → PRB0007601). `problem_id` exists on no table (a query on it matches every incident; `caused_by`/`rfc` likewise absent). `problem.first_reported_by_task` is a single reference and `related_incidents` an integer count (not a list). `sys_choice` for `incident.state` has only `en` rows |

---
| `discovery_source` choices on `cmdb_ci` (M19) | yes | 2026-11-22 | 20 active choices (label = value), including `ServiceNow` (the default for `cmdb.discoverySource`), `ImportSet`, `Manual Entry`, `Manual via IRE`, `PatternDesigner`. `source` on CMDB Instance writes and the IRE data source both accepted `ServiceNow` |
| IRE `POST /api/now/identifyreconcile` (M19) | yes | 2026-11-22 | The data source is the **query parameter `sysparm_data_source`** (not a body field); without it the call returns **HTTP 200** with `items[].errors` `[{error: INVALID_INPUT_DATA, message}]` and `sysId: "Unknown"`. Body `{items:[{className, values}], relations:[{type: "Runs on::Runs", parent: <item index>, child: <item index>}]}` (type by name). Result `{items:[{className, operation (INSERT/UPDATE/NO_CHANGE), sysId, errorCount, warningCount, identificationAttempts…}], relations:[{className: cmdb_rel_ci, operation, sysId}], additionalCommittedItems, hasError, hasWarning}`. A second call with the same name gave `NO_CHANGE` and the same sys_id. Deleting a CI also removes its `cmdb_rel_ci` rows |
| CMDB Instance API shapes (M19) | yes | 2026-11-22 | List: `{result:[{sys_id, name}]}` with `X-Total-Count` and Link paging headers. Get: `{result:{attributes:{…(reference attrs are {display_value, link, value})}, inbound_relations:[], outbound_relations:[{sys_id, type:{display_value, link, value}, target:{…}}]}}`. `POST …/{sys_id}/relation` body `{source, outbound_relations:[{type: <cmdb_rel_type sys_id>, target: <sys_id>}], inbound_relations:[…]}` → 201 with the CI's relations. `PATCH …/{sys_id}` body `{attributes, source}` → 200. `DELETE …/relation/{rel_sys_id}` → 200 with the remaining relations. Meta API `GET /api/now/cmdb/meta/{class}`: `name, label, parent, description, is_extendable, children, attributes[{element,label,type,max_length,is_mandatory,is_read_only,is_inherited,default_value,is_display}], identification_rules, relationship_rules[{parent,relation_type,child}]` (114 attributes, 53 rules for `cmdb_ci_linux_server`). `cmdb_rel_type` has `Runs on::Runs` (`parent_descriptor` `Runs on`) |

## PDI verification table (one row per tool)

Columns: **Verified** yes/no · **Date** · **Notes**. Update as each milestone's PDI check runs.

| #   | Tool                   | Milestone | Verified | Date | Notes                              |
| --- | ---------------------- | --------- | -------- | ---- | ---------------------------------- |
| 1   | instance_list          | M8        | yes      | 2026-11-22 | Config only (no network); checked in tests and through `dist/bin.js` over stdio (`npm run smoke:stdio`, both eras) |
| 2   | instance_check         | M8        | yes      | 2026-11-22 | `npm run pdi:serve`: real `dist/bin.js` over stdio, protocol 2026-07-28, env mode (basic). sys_user via `gs.getUserID()` → user_name, name, sys_id all present; 121 roles, not truncated; round trip 90 ms; identity `shared` with the warning |
| 3   | permissions_describe   | M8        | yes      | 2026-11-22 | Same run: PDI roles `known`, count 121 (startup discovery, no "unknown" log line) |
| 4   | table_query            | M10       | yes      | 2026-11-22 | `npm run pdi:generic` (real `dist/bin.js` over stdio, protocol 2026-07-28, basic auth, GETs only). `active=true`, `orderBy number desc`, `fields`, `limit 3`, `includeTotal` → 3 records, total 40, nextOffset 3; `state` comes back as a value/display object. A query on a field that does not exist is **silently ignored** (total 67 = every incident); unknown table → `NOT_FOUND` |
| 5   | table_get              | M10       | yes      | 2026-11-22 | Same run: `sys_id` plus fields → exactly the requested fields |
| 6   | table_aggregate        | M10       | yes      | 2026-11-22 | Same run: `groupBy priority` + `avg reassignment_count` + `orderBy count desc` → 5 groups, counts 27/18/12/6/4 (sorted by switchboard); `having count^*^>^10` → 3 groups. See Platform facts (orderby, having) |
| 7   | table_schema           | M10       | yes      | 2026-11-22 | Same run: `incident` → hierarchy `[incident, task]`, 91 fields, `caller_id` = reference → `sys_user`, not truncated |
| 8   | table_find             | M10       | yes      | 2026-11-22 | Same run: text `incident` → 3 tables |
| 9   | choice_list            | M10       | yes      | 2026-11-22 | Same run: `incident.state` 6 choices, `incident.priority` 5 (defined on `task`, found by the hierarchy fallback), `incident.short_description` 10 (the PDI has choice rows for it) |
| 10  | record_lookup          | M10       | yes      | 2026-11-22 | Same run: by number → same sys_id as the query (`matchedOn number`); by sys_id → echoed after a GET; `sys_user` display value `System Administrator` → resolved on `name` (the dictionary marks no display field on `sys_user`, so `name` is the fallback) |
| 11  | journal_list           | M10       | yes      | 2026-11-22 | Same run: an incident with entries → 5 of 12, types comments and work_notes. The journal's `name` is the record's own table: the same sys_id with the parent table `task` returns 0 entries |
| 12  | attachment_list        | M10       | yes      | 2026-11-22 | Same run: unfiltered → 5 of 3097; table + sys_id → 4 for one record. Fields: sysId, fileName, contentType, sizeBytes, table, tableSysId, createdOn, createdBy |
| 13  | attachment_download    | M10       | yes      | 2026-11-22 | Same run: a small `image/png` → `base64`, size matches the metadata; `maxBytes: 1` → `RESULT_TOO_LARGE` without downloading |
| 14  | table_create           | M11       | yes      | 2026-11-22 | `scripts/pdi-generic-write.ts` (real `dist/bin.js` over stdio, protocol 2026-07-28, basic auth, env mode with `SN_ENVIRONMENT=development` and `SWITCHBOARD_TIERS=write`): a `[switchboard-verify]` incident → tier `write`, sys_id + `INC…` number; the response holds exactly the sent fields + `sys_id`/`number`, choice fields as value/display pairs. Refused before any write: `sys_user_has_password` (`TIER_DISABLED`, denylist), `sys_user.user_password` and `incident.sys_class_name` (`FIELD_FORBIDDEN`), `cmdb_ci_linux_server`, `sys_script_include`, `sys_atf_test` (`TIER_DISABLED`). A `sysparm_fields` name the table lacks (`number` on `sys_user`) is silently left out |
| 15  | table_update           | M11       | yes      | 2026-11-22 | Same run: PATCH of `short_description` + `urgency`; a `table_get` read-back shows both changed |
| 16  | table_delete           | M11       | yes      | 2026-11-22 | Same run: first call → `confirmation_required` (token path; the client has no elicitation), repeat with `confirmToken` → deleted; `table_get` → `NOT_FOUND` (404). A final query finds 0 `[switchboard-verify]` incidents |
| 17  | attachment_upload      | M11       | yes      | 2026-11-22 | Same run: `text/plain` text on the test incident → metadata with the right size, table and record; `attachment_list` → 1; `attachment_download` returns the same text |
| 18  | attachment_delete      | M11       | yes      | 2026-11-22 | Same run: `confirmation_required`, then deleted with the token (tier `write`, from the record's table); `attachment_list` → 0 |
| 19 | incident_search | M12 | yes | 2026-11-22 | `npm run pdi:itsm` (real `dist/bin.js` over stdio, protocol 2026-07-28, basic auth, write tier opted in for the run). Active search → 3 records with the default field set (number, short_description, state, priority, caller_id, assigned_to, assignment_group, opened_at, sys_id); `state: "In Progress"` label resolved through the `task` fallback; text + priority filter OK; unknown label → `CHOICE_UNKNOWN` |
| 20 | incident_get | M12 | yes | 2026-11-22 | Same run: by number → record, journal and attachments (1 attachment on the sample). After two notes on the test incident the journal shows 2 entries (`comments`, `work_notes`) |
| 21 | incident_create | M12 | yes | 2026-11-22 | Same run: `[switchboard-verify] M12 incident` created (INC0010001), result carries number, sys_id, state, priority, assignment_group; impact/urgency sent as strings |
| 22 | incident_update | M12 | yes | 2026-11-22 | Same run: `state: "In Progress"` (label → value via `sys_choice`) accepted |
| 23 | incident_add_note | M12 | yes | 2026-11-22 | Same run: a comment and a work note both written and read back by `incident_get` |
| 24 | incident_resolve | M12 | yes | 2026-11-22 | Same run: close code taken from `choice_list` (10 labels), state label `Resolved` → value 6, state read back as `Resolved` |
| 25 | problem_search | M12 | yes | 2026-11-22 | Same run: active problems → 3 records; default field set (number, short_description, state, priority, assigned_to, assignment_group, opened_at, sys_id) |
| 26 | problem_get | M12 | yes | 2026-11-22 | Same run: record + journal (a work note shows after `problem_update`) + linked incidents through `incident.parent` (count 1 for the linked test problem; the sample problem in the run had 0). The first version used `incident.problem_id`, which does not exist on the PDI (see Platform facts) |
| 27 | problem_create | M12 | yes | 2026-11-22 | Same run: `[switchboard-verify] M12 problem` created (PRB0040001) |
| 28 | problem_update | M12 | yes | 2026-11-22 | Same run: `workNote` written (journal count 1). State label path covered by unit tests; no state change tried on the PDI |
| 29 | problem_link_incident | M12 | yes | 2026-11-22 | Same run: linked the test incident to the test problem (`linked 1, failed 0`) by setting `incident.parent`; `problem_get` then listed it; both records deleted afterwards |
| 30 | change_search | M13 | yes | 2026-11-22 | `npm run pdi:change`: 3 records, default fields (number, short_description, type, state, priority, risk, assignment_group, start_date, end_date, sys_id); `type=normal` + state label also OK |
| 31 | change_get | M13 | yes | 2026-11-22 | Same run: record + tasks through SN-CHG (0 tasks on a sample change, 1 after `change_task_create`) |
| 32 | change_create | M13 | yes | 2026-11-22 | `pdi:change --writes`: normal change `[switchboard-verify] M13 change` created at `/change/normal` (CHG0030001). SN-CHG returns the full record (about 110 fields, `__meta` included), so results are large. Emergency and standard paths unit-tested only |
| 33 | change_update | M13 | yes | 2026-11-22 | Same run: `justification` set through PATCH `/change/{sys_id}` |
| 34 | change_next_states | M13 | yes | 2026-11-22 | Same run: object with `available_states`, `state_transitions` (with conditions) and `state_label`; a new change offers Assess (blocked: assignment group empty) and Canceled |
| 35 | change_templates_list | M13 | yes | 2026-11-22 | `pdi:change`: 7 standard templates; `text` filter (`short_descriptionLIKE`) accepted |
| 36 | change_task_create | M13 | yes | 2026-11-22 | `pdi:change --writes`: task created (change task, full record); `change_get` then showed 1 task |
| 37 | change_conflict_check | M13 | yes | 2026-11-22 | `pdi:change --writes`: on a bare test change (no CI, no planned dates) POST `/change/{id}/conflict` returns 400 `SN_BAD_REQUEST`; after setting `start_date`, `end_date` and `cmdb_ci` it succeeds and `change_conflict_status` reads back (`conflicts`, `job_status`, `last_run`, `record_count`, `status`). A precondition, not a bug |
| 38 | change_conflict_status | M13 | yes | 2026-11-22 | `pdi:change`: reads OK; keys `conflicts`, `job_status`, `last_run`, `record_count`, `status` |
| 39  | catalog_search         | M14       | yes      | 2026-11-22 | `npm run pdi:catalog` (real `dist/bin.js` over stdio, protocol 2026-07-28, basic auth). `text laptop` limit 3 → 3 items, total 12 (`X-Total-Count`); keys sysId, name, shortDescription, price, category, type, order; no match → 0, no error. SN-SC parameter names `sysparm_text`, `sysparm_catalog`, `sysparm_category`, `sysparm_limit`, `sysparm_offset` confirmed (probe: 145 items without text). The list carries no variables |
| 40  | catalog_item_get       | M14       | yes      | 2026-11-22 | Same run: item with `variables` (each: name, label, type = `friendly_type`, mandatory, readOnly, order, maxLength; select boxes carry `choices` [{label, value, price}]); container/inactive variables dropped (Standard Laptop 2 → 1) |
| 41  | catalog_order          | M14       | yes      | 2026-11-22 | `--writes`: ordered `Standard Laptop` (variable `Additional_software_requirements` = `[switchboard-verify] …`, qty 1) → `order_now` result keys `sys_id`, `number` (REQ), `request_id`, `request_number`, `table`. Body `sysparm_quantity` (string), `variables`, `sysparm_requested_for` accepted. The request was tagged through `sc_request.special_instructions` and cleaned up (RITM, request, option rows, 0 leftovers) |
| 42  | request_search         | M14       | yes      | 2026-11-22 | Read run: newest first, default fields; `state` label (`Open`, inherited from `task`) and `requestedForMe` accepted. `--writes` run: `text` = the new REQ number found the RITM (`request.number` branch of the OR group works) |
| 43  | request_item_get       | M14       | yes      | 2026-11-22 | `--writes`: variables read through `sc_item_option_mtom` (dot-walk `sc_item_option.item_option_new.name/question_text/type`, `sc_item_option.value`): 4 rows incl. layout label `optional_label`, `Additional_software_requirements` value matches. Seed RITMs have no option rows (0 variables) |
| 44  | approval_list          | M14       | yes      | 2026-11-22 | Read run: `mine` default → 0 for the integration user; `mine false` + `Approved` → 3 (keys approver, comments, document_id, due_date, source_table, state, sysapproval, sys_created_on, sys_id). **`source_table` is not filled for a row made through the API** (so the `sourceTable` filter misses such rows) |
| 45  | approval_decide        | M14       | yes      | 2026-11-22 | `--writes`: a test `sysapproval_approver` row for the test RITM (made by the script; the demo item needs no approval) → `mine` listing found it, `approved` → state Approved; a second decision and a seed (already Approved) row → `VALIDATION_ERROR` before any write. Row deleted in clean-up |
| 46  | kb_search              | M14       | yes      | 2026-11-22 | **KM API absent** → table fallback (`source: table`, `fallback.reason: SN_API_UNAVAILABLE`); 3 published articles for `password`; `kbId` by title (`IT`) + `language en` OK. KM API success path is unit-tested only (shape of `result.articles` is from the docs) |
| 47  | kb_article_get         | M14       | yes      | 2026-11-22 | Number → sys_id → table fallback; full `text` (6,633 chars, not cut at `maxFieldChars`). KM API path unit-tested only |
| 48  | kb_list_bases          | M14       | yes      | 2026-11-22 | 4 bases (keys sys_id, title, description, owner, active); `text IT` → 2 |
| 49  | kb_article_create      | M14       | yes      | 2026-11-22 | `--writes`: draft in base `IT` (title resolved) → `workflow_state` Draft; `workflow_state` in `fields` is refused; deleted in clean-up |
| 50  | kb_article_update      | M14       | yes      | 2026-11-22 | Same run: `short_description` + `text` patched by number; `kb_article_get` shows the new text |
| 51  | user_search            | M15       | no       |      |                                    |
| 52  | user_get               | M15       | no       |      |                                    |
| 53  | group_search           | M15       | no       |      |                                    |
| 54  | group_get              | M15       | no       |      |                                    |
| 55  | group_member_add       | M15       | no       |      |                                    |
| 56  | group_member_remove    | M15       | no       |      |                                    |
| 57  | role_grant             | M15       | no       |      |                                    |
| 58  | role_revoke            | M15       | no       |      |                                    |
| 59  | update_set_list        | M16       | no       |      |                                    |
| 60  | update_set_get         | M16       | no       |      |                                    |
| 61  | update_set_current_get | M16       | no       |      |                                    |
| 62  | update_set_create      | M16       | no       |      |                                    |
| 63  | update_set_set_current | M16       | no       |      |                                    |
| 64  | update_set_complete    | M16       | no       |      |                                    |
| 65  | update_set_retrieve    | M16       | no       |      | Needs a second instance            |
| 66  | update_set_preview     | M16       | no       |      | Needs a second instance            |
| 67  | update_set_commit      | M16       | no       |      | Needs a second instance            |
| 68  | update_set_back_out    | M16       | no       |      |                                    |
| 69  | cicd_progress_get      | M16       | no       |      |                                    |
| 70  | dev_artifact_list      | M17       | no       |      |                                    |
| 71  | dev_artifact_get       | M17       | no       |      |                                    |
| 72  | dev_artifact_create    | M17       | no       |      |                                    |
| 73  | dev_artifact_update    | M17       | no       |      |                                    |
| 74  | script_search          | M17       | no       |      |                                    |
| 75  | property_get           | M17       | no       |      |                                    |
| 76  | property_set           | M17       | no       |      |                                    |
| 77  | flow_list              | M18       | no       |      |                                    |
| 78  | flow_get               | M18       | no       |      |                                    |
| 79  | flow_execution_list    | M18       | no       |      |                                    |
| 80  | flow_execution_get     | M18       | no       |      |                                    |
| 81  | flow_action_list       | M18       | no       |      |                                    |
| 82  | report_list            | M18       | no       |      |                                    |
| 83  | report_get             | M18       | no       |      |                                    |
| 84  | report_run             | M18       | no       |      |                                    |
| 85  | pa_scorecard_get       | M18       | no       |      | PA may be inactive on the PDI      |
| 86  | cmdb_class_list        | M19       | yes      | 2026-11-22 | reads ok (rows 86-90, 2026-11-22); `text=linux` at depth 2 finds nothing (class is 4 levels down); unknown base → NOT_FOUND |
| 87  | cmdb_class_describe    | M19       | yes      | 2026-11-22 | 114 attributes, 53 relationship rules |
| 88  | cmdb_ci_search         | M19       | yes      | 2026-11-22 | `total` 40 from X-Total-Count; records are `{sys_id, name}` only |
| 89  | cmdb_ci_get            | M19       | yes      | 2026-11-22 | 113 attributes; relations compacted |
| 90  | cmdb_ci_relations      | M19       | yes      | 2026-11-22 | graph of a CI with no relations: 1 node, 0 edges (writes run covered the rest) |
| 91  | cmdb_ci_upsert         | M19       | yes      | 2026-11-22 | INSERT with related CI + relation in one call; repeat → NO_CHANGE, same sys_id (no duplicate); IRE refusals come back as HTTP 200 with `errors` |
| 92  | cmdb_ci_update         | M19       | yes      | 2026-11-22 | PATCH `attributes` + `source` |
| 93  | cmdb_relation_add      | M19       | yes      | 2026-11-22 | outbound relation by type sys_id (names resolved via `cmdb_rel_type`); response lists relation sys_ids |
| 94  | cmdb_relation_delete   | M19       | yes      | 2026-11-22 | confirmation then token; relation removed, CIs stay |
| 95  | atf_environment_check  | M20       | no       |      |                                    |
| 96  | atf_step_config_list   | M20       | no       |      |                                    |
| 97  | atf_step_config_get    | M20       | no       |      |                                    |
| 98  | atf_test_list          | M20       | no       |      |                                    |
| 99  | atf_test_get           | M20       | no       |      |                                    |
| 100 | atf_test_create        | M20       | no       |      |                                    |
| 101 | atf_test_update        | M20       | no       |      |                                    |
| 102 | atf_step_add           | M20       | no       |      |                                    |
| 103 | atf_step_update        | M20       | no       |      |                                    |
| 104 | atf_step_remove        | M20       | no       |      |                                    |
| 105 | atf_step_reorder       | M20       | no       |      |                                    |
| 106 | atf_suite_list         | M20       | no       |      |                                    |
| 107 | atf_suite_get          | M20       | no       |      |                                    |
| 108 | atf_suite_create       | M20       | no       |      |                                    |
| 109 | atf_suite_add_tests    | M20       | no       |      |                                    |
| 110 | atf_suite_remove_test  | M20       | no       |      |                                    |
| 111 | atf_suite_run          | M21       | no       |      | Needs `sn_atf.runner.enabled=true` |
| 112 | atf_run_status         | M21       | no       |      |                                    |
| 113 | atf_run_results        | M21       | no       |      |                                    |

---

## Handoff notes

**Last session (2026-11-22, M13):** change tools done (9). **Not committed.** Tests 1241 pass (4 skipped); lint, typecheck, build pass; `src/tools/change` 91.6% lines.
- Code: `src/tools/change/{common,read,write,index}.ts`; `chgCall` (common) wraps every SN-CHG call (URL via `apiUrl(..., 'sn_chg_rest', ...)`, shaping, password redaction). Ids accept numbers (`resolveRecordId` on `change_request`). `change_create` enforces `templateId` for standard only; `fields` go through `buildTaskBody` (SPEC §6.4 checks). Registered in `src/tools/index.ts`. `test/helpers/itsm.ts` gained `change_request`/`change_task` in its synthetic hierarchy. `npm run pdi:change`.
- `change_conflict_check` returns 400 on a change without planned dates and a CI; with both it works (row 37). The 400 message is not surfaced (the error text is the generic one with no hint). Possible small improvement: a hint on `SN_BAD_REQUEST` for this tool saying to set start_date, end_date and cmdb_ci (needs no SPEC change if done in the tool description; not done).
- Worth knowing: SN-CHG returns full records (~110 fields), so `change_create`/`change_task_create` results are large; consider trimming to key fields if it hurts token use (would need SPEC wording only if the output contract changes). Role hint on 403 was unit-tested, not triggered on the PDI (admin).
**Last session (2026-11-22, M14, parallel worktree `claude/m14-catalog-approvals-knowledge-6c91c7`, run beside M13 and M19):** catalog, request, approval and knowledge tools done (12); **PDI check run** (rows 39–50). **Not committed**; the Status block is left for the main session.
- Code: `src/tools/catalog/{common,items,requests,approvals,index}.ts` (`CATALOG_TOOLS`), `src/tools/knowledge/{km,read,write,index}.ts` (`KNOWLEDGE_TOOLS`), one new shared file `src/tools/itsm/table-write.ts` (`writeTableRecord`: POST/PATCH on any table with caller-named result fields, `nothingToUpdate`; `itsm/common.ts` was not touched, so it can't clash with M13). Registered in `src/tools/index.ts` (2 imports + 2 spreads). `scripts/pdi-catalog.ts` + `npm run pdi:catalog [-- --writes]` (host-locked; clean-up deletes through `SnClient`: approvals/tasks, RITM, request, option rows, article; then counts `[switchboard-verify]` leftovers: 0). The worktree has no `.env`: run `node --env-file=<main checkout>/.env build/scripts/pdi-catalog.js [--writes]` after `npm run build` and `npx tsc -p tsconfig.scripts.json`.
- Behaviour worth knowing: **KM API → Table fallback** lives in `knowledge/km.ts` (`tryKm`): `SN_API_UNAVAILABLE` (also what the PDI's 400 "Requested URI does not represent any resource" maps to) and any other `SN_BAD_REQUEST` fall back; 401/403/5xx pass through. A miss is remembered per client for 10 minutes. Fallback results carry `source: "table"` and `fallback: {reason, note}`; the KM answer carries `source: "km_api"`. The OR group of the fallback query comes first (`short_descriptionLIKE…^ORtextLIKE…^workflow_state=published^…`). `kb_article_get` returns the whole `text`, cut with `textTruncated: true` only when the result would exceed `limits.maxResultBytes`. Catalog tools call SN-SC through `client.get/request` with `apiUrl(…, 'sn_sc', …)` (search uses `kind: 'plugin'` so a 404 → `SN_API_UNAVAILABLE`). `catalog_order` validates variable names (`^[A-Za-z][A-Za-z0-9_]{0,79}$`, mixed case is real), sends no table write itself, and is `irreversible` in its confirmation summary (names only). `approval_decide` reads the row first and refuses anything not in state `requested` (`VALIDATION_ERROR`). `request_item_get` hides masked variables (type 24). `kb_article_create` refuses `workflow_state` in `fields` (stays a draft); `kb_article_update` allows it.
- Tests: 1263 pass (4 skipped), lint/format/typecheck/build pass; `src/tools/catalog` 94.7% lines, `src/tools/knowledge` 98%. `test/helpers/catalog.ts` (hierarchy + choices handlers on top of `createItsmEnv`, `SYN` ids). Shared files touched: `src/tools/index.ts`, `test/unit/server/define-tool.test.ts` (12 names), `package.json` (`pdi:catalog`).
- **Not verified on the PDI:** the KM API success path (plugin absent; the `result.articles` / single-article shapes are from the docs and unit-tested with synthetic bodies); `approval_decide` on a *real* workflow approval (the demo item needs none, so the test used a script-made `sysapproval_approver` row); production confirmation (unit-tested only); non-admin behaviour (M26). Deleting a test RITM left no orphan tasks (none were created).
- **SPEC follow-ups found at M14 (need the owner's approval; none proposed yet):** (1) §8.7 `kb_search`/`kb_article_get`: the KM API is absent on the PDI, so the fallback is the normal path there; say so, and that the fallback result adds `source`/`fallback`. (2) §8.6 `approval_list` `sourceTable`: empty for rows made through the Table API. (3) §8.6 `catalog_order`: the response returns the REQ number and `request_id`, not the RITM; use `request_search` with that number. (4) §8.6 `catalog_search` has no `fields`/`displayValue` table semantics (SN-SC is not the Table API); only `limit`/`offset`/`fields` apply. (5) §8.6/§8.7 `[verify]` markers (parameter names, `sc_item_option_mtom` dot-walk) can be dropped: confirmed on the PDI. (6) §8.7 `kb_article_create`: `category` is a label or sys_id (`kb_category.label`), `kbId` a title or sys_id; `workflow_state` is refused in `fields`.
**Last session (2026-11-22, M19, parallel worktree `claude/m19-cmdb-90dc0a`):** CMDB tools done (9); **PDI check passed** (rows 86-94). **Not committed**; the Status block is left for the merge.
- Code: `src/tools/cmdb/{common,read,write,index}.ts`, registered in `src/tools/index.ts` (`CMDB_TOOLS`). `scripts/pdi-cmdb.ts` + `npm run pdi:cmdb [-- --writes]` (run it with `--env-file` pointing at the main checkout's `.env` from a worktree; it serves with `--profile cmdb`). Tests: `test/unit/tools/cmdb/cmdb.test.ts` (26) with `test/helpers/cmdb.ts` (`createCmdbEnv`, like the ITSM env plus DELETE and `discoverySources()`). 1256 pass (4 skipped); `src/tools/cmdb` 96.5% lines; lint, format, typecheck, build pass.
- Behaviour worth knowing: `cmdb_ci_upsert` puts the data source in `sysparm_data_source`, treats any IRE `items[].errors` (HTTP 200) as `SN_BAD_REQUEST` with the codes in `data.errors`, and takes `relations: [{className, values, type, direction}]` (related CIs are identified by IRE too; type by name; `outbound` = the upserted CI is the parent). `source`/`dataSource` are checked against the `discovery_source` choices (`CHOICE_UNKNOWN` lists them) and default to `instances.*.cmdb.discoverySource`. `cmdb_relation_add` takes `type` as a `cmdb_rel_type` sys_id or exact name and `target` as a sys_id. Password and `sys_*` fields are refused in `values`/`attributes` (`FIELD_FORBIDDEN`). `cmdb_class_list` walks `super_class` with one `IN` query per level (cap 500 classes, `capped`); `cmdb_ci_relations` is breadth-first over `cmdb_rel_ci` (cap 200 nodes, `truncated`); the PDI's `cmdb_ci_linux_server` is 4 levels under `cmdb_ci`, so `text` needs a larger `depth` or a nearer `baseClass`.
- Shared files touched: `src/tools/index.ts` (one import + one spread), `test/unit/server/define-tool.test.ts` (nine names), `package.json` (`pdi:cmdb`). Nothing in `src/sn/`, `src/server/` or `src/tools/generic/`. No SPEC change was needed: the `[verify]` marker in §8.9 (data-source parameter and payload) and the one in §3 (`cmdb.discoverySource`) can be dropped in the next SPEC change (not proposed yet), and §8.9 could say `cmdb_ci_upsert` takes related CIs in `relations` (as above) and the tools return `{sys_id, name}` only from search.
- Not verified on the PDI: production confirmation (unit-tested only); non-admin / `itil`-role behaviour of the Instance API (the check ran as the admin-capable `switchboard` user).

**Last session (2026-11-22, M11, worktree branch `claude/m11-generic-write-a8a441`, run in parallel with M12):** generic write tools done; **PDI check passed** (writes, rows 14–18; the test incident and attachment were deleted, and a final query found 0 `[switchboard-verify]` incidents). **Not committed** (the owner reviews first). The Status block is left for the main session to update at merge.
- Tools (`src/tools/generic/`): `writes.ts` (`table_create`, `table_update`, `table_delete`), `attachment-writes.ts` (`attachment_upload`, `attachment_delete`), `write-common.ts` (field-map input, `classifyTarget` → tiers, password-field check, summary lines, `readExisting`, write-result shaping), `update-set-hook.ts` (`isMetadataTable`, `requireNonDefaultUpdateSet`: the §8.13 stub). `index.ts` exports `GENERIC_WRITE_TOOLS` (registered in `src/tools/index.ts`). No new runtime wiring: the classifier comes from `servicesFor(await ctx.instance.client())`.
- **Shared files touched (minimal):** `src/sn/errors.ts` (two codes appended to `ErrorCode`); `src/tools/index.ts` (one spread added); `test/unit/server/define-tool.test.ts` (five names added to the registry list); `test/unit/server/mcp.test.ts` (its synthetic `table_update` tool renamed `thing_update`, because the real tool now has that name). `serve.test.ts` and `http.test.ts` needed no change: their configs enable no write tier, so the write tools are not registered there. New test helper `test/helpers/generic-write.ts` (every method, bodies recorded, tiers/environment/updateSet/uploads configurable), kept apart from `generic.ts` to avoid a merge clash with M12.
- **For M16:** replace `update-set-hook.ts` with `src/sn/update-set-guard.ts` and call it from `writes.ts` (`updateSetFor`). On the PDI the `switchboard` API user has **no** `sys_update_set` preference row (read-only check), so today every generic `sys_metadata` write is refused with `DEFAULT_UPDATE_SET` until an update set is made current for that user. Still to add: `updateSetId?` and the `sys_update_xml` landing check (`UPDATE_SET_MISMATCH`).
- **For M12+:** `classifyTarget`, `writableFieldMap`, `assertNoPasswordFields` and `changeLines` stay internal to `src/tools/generic/` (not exported from its `index.ts`); domain tools have static tiers and don't need them.
- `scripts/pdi-generic-write.ts`: host-locked, prints outcomes, field names and codes only, and sends nothing more (not even the cleanup) after an auth failure. No npm script was added, to keep `package.json` out of the merge: run `npx tsc -p tsconfig.scripts.json`, then `node --env-file=<.env> build/scripts/pdi-generic-write.js`.
- Tests: 1200 pass (4 skipped: POSIX-only, including the new symlink-escape upload test), 98.6% lines overall, `src/tools/generic` 98.1% lines. lint, format, typecheck, build pass.
- **SPEC follow-ups found at M11 (need the owner's approval; none proposed yet):** (1) §6.3 item 3: generic writes to ATF tables need `atf` + `elevated` (Decisions log). (2) §7.7: add `PATH_FORBIDDEN`, `DEFAULT_UPDATE_SET`, `UPDATE_SET_MISMATCH` to the error table. (3) §10.3: say how a "script field" is recognised (by name, as decided). (4) §8.2 `attachment_delete`: image-field attachments (`ZZ_YY<table>`) and unclassifiable `table_name` values (→ `elevated`). (5) §8.2 `table_create`/`table_update`: the result returns `sys_id`, `number` and the fields sent.
- Not verified on the PDI: production confirmation and elicitation (unit-tested only); the `DEFAULT_UPDATE_SET` refusal was not triggered on the PDI (no metadata write was attempted, by design).

**Last session (2026-11-22, M12, parallel worktree):** incident and problem tools done (11); **PDI check run** (rows 19–29). **Not committed**; Status block left for the merge.
- Code: `src/tools/incident/{read,write,index}.ts`, `src/tools/problem/{read,write,index}.ts`, shared `src/tools/itsm/{common,search}.ts` (reusable for change/catalog: `resolveRecordId` sys_id-or-number, `buildTaskBody` references+choices+`extraFields` with SPEC §6.4 checks, `writeRecord` POST/PATCH, `searchTasks`). Registered in `src/tools/index.ts` (`INCIDENT_TOOLS`, `PROBLEM_TOOLS`). `scripts/pdi-itsm.ts` + `npm run pdi:itsm [-- --writes]` (host-locked; cleanup deletes through `SnClient`, since no delete tool exists before M11).
- Behaviour worth knowing: state/close code are labels resolved through `ChoiceCache` (no numeric states); callers, groups, assignees and CIs accept names or sys_ids (`resolveReference`, exact match, `REFERENCE_*` errors); `incident_get` = record + last 20 journal entries + attachment list; the `text` filter's OR group is placed first so `^OR` never touches the other filters; the extra `query` is ANDed last and `^NQ` is refused. `incident_resolve` maps `to` to the state labels `Resolved`/`Closed`. Write tools are tier `write`; on production the framework asks for confirmation (summaries list field names only, never values).
- **SPEC 1.9 applied (owner approved, 2026-11-22):** §8.4 now says `parent` instead of `problem_id` in `problem_get` (`incident.parent=<id>`) and `problem_link_incident` (PATCH `parent`). The tool sets the incident's parent, replacing any existing one.
- Tests: 1142 pass (3 skipped), `src/tools/incident` 100%, `src/tools/itsm` 97.5% lines, `src/tools/problem` 96%. `test/helpers/itsm.ts` (`createItsmEnv`) answers GET/POST/PATCH and records bodies (`generic.ts` was not touched, since M11 may extend it). The tool-name list in `test/unit/server/define-tool.test.ts` gained the 11 names.
- Shared files touched: `src/tools/index.ts` (2 imports + 2 spreads), `test/unit/server/define-tool.test.ts` (names list), `package.json` (`pdi:itsm` script). Nothing in `src/sn/`, `src/server/` or `src/tools/generic/`.

**Last session (2026-11-22, M10):** generic read tools done; **PDI check passed** (read-only, rows 4–13). **Not committed** (the owner reviews first). M11 and M12 run next, in parallel worktrees cut from `main` after the M10 commit.
- Tools (`src/tools/generic/`): `records.ts` (`table_query`, `table_get`), `aggregate.ts`, `schema.ts` (`table_schema`, `table_find`), `lookup.ts` (`choice_list`, `record_lookup`), `journal.ts`, `attachments.ts`; `common.ts` holds the shared inputs and helpers. `index.ts` exports `GENERIC_READ_TOOLS` (registered in `src/tools/index.ts`) and the helpers below.
- **For M12 (reusable, all exported from `src/tools/generic/index.ts`; each takes the `ToolContext`):**
  - `readJournal(ctx, {table, sysId, type?, limit?, offset?})` → `{entries: [{type, value, createdBy, createdOn}], total?, nextOffset?}`, newest first, text cut at `maxFieldChars`. `incident_get` = `readJournal(ctx, {table: 'incident', sysId, limit: 20})`; `problem_get` = the same with `problem`. Use the record's own table name (the journal `name` is `incident`, not `task`). Fit it to the result size yourself (`fitList`).
  - `listAttachments(ctx, {table?, sysId?, fileName?, limit?, offset?})` → `{attachments: AttachmentInfo[], total?, nextOffset?}` (metadata only).
  - `queryRecords(ctx, params)` → the SPEC §7.4 list result (shaped, password-redacted, fitted to `maxResultBytes`); `getRecord(ctx, {table, sysId, fields?, displayValue?, fullFields?})` → one shaped record. `incident_search` can call `queryRecords` with a query built by `src/validation` (`condition`/`joinAnd`). Also `fitList`, `resultBase`, `resolveLimit`, `shapeOptions`, `secretFields`, `displayMode` from `common.ts`; `readTableSchema`, `lookupFields` from `schema.ts`.
  - `servicesFor(await ctx.instance.client())` (`src/sn/services.ts`) → `{classifier, choices}`: the per-instance `TableClassifier` and `ChoiceCache`. **`choices.resolve(table, field, label)`** maps a label to a value and now walks the class hierarchy (`incident.priority` → `task`); `choices.choices(table, field)` lists them. M11 can use `classifier.classify` from the same place.
  - `resolveReference(client, {table, matchFields, displayField?}, input, argument)` (`src/sn/references.ts`) is unchanged; `record_lookup` is its first caller. ServiceNow silently ignores unknown query fields, so build domain queries from fixed field names.
- Tests: 1111 pass (3 skipped: POSIX-only), 98.1% lines overall, `src/tools/generic` 98.2%. `test/helpers/generic.ts` (`createGenericEnv`) runs the real MCP server over a MockAgent route with a small synthetic hierarchy and dictionary; handlers are added with `env.on(url => json(...))`. The registry, serve and HTTP tests now expect 13 tools. lint, format, typecheck, build pass.
- `npm run pdi:generic` (`scripts/pdi-generic.ts`): host-locked, GET-only, prints counts, field names and error codes only (no record values); stops on the first auth failure.
- **SPEC follow-ups found at M10 (need the owner's approval; none proposed yet):** (1) §8.2 `attachment_download`: the 1 MiB default `maxBytes` can't succeed past `limits.maxResultBytes` (256 KiB); say so, or raise the limit for this tool. (2) §8.2 `table_aggregate`: document the `orderBy` shape (sorted by switchboard, since the PDI ignores `sysparm_orderby`) and the `having` format. (3) §7.6: choices inherit along the class hierarchy. (4) §8.2 `record_lookup`: dictionary check first, `name` fallback, error when there is no number or display field. (5) §8.2 `table_query`/`table_aggregate`: ServiceNow ignores unknown query fields; decide whether to validate query fields against the dictionary. (6) §6.3 item 1: redaction of dot-walked password paths is best effort. (7) §8.1 `instance_check` still shows `user=<id>` (SPEC 1.8 leftover).
- Not verified: non-admin behaviour (`sys_dictionary`/`sys_journal_field` readability; the password lookup fails closed) is for the M26 least-privilege check; no attachment over 200 KB was downloaded.

**Merge (2026-11-22, main session):** M10 committed as `f1cbbaa`; M11 (`8bb770f`, fast-forward) and M12 (`a201079`) merged into `main`. Conflicts in `src/tools/index.ts` (both registrations kept) and PLAN.md (PDI rows and handoff notes from both kept). M11's `pdi-generic-write.ts` has no npm script; run it as its note says.

**SPEC 1.10 (approved by the owner and applied 2026-11-22, before M13):** all seven M10 and five M11 follow-ups. Owner's choices: generic ATF writes keep `atf` + `elevated`; `attachment_download` default `maxBytes` lowered to 262144 with `limits.maxResultBytes` named as the real cap; unknown query fields are only warned about in the `table_query`/`table_aggregate` descriptions (no dictionary check). Code: `src/tools/generic/attachments.ts` (default + description), `src/tools/generic/aggregate.ts` (description sentence), one new test for the default in `test/unit/tools/generic/journal-attachments.test.ts`. `UPDATE_SET_MISMATCH` is in §7.7 now but has no code until M16. Tests: 1230 pass (4 skipped); typecheck, format, build pass; lint passes (after the merged worktrees were removed). Not committed.

**Next session should:** read this file and CLAUDE.md, then start **M14** (catalog, approvals, knowledge). `src/tools/itsm/` (M12) and `src/tools/change/common.ts` (`chgCall`, for SN-style APIs) hold `resolveRecordId`, `buildTaskBody`, `writeRecord` and `searchTasks`, which change tools can reuse.

**Last session (2026-11-22, M9):** Streamable HTTP transport and `token` CLI done; SPEC 1.7 (loopback Host alias) applied. Committed as the M9 commit. No PDI contact (M9 has no PDI check).
- `src/server/http-guards.ts` (pure: `createToken`/`hashToken`/`tokenId`, `parseBearer`, `BearerVerifier`, `isLoopbackHost`/`isWildcardHost`/`hostHeaderFor`/`hostAllowed`, `originAllowed`, `RateLimiter`; defaults 127.0.0.1:8765 `/mcp`, 1 MiB, 10/s burst 20). `src/server/http.ts` (`checkHttpOptions` = SPEC §2.4 bind rules; `startHttp(factory, options)` → `{ url, port, close }`; guards then `toNodeHandler(createMcpHandler(...))`). `src/config/write.ts` (`updateConfigFile`). `src/cli/token.ts` (`runTokenCreate/List/Revoke`); `main.ts` wires `token create|list|revoke` (each with `--config`/`--env-file`) and the HTTP serve flags. `serve.ts` checks the bind rules right after loading the config (before any instance is contacted) and refuses HTTP-only flags with `--transport stdio`.
- Dependency: `@modelcontextprotocol/node` **2.1.2** (pinned; see Decisions log).
- Tests: 1058 pass (3 skipped: POSIX-only), 98.6% lines. `test/unit/server/http.test.ts` uses real loopback sockets; the SDK client gets its own undici `Agent` (the global MockAgent blocks the global dispatcher) and raw requests use `node:http`. Not tested live: the TLS (`node:https`) path, because Node can't mint a test certificate without a new dependency or openssl; only the flag handling is tested. lint, format, typecheck, build pass.
- `npm run smoke:http` (no network beyond loopback): `token create` on a temp config → `serve --transport http --port 0` → 401 without a token → SDK client on both eras. Passed: 2026-07-28 and 2025-11-25.
- **For M10+:** nothing transport-specific; tools stay transport-neutral.

**SPEC 1.7 (approved by the owner and applied 2026-11-22):** §2.4 loopback binds also accept `localhost`, `127.0.0.1` and `[::1]` with the bound port; non-loopback binds stay exact. Implemented in `allowedHostHeaders` with tests.

**SPEC 1.8 (approved by the owner and applied 2026-11-22):** §2.1 protocol versions confirmed on HTTP and the `@modelcontextprotocol/node` version line noted ("pin exact minor versions" now reads "pin exact versions"); §2.4 wildcard binds refused, the check order and status codes, token ids / revoke by prefix / restart to apply / tokens need a config file, CORS out of scope for v1; §8.1 `gs.getUserID()` verify marker dropped. No code change (all already implemented).
- Small leftover for the next SPEC change (not proposed yet): the §8.1 `instance_check` row still shows the role query as `user=<id>`; §4.5 and the code use `user=<id>^state=active` (SPEC 1.6).

_(Done: M10 ran next; see the M10 note above.)_


**Earlier session (2026-11-22, M8):** MCP server, stdio, tool framework and meta tools done; SPEC 1.5 and 1.6 applied; **PDI check passed** (read-only; Platform facts and the PDI table; re-run after the 1.6 `state=active` change). Committed as the M8 commit.
- `src/server/`: `define-tool.ts` (`defineTool`, `instanceInput`, `ToolContext.gate()`, `GateStop`), `execute.ts` (pipeline: parse → instance → gate → handler → envelope → audit; 403 role hint), `results.ts` (success/confirmation/error envelopes, `maxResultBytes`, `toSnError`), `runtime.ts` (`createRuntime`: per-instance tier state, lazy cached client, roles; `defaultClientFactory` = resolveAuth → provider → `SnClient`), `roles.ts` (`discoverRoles`, shared budget), `create-server.ts` (`buildRegistry`, `createServerFactory`, capability detection, MRTR mapping), `stdio.ts` (`serveStdio`). `src/permissions/roles.ts` (pure role logic) + a `missing_role` step in `filterTools`. `src/sn/identity.ts` (`readCurrentUser`, `readUserRoles`, shared by discovery and `instance_check`). `src/tools/meta/*`, `src/tools/index.ts` (`ALL_TOOLS`). `src/cli/serve.ts`; `serve` is the default command.
- Config: top-level `roleFilter` (default on); env mode reads `SWITCHBOARD_ROLE_FILTER`. `SnRequestOptions.retryUnauthorized`.
- Tests: 958 pass (3 skipped: POSIX-only), 98.8% lines; `src/permissions/**` still at 100%. `test/helpers/mcp.ts` runs the real factory under `serveStdio` over `InMemoryTransport` with the SDK client (`era: 'modern' | 'legacy'`, optional elicitation handler). `test/unit/server/define-tool.test.ts` asserts the real registry against `test/fixtures/spec-catalog.ts`. lint, format, typecheck, build pass.
- Scripts: `npm run smoke:stdio` (no network) and `npm run pdi:serve` (host-locked, read-only, stops on the first auth failure before starting the server; prints no user identity values).
- **For M9:** `createServerFactory(registry, runtime)` is transport-neutral; pass it to the SDK's HTTP handler. `callEnvironment` already reads capabilities from the per-request envelope.
- **For M10+ tools:** define with `defineTool` (the shared `instanceInput` is required), add the module to `src/tools/index.ts`, and the SPEC-catalogue test checks name/group/tier. Generic writes use `tier: 'by_table'` and call `ctx.gate({ tiers, alwaysConfirm, summary })` after classifying the table; a classifier per instance is not wired yet (add `TableClassifier` to `InstanceRuntime` in M11).
- **SPEC 1.6 (all five M8 follow-ups approved by the owner and applied 2026-11-22):** §2.1 protocol versions confirmed on stdio (new marker: verify the same on HTTP at M9); §6.5 capability accessor and form-mode rule; §4.5 inherited roles confirmed and the query adds `^state=active`; §7.7 `CREDENTIALS_UNRESOLVED` and `INTERNAL_ERROR`; §8.1 `instance_list` fields and the `instance?` filter. Code and tests updated to match.
- Still open in §8.1: `instance_check`'s `gs.getUserID()` "[verify on a PDI]" marker, although M3 and M8 both confirmed it. Propose dropping it in the next SPEC change.

**Next session should:** read this file and CLAUDE.md, then start **M9** (SPEC §2.4, §12.6), including the §2.1 HTTP protocol-version check.

**Last session (2026-11-22, M7):** permission engine done; **PDI check passed** (read-only; see Platform facts). Committed as `e74f788`.
- `src/permissions/`: `production.ts` (`productionBlock`, `productionLabel` = "PRODUCTION instance <alias>", `ALLOW_PRODUCTION_ELEVATED_FLAG`), `tiers.ts` (`resolveTierState`/`resolveAllTierStates` → `{active, blocked}` per instance; `assertTiers(state, [...])` throws `TIER_DISABLED`/`PRODUCTION_BLOCKED` with hints; `WRITE_CAPABLE_TIERS`), `classifier.ts` (`TableClassifier` per instance: `classify(table, {variableValueDocument?})`, `hierarchy(table)`, `passwordFields(table)`; `deniedTableError`), `confirm.ts` (`ConfirmationService.check()` → decision; `confirmationRequired`, `formatSummary`, `ALWAYS_CONFIRM_TOOLS`, `CONFIRMATION_DESCRIPTION_NOTE`), `profiles.ts` (`TOOL_GROUPS`, `PROFILE_RULES`, `filterTools` → `{visible, hidden}`).
- Tests: 821 pass (3 skipped: POSIX-only); `src/permissions/**` at 100%. `test/fixtures/spec-catalog.ts` is the SPEC §8/§11.6 catalogue (113 tools: name, group, lowest tier); M8+ can assert the real registry against it. lint, format, typecheck, build pass.
- `scripts/pdi-classify.ts` + `npm run pdi:classify` (host-locked, GETs on `sys_db_object`/`sys_dictionary` only, stops on the first auth failure). Kept in the repo so the check can be re-run.
- **For M8 (MCP SDK v2, from https://ts.sdk.modelcontextprotocol.io/v2/migration/support-2026-07-28 and https://modelcontextprotocol.io/specification/2026-07-28/basic/patterns/mrtr):** a tool handler returns `inputRequired({ inputRequests: { confirm: inputRequired.elicit({...}) }, requestState })`; on re-entry read `ctx.mcpReq.inputResponses` (per round, not accumulated; `acceptedContent(responses, key, schema)` / `inputResponse(...)`) and `ctx.mcpReq.requestState()` (raw string when no `ServerOptions.requestState.verify` hook is set; switchboard verifies it itself). On 2025-era connections the SDK's **legacy shim** (on by default) sends a real `elicitation/create` and re-enters the handler; a client without the elicitation capability gets a clean refusal as an **isError** tool result. So M8 must check the client's elicitation capability itself (per request on 2026-07-28 via request `_meta`; from `initialize` on 2025-era) and pick the token fallback when it is absent. **Still to verify at M8:** the exact SDK accessor for the client's declared capabilities, and the `inputRequired.elicit` parameter shape (map `FormElicitation` onto it).
- Wiring for M8: per instance one `TableClassifier(client)`; one `ConfirmationService` per process; `resolveAllTierStates(config.instances, { allowProductionElevated, readOnly: loaded.readOnly, configSource: loaded.source.kind })`; `filterTools(defs, { profiles, tierStates })`; pipeline = `assertTiers` → `confirmationRequired` → `check()`.
- **SPEC follow-ups (approved by the owner and applied as SPEC 1.4, 2026-11-22):** (1) §6.3: say the denylist and the elevated set include their extensions (all of them, not only `discovery_credentials`/`sysauto`), that ATF membership is by name, and that `cmdb_rel_ci` is matched by name (it is a root table); (2) §6.5: define the decline result `{status: "declined", summary}`, the derived key for `requestState`, and replace the "[verify at M6: SDK v2 MRTR/elicitation API]" marker with the API names above; (3) §9: write `identity (read tools only)` so it clearly applies to identity only; (4) §2.1's "[verify at M7: which versions SDK v2 negotiates]" belongs to M8 (the SDK is added there).

**Earlier session (2026-11-22, M6):** per-user OAuth done; **PDI check passed** (see Platform facts). The probe scripts stayed in the session scratchpad (not kept).
- `src/auth/oauth-user-pkce.ts`: PKCE pair + hex state, `authorizeUrl`, `isBrowserSafeUrl`, `listenForCallback` (one-shot loopback listener), `exchangeCode`, stored-record helpers, `loginWithBrowser`, `logout` (revocation), `createOAuthUserAuth` (per-user provider; `createAuthProvider` now builds it). `LoginError` codes: LOGIN_TIMEOUT / _ABORTED / _PORT_IN_USE / _STATE_MISMATCH / _DENIED / _BAD_CALLBACK / _NO_REFRESH_TOKEN / _STORE_FAILED.
- `src/cli/main.ts` (commander; `login <alias> [--no-browser]`, `logout <alias> [--no-revoke]`, both with `--config`/`--env-file`), `login.ts`, `logout.ts`, `instance.ts` (config → instance → credential store → `AuthContext`), `io.ts`, `browser.ts` (the only process spawn). `src/bin.ts` runs `cli/main`. `sn/urls.ts` gained `oauthRevokeUrl` and the `/oauth_revoke_token.do` prefix.
- Tests: 723 pass (3 skipped: POSIX-only). The listener tests use real `127.0.0.1` sockets via `node:http` (the global MockAgent covers undici only). RFC 7636 Appendix B vector checked. lint, format, typecheck, coverage gates and build pass. `browser.ts` has only its refusal path tested (a real call would open a browser).
- Docs used: SN-OAUTHCODE (Brazil), `t_CreateEndpointforExternalClients`, `oauth-auth-code-flow-state-parm`, `t_RevokeOAuthToken`. No doc page describes Public Client for inbound entities; the PDI dictionary did (Platform facts).
- Tooling note: in this session, unicode escape sequences typed into tool input were turned into literal characters. The new files were scanned for stray control characters; they use `String.fromCharCode` or `\p{...}` classes instead.
- **SPEC follow-ups after the PDI check (need approval):** drop the §4.1 `[verify on a PDI]` markers for `oauth_user` (PKCE fields found; the loopback redirect and secret-less exchange once confirmed) and the §4.3 step 5 `[verify]` (endpoint documented: `oauth_revoke_token.do?token=`, no auth).

**M6 owner setup used for the PDI check (done 2026-11-22; keep for the README):**
1. PDI › System OAuth › Application Registry › New › "Create an OAuth API endpoint for external clients". Name `switchboard-cli`. **Redirect URL** exactly `http://127.0.0.1:8766/callback`. Check **Public Client**. Add the **`useraccount`** auth scope. Leave OAuth Application User empty (the person who signs in is the identity). Save and copy the Client ID (the generated secret is not used).
2. In `.env` add `SN_PKCE_CLIENT_ID=…` (keep the M5 `SN_CLIENT_ID` as is).
3. Run (opens the default browser; sign in and click Allow): `node dist/bin.js login pdi --config <scratchpad>/pdi-oauth-user.json --env-file .env`. The config is `{"instances":{"pdi":{"url":"https://dev437542.service-now.com","environment":"development","auth":{"mode":"oauth_user","clientId":"env:SN_PKCE_CLIENT_ID","redirectPort":8766},"tiers":[]}}}` (no secrets; recreate it if the scratchpad was cleared). Expect "Signed in to pdi (…) as <user_name>". The refresh token goes to Windows Credential Manager (`switchboard` / `pdi:refresh`).
4. Then `node dist/bin.js logout pdi --config … --env-file .env` → "Signed out of pdi: … revoked". Record both in Platform facts.
5. If the code exchange is rejected (AUTH_FAILED), the instance may want `client_secret` even for a public client (`glide.oauth.pkce.skip_client_secret_validation=false`). Don't change that property. Add `"clientSecret": "env:SN_PKCE_CLIENT_SECRET"` to the config, put the entity's secret in `.env`, and try once more. Record which one worked.

**Earlier session (2026-11-21/22, M5):** OAuth password and client-credentials grants, token cache, keychain/file store done; **PDI check passed** for both grants.

**M5 PDI result (2026-11-22):** first runs got 403 from the Table API with a valid Bearer token; the owner added the `useraccount` **auth scope** to the `switchboard` OAuth entity and both grants then passed (see Platform facts). `pdi-smoke` gained `--debug` (path/status per request) and logs ServiceNow's redacted `snError`. **For M22/M23:** `doctor` should hint "add the useraccount auth scope to the OAuth entity" on an OAuth 403 for a basic Table API read, and the README setup steps must include it.
- `src/auth/`: `oauth-token.ts` (token endpoint via `SnClient`, response checks, rejection marker), `token-cache.ts` (single-flight, 60 s skew, 401 dedupe by rejected header, 30 s 401 rate limit, unregisters replaced tokens), `oauth-password.ts`, `oauth-client-credentials.ts`, `oauth-common.ts` (`AuthContext`, login latch), `credential-store.ts` (`openCredentialStore` auto/keychain/file), `keychain.ts`, `file-store.ts`, `accounts.ts`. `createAuthProvider(auth, ctx)` now takes an `AuthContext`.
- `src/sn/client.ts` passes the sent header to `onUnauthorized`; `src/logging/redact.ts` adds `unregisterSecret`.
- `scripts/pdi-smoke.ts` takes `--mode basic|oauth_password|oauth_client_credentials`; OAuth tokens stay in memory (no store), so nothing is left behind.
- Tests: 641 pass (3 skipped: POSIX-only file modes). `src/auth` at 98% lines. lint, format, typecheck, build pass.
- Docs used: SN-OAUTHPARAMS (Brazil and Yokohama), the Brazil client-credentials pages (`configure-an-oauth-client-credential-grant`, `create-cc-sys-prop`, `add-oauth-application-user`) and `t_RevokeOAuthToken` (`oauth_revoke_token.do?token=…`, for M6 logout).
- PDI (read-only, Basic auth): OAuth properties and `oauth_entity` fields, see Platform facts.
- **Not wired yet:** nothing calls `openCredentialStore` outside tests. M8 `serve` wires config → store → `SecretResolver({ keychain: store })` → providers. `AUTH_FAILED` carries `data.rejected: true`, which also shows in a tool error payload (harmless).
- **For M8** (from https://modelcontextprotocol.io/docs/2026-07-28/develop/build-server): use `serveStdio(factory)` from `@modelcontextprotocol/server/stdio`; the factory must return a fresh `McpServer` per call (it answers `server/discover` and falls back to the 2025-era `initialize`). A hand-wired `StdioServerTransport` serves 2025-era clients only. Check with the Inspector CLI using `--protocol-era modern` and again with `--protocol-era legacy`.

**Owner setup used for the M5 PDI check (done 2026-11-22; keep for the README):**
1. PDI › System OAuth › Application Registry › New › "Create an OAuth API endpoint for external clients". Name `switchboard`; let the client secret be generated. Set **OAuth Application User** (field `user`; add it to the form via Configure › Form Layout if hidden) to the dedicated `switchboard` integration user. **Add the `useraccount` auth scope** (without it, tokens are issued but REST calls get 403). Save, then copy the Client ID and Client Secret.
2. System Properties (`sys_properties.list`) › New: name `glide.oauth.inbound.client.credential.grant_type.enabled`, type `true | false`, value `true`. Only the client-credentials grant needs it; it enables that grant instance-wide.
3. In `.env` add `SN_CLIENT_ID=…` and `SN_CLIENT_SECRET="…"` (quoted; see the `#` lesson from M3). Keep `SN_USERNAME`/`SN_PASSWORD`: the password grant uses them.
4. Tell Claude. It runs `npm run pdi:smoke -- --mode oauth_password`, then `-- --mode oauth_client_credentials` (read-only; one token request each; stops after any 401).

**SPEC 1.5 (approved by the owner and applied 2026-11-22):** the role-aware tool list (§2.5 step 3, §3.2 `roleFilter`, §4.5 role discovery, §6.2 `requiredRoles` rule, §6.6, §7.7 403 hint, §8.1 `permissions_describe` fields, §15.3 check). Defaults kept: roles read once at startup, filter on by default (shared modes too), 5 s budget. Built in M8.

**Anthropic tool-guidance proposal: declined by the owner (2026-11-22).** None of the seven items is adopted (not the reworking ones, consolidation and `response_format`, nor the additive ones: an eval milestone, example-bearing validation errors, a longer description cap). Annotations and truncation hints were already in the SPEC. Build to the SPEC as written.

**SPEC 1.3 (approved and applied 2026-11-22):** (a) §4.1 `oauth_user` row: replace the `[verify on a PDI]` note with "confirmed on the PDI 2026-11-22: entity needs Public Client and the `useraccount` auth scope; loopback redirect accepted"; (b) §4.1 token-request sentence: public clients omit `client_secret` (confirmed); (c) §4.3 step 5: revoke = `GET {url}/oauth_revoke_token.do?token=<refresh token>` (t_RevokeOAuthToken, no auth), add t_RevokeOAuthToken to §0; note it does not end access tokens already issued. Plus a changelog row.

**Earlier session (2026-11-21, M4):** ServiceNow HTTP client and Basic auth done; PDI smoke check passed.
- `src/sn/`: `urls.ts` (templates, branded `SnUrl`, origin + prefix assertion), `errors.ts` (`SnError` with `toPayload()`, `mapHttpError`, redacted ServiceNow detail), `retry.ts` (pure policy: connect/inflight/fatal classification, Retry-After, full-jitter backoff), `client.ts` (`SnClient.request/get`), `shape.ts` (`shapeRecord`, `fitToSize`), `paging.ts` (`tableListParams`, `listRecords`, `nextOffset`, `clampLimit`), `choices.ts` (`ChoiceCache`, 1 h TTL, single-flight, failures not cached), `references.ts` (`resolveReference`).
- `src/auth/`: `provider.ts` (`AuthProvider`, `createAuthProvider`; OAuth modes throw "not implemented yet" until M5/M6), `basic.ts` (registers the password and the base64 pair with the redactor; never retries a 401).
- Tests: 574 pass in total (137 new), `src/sn` at 100% lines. `test/helpers/mock-sn.ts` now provides `createMockSn()` (own MockAgent, injected sleep/random) and `fakeAuth()`. lint, format, typecheck, build pass.
- PDI: `npm run pdi:smoke` succeeded read-only; see Platform facts.
- **Not done / for later:** `instance_check` itself is an M8 tool; the smoke script is its prototype. Nothing calls `ChoiceCache`/`resolveReference` yet (M12+).

**Earlier session (2026-11-21, M3):** Input validation done, including the optional read-only PDI check.
- `src/validation/`: `errors.ts` (`ValidationError`, codes VALIDATION_ERROR / FIELD_FORBIDDEN, names the argument), `identifiers.ts` (§10.1), `encoded-query.ts` (§10.2 tokeniser, operator allow-list, `javascript:` allow-list, `freeTextQueryValue`, `condition`, `joinAnd`), `fields.ts` (§10.3 + §6.4), `paths.ts` (§12.3 `resolveUploadPath`, `readContainedFile`).
- Tests: 437 pass in total (246 new). `validation/**` is at 100% (one defence-in-depth block in `encoded-query.ts` is marked `v8 ignore` because the tokeniser already makes it unreachable; comment explains). Directory-link tests use junctions so they run on Windows; the file-symlink escape test runs only where the OS allows creating file symlinks. lint, format, typecheck, build pass.
- **PDI check: done** (second run). First run: the probe (scratchpad only, not kept) sent one read-only request (`GET /api/now/stats/sys_user`, Basic auth from `.env`, host-locked to the PDI) and got **401**. Per CLAUDE.md it stopped immediately; no retries. **Cause (found 2026-11-21, booleans-only check, no values printed):** `.env` is the right file, its values are not the `.env.example` placeholders, and `SN_USERNAME` parses exactly as written. `SN_PASSWORD` contains an unquoted `#`; Node's dotenv parser (behind `--env-file`, `process.loadEnvFile` and `util.parseEnv`) treats it as the start of a comment, so a truncated password was sent. One failed attempt only. After the owner quoted the password, the re-run (about 95 read-only Aggregate API count queries, host-locked) succeeded; results are in Platform facts. Nothing in code had to change.
- Probe design for the re-run: (1) `sys_id=javascript:gs.getUserID()` count must be 1; (2) for each date helper H, count(`sys_created_on<H`) + count(`sys_created_on>=H`) must equal the total, compared with a baseline of a non-existent helper; (3) caret: compare counts of `active=true^^ORactive=false`, `active=true^^active=false` with `active=true`/`active=false`. Use the Aggregate API (`/api/now/stats`) with `sysparm_count=true`.

**Earlier session (2026-11-21, M2):** Config, secret references, logging and redaction done. No PDI contact.
- `src/config/`: `errors.ts` (`ConfigError`, codes `CONFIG_NOT_FOUND` / `_PARSE_ERROR` / `_INVALID` / `_INLINE_SECRET` / `_SECRET_UNRESOLVED`; issues are JSON path + message, never values), `schema.ts` (full §3.2 schema plus the §5.1 URL rules), `paths.ts`, `load.ts` (`loadConfig`, `validateConfig`; env-mode errors name the variable, e.g. `SN_INSTANCE_URL`), `secrets.ts` (`SecretResolver`, `resolveAuth`; resolved secrets are registered with the redactor; `KeychainReader` interface for M5).
- `src/logging/`: `redact.ts` (100% coverage), `logger.ts` (JSON lines to stderr, levels, child loggers, `audit()` with a fixed field allow-list, optional 0600 append file with stderr fallback).
- Tests: 191 pass (1 POSIX-only file-mode test is skipped on Windows). 97.5% lines overall. Gates are in `vitest.config.ts` (85% overall; 100% for `redact.ts`, `validation/**`, `permissions/**`); CI runs `npm run test:coverage`. lint, format, typecheck and build pass.
- The M2 verify test: `test/unit/logging/logger.test.ts` › "a known secret never appears in log output" (stderr and file, all levels, errors with causes, Headers, child fields, audit lines).
- **SPEC 1.2:** the owner approved the five §3.1/§3.2 clarifications (strict JSON + strict objects; auth field names per mode; `defaultInstance` optional for one instance; env-mode alias `default`; `SWITCHBOARD_READ_ONLY` fail-safe values). SPEC.md updated with a changelog row.
- **Not wired yet:** nothing calls `loadConfig`/`resolveAuth` from the CLI; M4 (`auth/basic.ts`) and M8 (`serve`) do that.
- **Not committed:** M2 is uncommitted.


**Earlier session (2026-11-21, M1):** Scaffold done, committed as `03368a2`. package.json (exact-pinned devDeps), tsconfig (+ build config), eslint flat config (no `any`, no eval, no `child_process` in `src/tools`), prettier, vitest with global `MockAgent` + `disableNetConnect()` (`test/setup.ts`), LICENSE, README, CHANGELOG, CI (actions pinned by SHA: checkout v7.0.1, setup-node v7.1.0), `src/bin.ts` + `src/version.ts`, SPEC §2.2 folder skeleton with empty `index.ts` files. `lint`, `format`, `typecheck`, `test`, `build` all pass; `node dist/bin.js` prints the version. `git init` done; `git check-ignore .env` prints `.env`; `.env` is not in the staged set.
- **Not done:** the first commit (CLAUDE.md says commit only when the owner asks). Nothing is staged.
- **Heads-up:** my first `prettier --write .` reformatted PLAN.md and SPEC.md (markdown table padding etc.; no content change intended, but there was no git history to diff). Now excluded in `.prettierignore` with CLAUDE.md. Please skim the diff once committed.
- `docs:tools` is a placeholder script until M23. `scripts/` and `test/fixtures/` hold `.gitkeep`. CI also runs `npm run format`. `npm audit` is not in CI yet (M24).
- tsconfig uses `noUncheckedIndexedAccess` and `exactOptionalPropertyTypes` (stricter than SPEC asks).

**Previous session (2026-11-21, M0):** Wrote SPEC.md 1.0, PLAN.md, CLAUDE.md, `.gitignore`, `.env.example`. Confirmed the official docs for every core API (SPEC §0). Ran read-only metadata probes on the PDI with the dedicated integration user and recorded the results above. The probe scripts lived in the session scratchpad and were not kept. M4 adds a proper `scripts/pdi-smoke.ts`.

The owner then answered all open questions; SPEC is now 1.1 (see its changelog and §19).

**Owner to-dos:**
- Optional SPEC idea (needs approval): if `^^` is confirmed as a caret escape, free-text values could escape `^` instead of rejecting it.
- Decide later (M22/M23): `doctor` could warn about an unquoted `#` in env-file values, and the README should tell users to quote secrets in `.env`.
- Optional SPEC cleanup (needs approval): §4.1 `oauth_client_credentials` still carries a `[verify on a PDI]` marker although M5 confirmed it (property + OAuth Application User, plus the `useraccount` scope).
- Optional: add `SN_ENVIRONMENT=development` to `.env` so env mode stops treating the PDI as production.

- Decide on the Anthropic tool-guidance proposal above.
- At M20: set `sn_atf.runner.enabled = true` (ATF › Administration › Properties).
- At M26: pick a non-admin PDI user for the least-privilege check.
