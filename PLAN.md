# switchboard: Implementation Plan (living document)

> **Every session:** read this file first, then CLAUDE.md, then only the SPEC.md sections your milestone cites.
> Work on **one milestone**. Before ending, update: the milestone checklist, the Status block, the PDI tables, and the Handoff notes.

## Status

|                    |                                                                                                      |
| ------------------ | ---------------------------------------------------------------------------------------------------- |
| **Current phase**  | b) Core build                                                                                        |
| **Next milestone** | **M4: ServiceNow HTTP client and Basic auth**                                                        |
| **Blockers**       | None for M4. Before M5: OAuth app on the PDI (owner). At M20: owner enables `sn_atf.runner.enabled`. |
| **Spec version**   | 1.2 (2026-11-21), M2 config clarifications approved                                                  |
| **Open questions** | None (SPEC §19 all resolved)                                                                         |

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

#### M4: ServiceNow HTTP client and Basic auth · L · Opus 5.5 / high

Goal: SPEC §7 and the `basic` mode of §4.

- [ ] `sn/urls.ts` (fixed templates, origin and prefix assertion), `sn/client.ts` (undici, timeouts, no redirects, JSON/non-JSON detection)
- [ ] `sn/retry.ts` (GET-only retry policy; POST/PATCH/DELETE rules; `TIMEOUT_UNKNOWN_OUTCOME`)
- [ ] `sn/errors.ts` (SPEC §7.7 mapping), `sn/shape.ts` (display-value compaction, truncation, size cap), `sn/paging.ts`
- [ ] `sn/choices.ts` and `sn/references.ts` (caches, label → value, reference resolution)
- [ ] `auth/provider.ts`, `auth/basic.ts`
- [ ] `scripts/pdi-smoke.ts`: a read-only, PDI-host-locked smoke check through the new client (`sys_user` me + roles)
- Files: `src/sn/*`, `src/auth/provider.ts`, `src/auth/basic.ts`, `scripts/pdi-smoke.ts`, tests
- Verify: unit tests with MockAgent; **PDI check:** `pdi-smoke` succeeds read-only. Record `instance_check` prerequisites (the `gs.getUserID()` constant query) in Platform facts.

#### M5: OAuth password and client-credentials grants, token cache, keychain · M · Opus 5.5 / high

Goal: SPEC §4.1–4.2 (non-interactive OAuth).

- [ ] Confirm `@napi-rs/keyring` is maintained, MIT-compatible and prebuilt for win/mac/linux; add it as an **optionalDependency** (decision already made, SPEC §2.1)
- [ ] `auth/oauth-password.ts`, `auth/oauth-client-credentials.ts`, `auth/token-cache.ts` (single-flight refresh), `auth/keychain.ts` + `auth/file-store.ts` with `credentialStore` = auto | keychain | file (SPEC §4.2)
- [ ] Owner setup checklist (in Handoff notes): OAuth application registry entry on the PDI; client-credentials property **[verify]**; put `SN_CLIENT_ID`/`SN_CLIENT_SECRET` in `.env`
- Files: `src/auth/*`, tests
- Verify: unit tests (expiry, 401 → one refresh, concurrent refresh); **PDI check:** both grants obtain a token and call `sys_user` me (read-only).

#### M6: Per-user OAuth (authorization code + PKCE) · M · Opus 5.5 / high

Goal: SPEC §4.3–4.4.

- [ ] `auth/oauth-user-pkce.ts` (verifier/challenge, state, loopback listener, exchange, storage)
- [ ] `cli/login.ts`, `cli/logout.ts` (minimal commander wiring)
- [ ] Owner setup: PKCE-enabled OAuth entity with redirect `http://127.0.0.1:8766/callback` **[verify PKCE/public-client options]**
- Files: `src/auth/oauth-user-pkce.ts`, `src/cli/{main,login,logout}.ts`, tests
- Verify: unit tests (state mismatch, timeout, code exchange); **PDI check:** the owner runs `switchboard login pdi` in their own browser (Claude never types the password), then a read-only `sys_user` me call shows the owner's identity.
- Note for later: the least-privilege check with a second, non-admin PDI user (SPEC §15.3) runs at M26. The owner picks the user then.

