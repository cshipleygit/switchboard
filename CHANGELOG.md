# Changelog

All notable changes to this project are documented here. Format: [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versioning: [SemVer](https://semver.org/).

## [Unreleased]

### Added

- Eval suite in `evals/` (SPEC 1.23, §15.4), not part of the npm package: the real server against an in-memory fake ServiceNow with synthetic data, and 10 tasks (incident search, work note, resolve, KB lookup with citation, normal change, and 5 guardrail tasks). `npm run eval` replays each task's reference calls with no model and runs in CI on every pull request; `npm run eval:model` runs Claude (Haiku 5.5 by default) through the Anthropic API by hand, with a pass rate, cost per run and a baseline check. `@anthropic-ai/sdk` is a dev dependency only.

- Optional OpenTelemetry tracing (SPEC 1.24, §12.4), off by default: `telemetry.otlpEndpoint` in the config or the standard `OTEL_EXPORTER_OTLP_ENDPOINT` sends traces to an OTLP/HTTP endpoint you run. One span per tool call with the audit line's fields, one child span per ServiceNow request with a path template (no table names, sys_ids, queries or values; the host only with `telemetry.includeInstanceHost`), and a `_meta.traceparent` from the client joins its trace. `@opentelemetry/api` is a new dependency; the SDK and exporter are optional dependencies, loaded only when tracing is on.
- `atf_test_run` (SPEC 1.25, tool 117): runs one ATF test through a temporary suite in switchboard's own scratch update set, switching the current update set back in the same call so the user's set records nothing (the run is started there too, since ServiceNow records a schedule for each CI/CD run). `atf_run_results` deletes the temporary suite after a finished run and keeps the results; each `atf_test_run` also sweeps up to 10 finished leftovers.
- Eval tracing: with `OTEL_EXPORTER_OTLP_ENDPOINT` set, each model-suite run is one trace with `gen_ai.*` token usage and cost per model call and the server's spans inside it; `evals/docker-compose.yml` starts a local Jaeger to view them.

### Changed

- The `confirmation_required` reply now tells the assistant that nothing was changed yet, to show the user the summary and stop, and that the user's original request does not count as agreement. The `confirmToken` input says it is only for after the user saw the summary and agreed. (In the first model eval run, Claude Haiku 5.5 sent the token back on a delete the user had never seen.)

## [1.0.0] - 2026-11-29

First stable release.

### Added

- Repository scaffold (TypeScript, ESLint, Prettier, Vitest, CI).
- Configuration loading and validation (config file or environment variables), secret references (`env:` / `keychain:`), structured stderr logging with redaction.
- Input validation for identifiers, encoded queries (with a `javascript:` allow-list), field maps and upload paths.
- ServiceNow HTTP client (fixed URL templates, timeouts, GET-only retries, no redirects, error mapping, result shaping, paging, choice and reference lookups) and Basic auth.
- OAuth password and client-credentials grants with an in-memory token cache (single-flight refresh, one refresh after a 401, no repeated logins after a rejection), and refresh-token storage in the OS keychain (`@napi-rs/keyring`, optional) or a restricted `credentials.json` file (`credentialStore`: auto, keychain or file).
- Per-user OAuth (`oauth_user`): `switchboard login <alias>` signs in through the system browser with the authorization code grant and PKCE (S256) on a one-shot `127.0.0.1` callback listener, and stores the refresh token; `switchboard logout <alias>` revokes it on the instance and deletes it. The server never opens a browser: without a sign-in, calls fail with `AUTH_REQUIRED`.
- Permission engine: tiers per instance (`read`, `write`, `cmdb_write`, `elevated`, `atf`, `ai`), production rules (`production.allowTiers`, `--allow-production-elevated`), table classification for generic writes (denylist, elevated set, `sys_metadata` descendants, ATF, CMDB; fails closed to `elevated`), confirmation by MCP elicitation or a signed single-use `confirmToken`, profiles, and a role-aware tool list (`roleFilter`).
- MCP server over stdio (protocol 2026-07-28, with 2025-era clients supported through the SDK) and Streamable HTTP (loopback by default, bearer tokens stored as hashes, Host and Origin checks, size and rate limits; `switchboard token create|list|revoke`).
- `http.allowedHosts` (SPEC 1.22): extra exact `host:port` values accepted as `Host` on a loopback HTTP bind, so a local container can connect as `host.docker.internal:<port>` while switchboard stays on `127.0.0.1`. Empty by default. A non-loopback bind with a non-empty list is refused at startup. The token, Origin check and limits are unchanged.
- Meta tools: `instance_list`, `instance_check`, `permissions_describe`.
- Generic table tools: query, get, aggregate, schema, find, choice lists, record lookup, journal, attachments (list, download, upload from allowed directories, delete), create, update and delete. Password fields are never written and always redacted.
- Domain tools for incident, problem, change (Change Management API), service catalog, requests and approvals, knowledge (with a Table API fallback when the Knowledge API is missing), users, groups and roles, CMDB (CMDB Instance API, IRE), update sets and CI/CD, developer artifacts, script search and system properties, Flow Designer (read only) and reporting.
- Update-set discipline for metadata writes: refuses the Default set (`DEFAULT_UPDATE_SET`) and reports where each change landed (`UPDATE_SET_MISMATCH`).
- Catalog authoring: `catalog_item_build`, `catalog_variable_set_build` (dry run first, with variables, containers, choices, variable sets, UI policies and client scripts) and `catalog_item_export`, plus a spreadsheet template in `docs/catalog-template/`.
- ATF: environment check, step config lookup, tests, steps (with step-output references and catalog variable names), suites, running suites through the CI/CD API, run status and results. `atf_suite_run` checks for a scheduled client test runner before starting a suite with UI steps (`ATF_RUNNER_MISSING`).
- CLI: `switchboard setup` (wizard for the instance config and Claude Desktop, Claude Code, Cursor and VS Code client configs), `doctor`, `tools`, `config validate|path`, and `runner` (opens the scheduled ATF client test runner).
- Packaging: npm package `@cshipleygit/switchboard-mcp`, MCP Registry `server.json`, a Docker image running as a non-root user, and a release workflow.
- Documentation: README, `docs/tools.md` (generated by `npm run docs:tools`), `SECURITY.md`, `CONTRIBUTING.md`.
- `examples/n8n-triage/`: config templates for a read-only and a write endpoint for n8n in Docker, and a README (design, why writes need approval, error handling, setup, limitations) with screenshots.
- `examples/n8n-triage/workflows/triage.json`: an n8n workflow that polls for new test incidents, drafts a triage note for one incident per run with `claude-opus-5-5` through four read tools, rejects a draft that cites a record no tool call returned, and stops polling after `AUTH_FAILED`. A person approves or rejects the draft on an n8n form behind Basic auth (24-hour limit). Only on Approve does it add that exact text as a work note, once, through a separate write endpoint, after reading the incident again: it refuses an incident without the `[switchboard-verify]` prefix or one that already has the note. Reject, timeout or anything else writes nothing. `npm run pdi:n8n-seed` creates and removes its synthetic incidents (development instance only).
- `examples/n8n-triage/workflows/error-handler.json`: the triage workflow's error workflow. It records the workflow, step, execution and error code of each failed run in an n8n data table and, when a write's outcome is unknown, says to check the incident's work notes before running it again.
- `n8n-node/`: **Switchboard Citation Check**, a custom n8n node (TypeScript) that passes an AI Agent draft only if every record number it cites came back from a tool call in the same run, with three outputs (Accepted, Rejected, Sign-in Failed). Same decision as the triage example's Check citations Code node, tested against its committed text. Not published (`private`).

### Security

- `attachment_upload`: an upload `path` is checked against `uploads.allowedDirs` as written before any filesystem call, so a path outside them no longer reveals whether the file exists, and a Windows UNC path is refused without opening an SMB connection.
- `npm run build` clears `dist` first, so files left over from deleted sources can't end up in the package. CI now runs `npm audit` and checks the `npm pack` contents.