#### M7: Permission engine · L · Opus 5.5 / high

Goal: SPEC §5, §6, §9.

- [ ] `permissions/tiers.ts`, `permissions/production.ts` (incl. `--allow-production-elevated`)
- [ ] `permissions/classifier.ts` (denylist, elevated set, ATF set, CMDB hierarchy, `sys_metadata` rule, fail-closed, cache)
- [ ] `permissions/confirm.ts` (HMAC tokens, single use, expiry) + MRTR elicitation path **[verify SDK v2 API]**
- [ ] `permissions/profiles.ts` (groups and profiles; SPEC §9 counts as a unit-test assertion)
- Files: `src/permissions/*`, tests (100% coverage)
- Verify: unit tests. **PDI check (read-only):** classify a sample (`incident`, `cmdb_ci_server`, `cmdb_rel_ci`, `sys_script_include`, `sys_atf_step`, `sys_properties`, `sys_ui_policy`, a `u_`/`x_` table if present) and record in Platform facts.

#### M8: MCP server, stdio transport, tool framework, meta tools · M · Opus 5.5 / high

Goal: SPEC §2.3–2.5, §7.7 result envelope, §8.1.

- [ ] Add `@modelcontextprotocol/server` (v2, pinned); confirm supported protocol versions and record them
- [ ] `server/define-tool.ts`, `server/results.ts`, `server/create-server.ts` (registration filter, sorted order), `server/stdio.ts`, `cli/serve.ts`
- [ ] Tools: `instance_list`, `instance_check`, `permissions_describe`
- [ ] In-process MCP client test (list and call tools; error envelope; confirmation result shape)
- Files: `src/server/*`, `src/cli/serve.ts`, `src/tools/meta/*`, tests
- Verify: tests; MCP Inspector against `dist/bin.js` (stdio) locally; **PDI check:** `instance_check` on the PDI.

#### M9: Streamable HTTP transport · M · Opus 5.5 / high

Goal: SPEC §2.4, §12.6.

- [ ] `server/http.ts` via `@modelcontextprotocol/node` (loopback default, bearer hash check, Host/Origin checks, size and rate limits, `--allow-remote` rules)
- [ ] `cli/token.ts` (create/list/revoke; show once; store hash)
- Files: `src/server/http.ts`, `src/cli/token.ts`, tests
- Verify: tests (401 without token, wrong Host, disallowed Origin, oversize body); a manual Inspector call over HTTP with a token.

### c) Generic tools

#### M10: Generic read tools · M · Sonnet 5.5 / medium

Goal: SPEC §8.2 read tools (10).

- [ ] `table_query`, `table_get`, `table_aggregate`, `table_schema`, `table_find`, `choice_list`, `record_lookup`, `journal_list`, `attachment_list`, `attachment_download`
- Files: `src/tools/generic/*`, tests
- Verify: unit tests per tool; **PDI check:** each tool read-only; fill in the PDI table.

#### M11: Generic write tools and attachments · M · Opus 5.5 / high

Goal: SPEC §8.2 write tools (5) with table-tier enforcement.

- [ ] `table_create`, `table_update`, `table_delete`, `attachment_upload`, `attachment_delete`
- [ ] Update-set discipline hook for `sys_metadata` targets (stub until M16; refuses on the Default set)
- Files: `src/tools/generic/*`, tests
- Verify: unit tests (every tier path, denylist, password fields, confirmation); **PDI check (writes):** create/update/delete a `[switchboard-verify]` incident and an attachment, then clean up.

### d) Domain modules (in the owner's priority order: ITSM → Developer → CMDB)

#### M12: Incident and problem · M · Sonnet 5.5 / medium

- [ ] SPEC §8.3 (6 tools) and §8.4 (5 tools)
- Files: `src/tools/incident/*`, `src/tools/problem/*`, tests
- Verify: unit tests; **PDI check:** read tools, plus create → note → resolve a `[switchboard-verify]` incident and link a test problem; clean up.

#### M13: Change · M · Sonnet 5.5 / medium

- [ ] SPEC §8.5 (9 tools); role hints on 403
- Files: `src/tools/change/*`, tests
- Verify: unit tests; **PDI check:** create a normal change, add a task, run a conflict check, read next states; list standard templates.

#### M14: Catalog, approvals, knowledge · M · Sonnet 5.5 / medium

- [ ] SPEC §8.6 (7 tools), §8.7 (5 tools) including the KM API → Table fallback
- [ ] Investigate the KM API's HTTP 400 on the PDI (plugin vs parameters); record it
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

#### M19: CMDB · M · Sonnet 5.5 / medium

- [ ] SPEC §8.9 (9 tools); confirm the IRE payload/data-source parameter and the `discovery_source` value
- Files: `src/tools/cmdb/*`, tests
- Verify: unit tests; **PDI check:** class list/describe; upsert a `[switchboard-verify]` `cmdb_ci_linux_server`, relate it, update it, delete the relation, then delete the CI via `table_delete`.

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
| Knowledge REST API (`/api/sn_km_api/knowledge/articles`)                                                                     | **no**        | 2026-11-21 | HTTP 400, empty body; investigate at M14                                                                                                                                                                                                             |
| Flow tables `sys_hub_flow`, `sys_flow_context`, `sys_hub_*_instance_v2`, `sys_flow_log`                                      | yes (exist)   | 2026-11-21 | Link fields to verify at M18                                                                                                                                                                                                                         |
| Integration user's roles                                                                                                     | no            |            | Check at M4 (`instance_check`)                                                                                                                                                                                                                       |
| Boolean/`template_value` encoding in step values                                                                             | no            |            | M20                                                                                                                                                                                                                                                  |
| `sys_update_xml` name format; current-update-set preference                                                                  | no            |            | M16                                                                                                                                                                                                                                                  |
| `javascript:gs.*` helpers in the allow-list (all 44 date helpers + `getUserID`)                                            | yes           | 2026-11-21 | Aggregate API counts on `sys_user` (644 users with `sys_created_on`). `sys_id=javascript:gs.getUserID()` → 1. A non-existent helper evaluates to empty (lt 0 / ge 644); every allow-listed helper gave a different, chronologically consistent boundary (e.g. created ≥ beginningOfLastYear 43, ≥ ThisYear 36, ≥ LastQuarter 14, ≥ daysAgo(1) 10). Hours/minutes helpers match "now", as expected with no users created in the last hour. A bad argument (`daysAgo('x')`) silently evaluates to about now, so the integer-only argument rule matters |
| `^^` in encoded queries                                                                                                     | partly        | 2026-11-21 | Evidence says `^^` is a literal caret, not a separator: `active=true^^ORactive=false` → 1 and `active=true^^active=false` → 1 (active=643, inactive=1); a separator would give 644 and 0. Not proven for string fields (no test data with `^`). switchboard still rejects `^` in free text and empty segments, which is safe either way |
| OAuth client-credentials property and PKCE options                                                                           | no            |            | M5/M6                                                                                                                                                                                                                                                |

---

## PDI verification table (one row per tool)

Columns: **Verified** yes/no · **Date** · **Notes**. Update as each milestone's PDI check runs.

| #   | Tool                   | Milestone | Verified | Date | Notes                              |
| --- | ---------------------- | --------- | -------- | ---- | ---------------------------------- |
| 1   | instance_list          | M8        | no       |      |                                    |
| 2   | instance_check         | M8        | no       |      |                                    |
| 3   | permissions_describe   | M8        | no       |      |                                    |
| 4   | table_query            | M10       | no       |      |                                    |
| 5   | table_get              | M10       | no       |      |                                    |
| 6   | table_aggregate        | M10       | no       |      |                                    |
| 7   | table_schema           | M10       | no       |      |                                    |
| 8   | table_find             | M10       | no       |      |                                    |
| 9   | choice_list            | M10       | no       |      |                                    |
| 10  | record_lookup          | M10       | no       |      |                                    |
| 11  | journal_list           | M10       | no       |      |                                    |
| 12  | attachment_list        | M10       | no       |      |                                    |
| 13  | attachment_download    | M10       | no       |      |                                    |
| 14  | table_create           | M11       | no       |      |                                    |
| 15  | table_update           | M11       | no       |      |                                    |
| 16  | table_delete           | M11       | no       |      |                                    |
| 17  | attachment_upload      | M11       | no       |      |                                    |
| 18  | attachment_delete      | M11       | no       |      |                                    |
| 19  | incident_search        | M12       | no       |      |                                    |
| 20  | incident_get           | M12       | no       |      |                                    |
| 21  | incident_create        | M12       | no       |      |                                    |
| 22  | incident_update        | M12       | no       |      |                                    |
| 23  | incident_add_note      | M12       | no       |      |                                    |
| 24  | incident_resolve       | M12       | no       |      |                                    |
| 25  | problem_search         | M12       | no       |      |                                    |
| 26  | problem_get            | M12       | no       |      |                                    |
| 27  | problem_create         | M12       | no       |      |                                    |
| 28  | problem_update         | M12       | no       |      |                                    |
| 29  | problem_link_incident  | M12       | no       |      |                                    |
| 30  | change_search          | M13       | no       |      |                                    |
| 31  | change_get             | M13       | no       |      |                                    |
| 32  | change_create          | M13       | no       |      |                                    |
| 33  | change_update          | M13       | no       |      |                                    |
| 34  | change_next_states     | M13       | no       |      |                                    |
| 35  | change_templates_list  | M13       | no       |      |                                    |
| 36  | change_task_create     | M13       | no       |      |                                    |
| 37  | change_conflict_check  | M13       | no       |      |                                    |
| 38  | change_conflict_status | M13       | no       |      |                                    |
| 39  | catalog_search         | M14       | no       |      |                                    |
| 40  | catalog_item_get       | M14       | no       |      |                                    |
| 41  | catalog_order          | M14       | no       |      |                                    |
| 42  | request_search         | M14       | no       |      |                                    |
| 43  | request_item_get       | M14       | no       |      |                                    |
| 44  | approval_list          | M14       | no       |      |                                    |
| 45  | approval_decide        | M14       | no       |      |                                    |
| 46  | kb_search              | M14       | no       |      | KM API returned 400 on 2026-11-21  |
| 47  | kb_article_get         | M14       | no       |      |                                    |
| 48  | kb_list_bases          | M14       | no       |      |                                    |
| 49  | kb_article_create      | M14       | no       |      |                                    |
| 50  | kb_article_update      | M14       | no       |      |                                    |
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
| 86  | cmdb_class_list        | M19       | no       |      |                                    |
| 87  | cmdb_class_describe    | M19       | no       |      |                                    |
| 88  | cmdb_ci_search         | M19       | no       |      |                                    |
| 89  | cmdb_ci_get            | M19       | no       |      |                                    |
| 90  | cmdb_ci_relations      | M19       | no       |      |                                    |
| 91  | cmdb_ci_upsert         | M19       | no       |      |                                    |
| 92  | cmdb_ci_update         | M19       | no       |      |                                    |
| 93  | cmdb_relation_add      | M19       | no       |      |                                    |
| 94  | cmdb_relation_delete   | M19       | no       |      |                                    |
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

**Last session (2026-11-21, M3):** Input validation done, including the optional read-only PDI check.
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

**Next session should:**

1. Read this file and CLAUDE.md. Read SPEC §4.1–4.2 and §7 only.
2. Do **M4**. Basic auth from `.env` works again (the password needed quoting because it contains `#`).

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
- Ask me to commit M3 when ready.

- Before M5: create an OAuth application registry entry on the PDI for switchboard; add `SN_CLIENT_ID`/`SN_CLIENT_SECRET` to `.env`. (M5's session walks through it.)
- At M20: set `sn_atf.runner.enabled = true` (ATF › Administration › Properties).
- At M26: pick a non-admin PDI user for the least-privilege check.
