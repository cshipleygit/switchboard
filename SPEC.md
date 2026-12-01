# switchboard: Specification

**Package:** `@cshipleygit/switchboard-mcp` · **CLI:** `switchboard` · **License:** MIT · **Copyright:** Chance Shipley
**Spec version:** 1.25 · **Status:** Approved baseline (2026-11-21) · Changes require owner approval; see the changelog at the end.

switchboard is an open-source Model Context Protocol (MCP) server that lets AI assistants work with ServiceNow instances safely. It is read-only by default, aware of multiple instances, and permission-tiered.

Keywords used normatively: **MUST**, **MUST NOT**, **SHOULD**, **MAY**.
Items marked **[verify on a PDI]** are not yet confirmed in official docs or on the owner's PDI. The build session that implements them MUST confirm them (read-only) and record the result in PLAN.md's verification tables before relying on them.

---

## 0. Primary sources

All behaviour is based only on these official sources. Docs URLs without a release segment resolve to the latest release (**Brazil** at the time of writing). The owner's PDI runs **Australia Patch 7** (`glide.war` = `glide-australia-02-11-2026__patch7…`). Where Brazil docs and Australia behaviour differ, the PDI wins, and the difference is logged in PLAN.md.

**Supported ServiceNow releases:** the **latest two release families** (currently Australia and Brazil). Verification runs on the owner's PDI, so only its release is tested directly. When the PDI is upgraded, the PDI verification checklist (§15.3) is re-run and README's support statement is updated. Features documented only for the newer family are flagged in tool descriptions.

### ServiceNow (confirmed URLs)

| Ref            | API / topic                                                          | URL                                                                                                                                                             |
| -------------- | -------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SN-TABLE       | Table API                                                            | https://www.servicenow.com/docs/r/api-reference/rest-apis/c_TableAPI.html                                                                                       |
| SN-AGG         | Aggregate API (`/api/now/stats`)                                     | https://www.servicenow.com/docs/r/api-reference/rest-apis/c_AggregateAPI.html                                                                                   |
| SN-ATT         | Attachment API                                                       | https://www.servicenow.com/docs/r/api-reference/rest-apis/c_AttachmentAPI.html                                                                                  |
| SN-BATCH       | Batch API (not used in v1)                                           | https://www.servicenow.com/docs/r/api-reference/rest-apis/batch-api.html                                                                                        |
| SN-IMPORT      | Import Set API (not used in v1)                                      | https://www.servicenow.com/docs/r/api-reference/rest-apis/c_ImportSetAPI.html                                                                                   |
| SN-CHG         | Change Management API (`/api/sn_chg_rest`)                           | https://www.servicenow.com/docs/r/api-reference/rest-apis/change-management-api.html                                                                            |
| SN-SC          | Service Catalog API (`/api/sn_sc`)                                   | https://www.servicenow.com/docs/r/api-reference/rest-apis/c_ServiceCatalogAPI.html                                                                              |
| SN-KM          | Knowledge Management REST API (`/api/sn_km_api`)                     | https://www.servicenow.com/docs/r/api-reference/rest-apis/knowledge-api.html                                                                                    |
| SN-CMDBI       | CMDB Instance API (`/api/now/cmdb/instance`)                         | https://www.servicenow.com/docs/r/api-reference/rest-apis/cmdb-instance-api.html                                                                                |
| SN-CMDBM       | CMDB Meta API (`/api/now/cmdb/meta`)                                 | https://www.servicenow.com/docs/r/api-reference/rest-apis/cmdb-meta-api.html                                                                                    |
| SN-IRE         | Identification and Reconciliation API (`/api/now/identifyreconcile`) | https://www.servicenow.com/docs/r/api-reference/rest-apis/c_IdentifyReconcileAPI.html                                                                           |
| SN-CICD        | CI/CD API (`/api/sn_cicd`: test suite run, progress, results)        | https://www.servicenow.com/docs/r/api-reference/rest-apis/cicd-api.html                                                                                         |
| SN-CICDUS      | CI/CD Update Set API (`/api/sn_cicd/update_set/*`)                   | https://www.servicenow.com/docs/r/api-reference/rest-apis/cicd-update-set-api.html                                                                              |
| SN-PA          | Performance Analytics API (`/api/now/pa`)                            | https://www.servicenow.com/docs/r/api-reference/rest-apis/c_PerformanceAnalyticsAPI.html                                                                        |
| SN-ATFCOV      | ATF code coverage API (not used in v1)                               | https://www.servicenow.com/docs/r/api-reference/rest-apis/atf-code-coverage-api.html                                                                            |
| SN-REST        | REST API reference index                                             | https://www.servicenow.com/docs/r/api-reference/rest-apis/api-rest.html                                                                                         |
| SN-OAUTH       | OAuth 2.0 overview (token lifetimes)                                 | https://www.servicenow.com/docs/r/platform-security/authentication/c_OAuthApplications.html                                                                     |
| SN-OAUTHCODE   | OAuth authorization code grant flow                                  | https://www.servicenow.com/docs/r/platform-security/authentication/c_OAuthAuthorizationCodeFlow.html                                                            |
| SN-OAUTHPARAMS | OAuth API request parameters                                         | https://www.servicenow.com/docs/r/yokohama/platform-security/authentication/r_OAuthAPIRequestParameters.html (newest version seen; confirm a newer page exists) |
| SN-OAUTHREVOKE | Revoke an OAuth token (`oauth_revoke_token.do`)                      | https://www.servicenow.com/docs/r/platform-security/authentication/t_RevokeOAuthToken.html |
| SN-ATFPROP     | ATF properties (`sn_atf.runner.enabled`)                             | https://www.servicenow.com/docs/r/application-development/automated-test-framework-atf/atf-admin-properties.html                                                |
| SN-ATFEN       | Enable/disable ATF test execution                                    | https://www.servicenow.com/docs/r/application-development/automated-test-framework-atf/atf-enable-tests.html                                                    |
| SN-ATFROLES    | ATF roles                                                            | https://www.servicenow.com/docs/r/zurich/application-development/automated-test-framework-atf/atf-roles.html                                                    |
| SN-ATFRUN      | Client test runners                                                  | https://www.servicenow.com/docs/r/zurich/application-development/automated-test-framework-atf/atf-test-runners.html                                             |

Developer portal API references (developer.servicenow.com) MAY be used as a secondary official source. Cite them by URL when used.

### Model Context Protocol

| Ref           | Topic                                                                        | URL                                                                                                 |
| ------------- | ---------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| MCP-SPEC      | Specification 2026-07-28 (current)                                           | https://modelcontextprotocol.io/specification/2026-07-28                                            |
| MCP-CHANGES   | 2026-07-28 changelog (stateless core, `server/discover`, MRTR, `resultType`) | https://modelcontextprotocol.io/specification/2026-07-28/changelog                                  |
| MCP-TRANSPORT | Transports (stdio, Streamable HTTP)                                          | https://modelcontextprotocol.io/specification/2026-07-28/basic/transports                           |
| MCP-TOOLS     | Tools (annotations, `structuredContent`, `isError`)                          | https://modelcontextprotocol.io/specification/2026-07-28/server/tools                               |
| MCP-TS        | Official TypeScript SDK v2 (`@modelcontextprotocol/server`)                  | https://ts.sdk.modelcontextprotocol.io/v2/ · https://github.com/modelcontextprotocol/typescript-sdk |
| MCP-REG       | Official MCP Registry (`server.json`)                                        | https://github.com/modelcontextprotocol/registry                                                    |

---

## 1. Goals, non-goals, users

### 1.1 Goals

1. Give AI assistants a **focused, well-described** tool set (about 110 tools, never more than 120) covering generic table work and the highest-value ServiceNow domains.
2. Be **safe by default**: read-only until the operator opts in to each permission tier. Production instances get extra friction. Secrets are never exposed.
3. Support **real per-user identity**: with per-user OAuth, the assistant can never do more than the signed-in person could.
4. Make **multi-instance** work (dev/test/prod and many customer instances) explicit and hard to get wrong.
5. Provide first-class **ATF** authoring and execution, kept in the right update set.
6. Be **buildable from this spec plus official docs alone**.

### 1.2 Non-goals (v1)

- Running arbitrary server-side script (background scripts, `sys.scripts.do`, or any undocumented endpoint). Code is _authored_ (with the `elevated` tier) but never _executed_ by switchboard, except through ATF runs (`atf` tier).
- Editing, publishing or running Flow Designer flows (read and inspect only).
- Workspace/UI Builder authoring, Service Portal page layout, Integration Hub spoke configuration.
- Bulk data import/export, data migration, or the Batch/Import Set APIs.
- A shared multi-user HTTP server that brokers OAuth for many people (planned for v2).
- Any telemetry or phone-home. switchboard never sends data to its author or any third party. An operator may opt in to OpenTelemetry trace export to an OTLP endpoint they configure; it is off by default (§12.4).
- Undocumented ServiceNow endpoints (`*.do` processors other than the OAuth endpoints in §4).

### 1.3 Target users and default profiles

| User                        | Typical needs                                                    | Suggested profile (§9) |
| --------------------------- | ---------------------------------------------------------------- | ---------------------- |
| Service desk agent          | Find and update incidents, requests, approvals; search knowledge | `service_desk`         |
| ITSM process owner          | Problem and change, reporting                                    | `itsm`                 |
| ServiceNow developer        | Schema, scripts, update sets, ATF, flows (read), catalog items and their forms | `developer`            |
| ServiceNow admin            | Everything above plus users/groups/roles, properties             | `admin`                |
| CMDB manager                | Classes, CIs, relationships, IRE upserts                         | `cmdb`                 |
| Consultant (many instances) | Read across many customer instances; developer work on dev only  | `consultant`           |

---

## 2. Architecture

### 2.1 Platform

- **Language/runtime:** TypeScript (strict), ESM only, Node.js **>= 22** (`engines.node: ">=22"`; Node 20 reached end of life on 2026-04-30). CI tests on Node 22 and 24.
- **MCP SDK:** official TypeScript SDK **v2**: `@modelcontextprotocol/server` (core and stdio), `@modelcontextprotocol/node` (Node HTTP adapter). Pin exact versions. `@modelcontextprotocol/node` follows its own version line (2.1.2 at M9, peer `@modelcontextprotocol/server ^2.4.0`), separate from server and client (2.4.0). Zod v4 schemas (`zod/v4`) as used by the SDK's `registerTool`.
- **Protocol:** target MCP **2026-07-28**. Keep backward compatibility with 2025-era clients only as far as SDK v2 provides it. Confirmed at M8 (SDK 2.4.0, stdio): `serveStdio` negotiates 2026-07-28 via `server/discover` and falls back to the `initialize` handshake for 2025-11-25, 2025-06-18, 2025-03-26, 2024-11-05 and 2024-10-07. Confirmed the same on HTTP at M9 (`createMcpHandler` with `@modelcontextprotocol/node` 2.1.2; no session IDs on either era). The server MUST implement `server/discover` (the SDK provides it) and MUST return tools in a deterministic order (sorted by name).
- **HTTP to ServiceNow:** `undici` (explicit timeouts, connection pooling, `MockAgent` for tests). No other HTTP library.
- **CLI parsing:** `commander`. **Prompts (wizard):** `@inquirer/prompts`. **Keychain:** `@napi-rs/keyring` as an **optionalDependency** (so a failed native install never breaks `npm install`) **[verify at M5: maintained, MIT-compatible, prebuilt for win/mac/linux; if not, ship file storage only and record the decision]**. Storage is selected by `credentialStore` (§3.2, §4.2).
- **Test:** `vitest`. **Lint/format:** `eslint` + `typescript-eslint`, `prettier`.
- No other runtime dependencies without a PLAN.md decision entry.
- **Tracing (§12.4):** `@opentelemetry/api` is a runtime dependency (a no-op until an SDK is registered). The trace SDK (`@opentelemetry/sdk-trace`), `@opentelemetry/resources`, `@opentelemetry/context-async-hooks` and `@opentelemetry/exporter-trace-otlp-http` are **optionalDependencies**, imported only when export is turned on. If they are missing, the server logs a warning and runs without export.
- **`@anthropic-ai/sdk`** is a **dev dependency only**. It is used by the model eval suite (§15.4) to call Claude; the server never calls a model.
- **`exceljs`** is a **dev dependency only**. It is used by `npm run docs:catalog-template` to generate the catalog template workbook (§17). The server never reads spreadsheets. **[verify at M29: licence MIT, maintained, no install scripts]**

### 2.2 Module layout

```
src/
  bin.ts                     # #!/usr/bin/env node -> cli/main
  cli/        main.ts serve.ts login.ts logout.ts doctor.ts token.ts setup/{wizard.ts, clients/*.ts}
  config/     schema.ts load.ts paths.ts secrets.ts
  auth/       provider.ts basic.ts oauth-password.ts oauth-client-credentials.ts oauth-user-pkce.ts token-cache.ts keychain.ts
  sn/         client.ts urls.ts errors.ts retry.ts paging.ts shape.ts references.ts choices.ts
  validation/ identifiers.ts encoded-query.ts fields.ts paths.ts
  permissions/ tiers.ts classifier.ts production.ts confirm.ts profiles.ts
  server/     create-server.ts define-tool.ts results.ts stdio.ts http.ts
  tools/      meta/ generic/ incident/ problem/ change/ catalog/ catalogadmin/ knowledge/ identity/ cmdb/ updateset/ dev/ flow/ reporting/ atf/
  logging/    logger.ts redact.ts
  telemetry/  spans.ts export.ts   # opt-in OpenTelemetry (§12.4)
test/         unit/** (mirrors src), helpers/mock-sn.ts, fixtures/ (synthetic data only)
scripts/      pdi-verify.ts (owner's PDI only; see §15.3)
evals/        fake ServiceNow, tasks, graders, scripted and model runners (§15.4; not in the package)
```

Every tool module exports its tool definitions. `tools/index.ts` lists all modules. No dynamic discovery from disk.

### 2.3 Request pipeline (every tool call)

1. The SDK validates the arguments against the tool's zod `inputSchema`. switchboard re-parses with the same schema (defence in depth; the handler gets typed data).
2. **Resolve the instance** (`instance` argument or `defaultInstance`). Unknown alias → `INSTANCE_UNKNOWN`.
3. **Permission check** (§6): the tool's static tier, or for generic tools the target table's tier. Then the production rules and confirmation (§6.5).
4. **Semantic validation** (§10): identifiers, encoded queries, field maps, sizes.
5. **Call ServiceNow** through `sn/client.ts` only (URL building, auth header, timeout, retry policy, error mapping).
6. **Shape the result** (§7.4) and return `structuredContent` plus a compact text rendering.
7. **Log** a redacted audit line (§12.4).

### 2.4 Transports

- **stdio (default):** `switchboard serve` or `switchboard` with no subcommand. stdout carries only protocol messages. All logs go to stderr.
- **Streamable HTTP (v1, optional):** `switchboard serve --transport http [--host 127.0.0.1] [--port 8765] [--path /mcp]`.
  - Binds to **127.0.0.1 by default**. Binding any non-loopback address requires `--allow-remote`, prints a warning, and is refused unless TLS is configured (`--tls-cert/--tls-key`) or `--behind-proxy` is set.
  - **Bearer token required on every request** (`Authorization: Bearer <token>`). Tokens are created with `switchboard token create` (32 random bytes, base64url). Only a SHA-256 hash is stored in config. Comparison is constant-time. Missing or invalid token → HTTP 401 with `WWW-Authenticate: Bearer`, and no JSON-RPC processing. Tokens live in a config file's `http.tokenHashes` (env mode can't hold them). A token's id is the first 12 hex characters of its hash; `token list` shows ids and `token revoke <id>` takes a unique prefix of at least 8 hex characters. The server reads the hashes at startup, so a create or revoke takes effect when it restarts.
  - **DNS-rebinding protection:** reject requests whose `Host` is not the bound host:port, and requests carrying an `Origin` header that isn't in `http.allowedOrigins` (default empty, which rejects every browser origin). When the bind address is loopback (`localhost`, `127.0.0.0/8` or `::1`), the Host check also accepts the loopback names `localhost`, `127.0.0.1` and `[::1]` with the same port; a non-loopback bind accepts only its exact host:port. A wildcard bind (`0.0.0.0`, `::`) is refused at startup, because no single Host value would match. `http.allowedHosts` (default empty) lists extra `host:port` values accepted as `Host` **on a loopback bind only**, compared exactly (case-insensitive), for a client that reaches this machine's loopback by another name, such as a container using `host.docker.internal`. No wildcards; the port is required. A non-loopback bind with a non-empty list is refused at startup. The bearer token, Origin check and limits are unchanged.
  - **Check order and answers** (before any body is read or JSON-RPC is parsed): Host → 403; Origin → 403; any other path → 404 (the query string is ignored); missing or invalid token → 401 with `WWW-Authenticate: Bearer`; over the rate limit → 429 with `Retry-After`; body over 1 MiB → 413. The response body is a JSON-RPC error with `id: null`, and the connection is closed.
  - **CORS is out of scope for v1.** `http.allowedOrigins` only lets a listed `Origin` pass the check; the server answers no preflight requests and sends no `Access-Control-*` headers, so in-browser clients can't use it.
  - Stateless per the 2026-07-28 spec: no session IDs. Request size limit 1 MiB. Per-token rate limit (default 10 requests/s, burst 20).
  - The static bearer token is _transport_ authentication for local use. It is not MCP OAuth authorization, which the server doesn't implement in v1.

### 2.5 Tool registration

`define-tool.ts` exposes `defineTool({ name, title, description, group, tier | tierResolver, annotations, inputSchema, outputSchema?, requiredRoles?, handler })`. `requiredRoles?: string[]` is optional (§6.2). At startup the registry:

1. Drops tools whose `group` is not in the active profile(s) (§9).
2. Drops tools whose static tier is disabled for **every** configured instance. Generic write tools stay if at least one write-capable tier is enabled anywhere.
3. **Role filter** (unless `roleFilter` is `"off"`): drops a tool that declares `requiredRoles` when, on **every** configured instance, the identity's roles are known and include none of them. `admin` counts as holding every role **[verify on a PDI]**. An instance whose roles are unknown never hides anything.
4. Registers the rest in sorted order. The tool list is static for the life of the process (no `listChanged`). A role change, or a `switchboard login` as a different user, takes effect when the server restarts.

---

## 3. Configuration

### 3.1 Locations

- Config file: `--config <path>`, else `SWITCHBOARD_CONFIG`, else the OS config directory: `%APPDATA%\switchboard\config.json` (Windows), `~/Library/Application Support/switchboard/config.json` (macOS), `$XDG_CONFIG_HOME/switchboard/config.json` or `~/.config/switchboard/config.json` (Linux).
- **Quick-start env mode** (no config file): one instance built from `SN_INSTANCE_URL`, `SN_AUTH_MODE` (default `basic`), `SN_USERNAME`, `SN_PASSWORD`, `SN_CLIENT_ID`, `SN_CLIENT_SECRET`, `SN_ENVIRONMENT` (default `production`, see §5.2), `SWITCHBOARD_TIERS` (comma list; default empty = read only). The instance's alias is `default`. Secret fields are built as `env:` references to these variables, so values are never copied into the config. The `.env` file is loaded only when `--env-file <path>` is passed, using Node's built-in loader. switchboard never auto-loads `.env`.

### 3.2 Schema (zod; validated at startup, errors name the JSON path)

```jsonc
{
  "$schema": "https://…/switchboard.schema.json", // published with the package
  "defaultInstance": "dev",
  "profiles": ["developer"], // §9; default ["standard"]
  "instances": {
    "dev": {
      "url": "https://dev437542.service-now.com", // https only; origin only (no path/query/userinfo)
      "environment": "development", // development | test | production (REQUIRED)
      "auth": { "mode": "basic", "username": "env:SN_USERNAME", "password": "env:SN_PASSWORD" },
      "tiers": ["write", "atf"], // opt-ins; "read" is implicit
      "production": { "allowTiers": [] }, // only meaningful when environment=production
      "updateSet": { "requireNonDefault": true }, // §8.6
      "cmdb": { "discoverySource": "ServiceNow" }, // value for the CMDB 'source' parameter and the IRE data source (confirmed on the PDI, M19)
      "timeouts": { "readMs": 30000, "writeMs": 60000 },
      "allowCustomDomain": false,
    },
  },
  "http": { "tokenHashes": ["sha256:…"], "allowedOrigins": [], "allowedHosts": [] }, // §2.4
  "credentialStore": "auto", // auto | keychain | file (§4.2)
  "roleFilter": "on", // on | off (§2.5 step 3, §4.5); env mode: SWITCHBOARD_ROLE_FILTER=off
  "uploads": { "allowedDirs": [] }, // §12.3; empty = path uploads disabled
  "limits": {
    "maxRecords": 1000,
    "defaultLimit": 20,
    "maxFieldChars": 4000,
    "maxResultBytes": 262144,
  },
  "logging": { "level": "info", "file": null },
  "telemetry": { "otlpEndpoint": null, "includeInstanceHost": false }, // §12.4; off by default
}
```

- **Format:** the config file is strict JSON (no comments or trailing commas; the block above is illustrative). Every object is strict: unknown keys are errors.
- **`defaultInstance`** is optional when exactly one instance is configured (it defaults to that one) and required otherwise.
- **Auth fields per mode:**

  | `mode`                     | Fields                                                                                    |
  | -------------------------- | ----------------------------------------------------------------------------------------- |
  | `basic`                    | `username`, `password`                                                                    |
  | `oauth_password`           | `clientId`, `clientSecret`, `username`, `password`                                        |
  | `oauth_client_credentials` | `clientId`, `clientSecret`                                                                |
  | `oauth_user`               | `clientId`, `clientSecret` (optional), `redirectPort` (default 8766; §4.3 loopback port) |

  `password` and `clientSecret` are secret fields. `username` and `clientId` MAY be literals or references.

- **Secret references:** any secret field MUST be `env:<VAR>` or `keychain:<account>`. Literal secrets in the config file are rejected at load (`CONFIG_INLINE_SECRET`). The wizard never writes literal secrets anywhere.
- **`roleFilter`:** top-level `"on" | "off"`, default `"on"`. Env mode: `SWITCHBOARD_ROLE_FILTER=off` turns it off (any other value, or none, means on).
- **`telemetry`:** `otlpEndpoint` is the OTLP/HTTP base URL (http or https, no credentials, query or fragment); traces go to `<otlpEndpoint>/v1/traces`. When it is null, the standard `OTEL_EXPORTER_OTLP_ENDPOINT` / `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` variables turn export on instead (this is also how env mode turns it on). `OTEL_SDK_DISABLED=true` turns export off whatever else is set. `includeInstanceHost` adds the instance host to ServiceNow request spans.
- **Kill switch:** `SWITCHBOARD_READ_ONLY` forces every instance to read-only regardless of config. It is off only when unset, empty, `0`, `false`, `no` or `off` (case-insensitive); any other value turns it on (fail safe).

---

## 4. Authentication

All modes produce an `AuthProvider` with `getAuthHeader(): Promise<string>` and `onUnauthorized(): Promise<boolean>`. The second refreshes once and returns whether a retry is allowed.

### 4.1 Modes

| Mode                        | Identity                        | Grant / mechanism                                           | Endpoint(s)                                                                                                                                                                       |
| --------------------------- | ------------------------------- | ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `basic`                     | Shared (the configured account) | HTTP Basic                                                  | n/a                                                                                                                                                                               |
| `oauth_password`            | The configured user             | `grant_type=password` (+ `refresh_token`)                   | `POST {url}/oauth_token.do` (SN-OAUTHPARAMS)                                                                                                                                      |
| `oauth_client_credentials`  | The OAuth app's mapped user     | `grant_type=client_credentials`                             | `POST {url}/oauth_token.do` **[verify on a PDI: requires the instance property enabling client-credentials inbound grants and an OAuth entity with an "OAuth Application User"]** |
| `oauth_user` (**per-user**) | The person who signed in        | Authorization code + **PKCE (S256)** via the system browser | `GET {url}/oauth_auth.do`, `POST {url}/oauth_token.do` (SN-OAUTHCODE). Confirmed on the PDI 2026-11-22: the OAuth entity needs **Public Client** (`public_client`) and the `useraccount` auth scope; the loopback redirect URI is accepted                             |

Token requests are `application/x-www-form-urlencoded` with `client_id`, `client_secret` (omitted for public PKCE clients; confirmed on the PDI 2026-11-22), and the grant parameters. Responses give `access_token`, `refresh_token` (where issued), and `expires_in`. Default lifetimes are configurable on the instance (SN-OAUTH: refresh tokens default to 100 days).

### 4.2 Token handling

- Access tokens are cached in memory per instance. Refresh when within 60 s of expiry, or after a 401 (once; single-flight so concurrent calls share one refresh).
- Refresh tokens (`oauth_password`, `oauth_user`) and any `keychain:` secrets are stored according to `credentialStore`:
  - `auto` (default): the OS keychain (`service=switchboard`, `account=<alias>:refresh`) if `@napi-rs/keyring` loaded and works, otherwise the file store.
  - `keychain`: keychain only. Startup fails with a clear error if it's unavailable.
  - `file`: `<configDir>/credentials.json` only (for managed or locked-down environments). Created with mode `0600` on POSIX. On Windows it lives in the per-user profile, and the doctor command warns that it isn't encrypted.
- `client_credentials`: no refresh token. Re-request on expiry.
- A failed refresh in `oauth_user` mode → tool error `AUTH_REQUIRED` telling the user to run `switchboard login <alias>`. switchboard never opens a browser from inside a tool call.
- `basic`: a 401 → `AUTH_FAILED` with no retry. Never retry auth failures in a loop (account lockout).
- Diagnostic note (from the PDI, Australia Patch 7, 2026-11-21): Basic auth failed with 401 "User is not authenticated" for an admin user with **Identity type = Human**, although that user signed in to the UI fine. A dedicated user with **Identity type = Machine** and **Internal Integration User** checked authenticated, with no authentication-policy changes. The doctor command MUST print this hint on a Basic-auth 401, and the README MUST recommend a dedicated Machine-type integration user for the shared-identity modes (`basic`, `oauth_password`). The README SHOULD also recommend least-privilege roles per profile instead of `admin`.

### 4.3 Per-user login flow (`switchboard login <alias>`)

1. Generate `state` (16 random bytes) and a PKCE `code_verifier` (43–128 chars). `code_challenge = BASE64URL(SHA256(verifier))`.
2. Start a one-shot HTTP listener on `127.0.0.1:<port>` (configurable, default 8766; it must match the redirect URI registered on the OAuth entity: `http://127.0.0.1:8766/callback`).
3. Open the system browser at `{url}/oauth_auth.do?response_type=code&client_id=…&redirect_uri=…&state=…&code_challenge=…&code_challenge_method=S256`. Use the `open` package or the platform's API with the URL as a single argument. Never interpolate it into a shell string.
4. On callback: require a matching `state`, exchange the `code` with the `code_verifier`, store the refresh token (§4.2), show a plain "you can close this tab" page, then close the listener. Timeout after 5 minutes.
5. `switchboard logout <alias>` deletes the stored tokens. First it revokes the refresh token with `GET {url}/oauth_revoke_token.do?token=<refresh token>` (SN-OAUTHREVOKE; no authentication), sent only to the origin the token came from (`--no-revoke` skips this). Revocation does not end access tokens already issued; they expire on their own (default 30 min) and switchboard holds them in memory only.

### 4.4 Identity reporting

`instance_list` and `permissions_describe` report `identity: "per-user" | "shared"`. In shared modes they warn that ServiceNow ACLs apply to the shared account, not to the human using the assistant.

### 4.5 Role discovery

At startup, before registering tools, the server reads the identity's roles on each configured instance in parallel, with one shared 5 s budget. It uses the `instance_check` queries (§8.1): `sys_user` with the server-constant query `sys_id=javascript:gs.getUserID()`, then `sys_user_has_role` (`user=<id>^state=active`, field `role.name`, limit 500), so pending or inactive grants don't count. These rows include roles inherited from groups and from roles that contain other roles (confirmed on the PDI 2026-11-22: such rows have `inherited=true`). The result for an instance is **unknown** when any of these happen: `roleFilter` is `"off"`; the call fails, times out, or returns 401/403 or `AUTH_REQUIRED`; or the response fills the 500-row limit. Unknown is logged once at info with the reason (no role names). Discovery never opens a browser and never retries a 401. The role set is held in memory only, for the life of the process.

---

## 5. Multi-instance and production safety

### 5.1 Instances

- Every tool has an optional `instance` argument (string; its JSON Schema `enum` lists the configured aliases in sorted order). Omitted → `defaultInstance`. Results include `_meta`-style fields `instance` and `environment` in `structuredContent` so the assistant always knows where it acted.
- Instance URLs MUST be `https://<host>` with no path, query, fragment or userinfo. Host MUST match `^[a-z0-9-]+\.service-now\.com$`, unless `allowCustomDomain: true` (then any DNS name, still https).
- Credentials and tokens are never shared between instances.

### 5.2 Production

- `environment` is required in config files. In env mode it defaults to **`production`** (the safe assumption).
- On a production instance:
  1. Tiers other than `read` are active only if listed in **both** `tiers` and `production.allowTiers`.
  2. `elevated`, `ai` and `atf` additionally need the CLI flag `--allow-production-elevated` at server start (an operator decision, not something the assistant can toggle).
  3. **Every** non-read tool call requires confirmation (§6.5), not only deletes.
  4. Tool descriptions are unchanged. Errors and confirmation prompts state "PRODUCTION instance <alias>" in capitals.

---

## 6. Permission model

### 6.1 Tiers

| Tier         | Default   | Grants                                                                                                                                                                                                                                                                             |
| ------------ | --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `read`       | always on | All read tools                                                                                                                                                                                                                                                                     |
| `write`      | off       | Create/update/delete on ordinary records (task tables, knowledge, catalog orders, approvals, users/groups without roles, update set records, preferences)                                                                                                                          |
| `cmdb_write` | off       | Writes to tables in the `cmdb` hierarchy (`cmdb`, `cmdb_ci*`, `cmdb_rel_ci`, and their extensions), IRE                                                                                                                                                                            |
| `elevated`   | off       | Anything that can **run code or change security**: script-bearing tables, ACLs, roles and role grants, groups that carry roles, scheduled jobs, widgets, UI pages/scripts, system properties, scripted REST, update set commit/back-out/retrieve/preview, flows (if ever writable), catalog item definitions (items, variables, variable sets, catalog UI policies, catalog client scripts) |
| `ai`         | off       | Reserved for Now Assist / AI features. **No tools in v1 or v1.x** (owner decision: no Now Assist available to test). The tier exists so future tools have a home                                                                                                                   |
| `atf`        | off       | Creating/editing ATF tests, steps and suites, and running suites. A step whose config executes script (e.g. _Run Server Side Script_) also needs `elevated`                                                                                                                        |

Tiers are independent. Enabling `elevated` doesn't imply `write`.

### 6.2 Static tiers

Each domain tool declares a fixed tier (catalogue, §8). Some tools use a `tierResolver` that depends on runtime facts (noted per tool, e.g. `group_member_add` becomes `elevated` if the group carries roles).

A domain tool may also declare `requiredRoles` (any-of). It is set only after its domain milestone reads, read-only on the PDI, the `sys_security_acl` / `sys_security_acl_role` rows for the tool's table and operation. It is set only when **every** ACL that could grant the operation names at least one role, and its value is the union of those roles. If any of those ACLs grants by condition or script alone, the tool has no `requiredRoles`. Generic table tools (§8.2) and meta tools (§8.1) never declare it, because their target depends on the arguments.

### 6.3 Generic table writes: table classification

`table_create`, `table_update`, `table_delete`, `attachment_upload` and `attachment_delete` MUST compute the tier of the **target table**:

1. **Denylist (never writable through switchboard, any tier):** `sys_user_has_password`, `sys_certificate`, `discovery_credentials` and all extensions, `oauth_entity`, `oauth_credential`, `sys_auth_profile_basic`, `sys_auth_profile`, `sys_properties_category`, `sys_db_object`, `sys_dictionary`, `sys_glide_object`, `sys_update_xml`, `sys_audit`, `syslog*`, `sys_user_session`, and any table whose name ends in `_credentials`, **plus every extension of a table on this list** (on the PDI these are all credential, certificate, OAuth-secret or log tables, e.g. `oauth_jwt`, `sys_auth_profile_oauth2`, `sys_ca_certificate`, `cloud_credential`, `import_log`). Any field whose dictionary `internal_type` is `password` or `password2` is rejected in writes (`FIELD_FORBIDDEN`) and **always redacted in reads** (value replaced by `"[redacted]"`); `table_aggregate` refuses to group by or total such a field (`FIELD_FORBIDDEN`). Redaction of a **dot-walked** field is best effort: it is redacted when its last segment is a password field of the queried table or one of `user_password`, `password`, `password2`, `client_secret` (the walk's target table is not looked up). Reads are otherwise not blocked by the denylist.
2. **Elevated set:** `sys_script`, `sys_script_include`, `sys_script_client`, `sys_script_fix`, `sys_ui_action`, `sys_ui_policy`, `sys_ui_script`, `sys_ui_page`, `sys_ui_macro`, `sys_security_acl`, `sys_security_acl_role`, `sys_user_role`, `sys_user_has_role`, `sys_user_role_contains`, `sys_group_has_role`, `sysauto` and all extensions (`sysauto_script`, …), `sys_trigger`, `sys_properties`, `sp_widget`, `sp_angular_provider`, `sys_ws_definition`, `sys_ws_operation`, `sys_processor`, `sys_hub_*`, `sys_flow_*`, `sys_rest_message*`, `sys_soap_message*`, `sys_transform_map`, `sys_transform_script`, `sys_transform_entry`, `sys_web_service`, `sys_app`, `sys_store_app`, `sys_scope`, `sys_plugins`, `sys_remote_update_set`, `sys_update_set_source`, **plus every extension of a table on this list**. Also: **any table that extends `sys_metadata`**, unless it is in the ATF set.
3. **ATF set (matched by name only):** tables starting with `sys_atf_`, `atf_input_variable`, `atf_output_variable`, and `sys_variable_value` rows whose `document` is `sys_atf_step`. Generic writes to these tables need **both `atf` and `elevated`**, because a generic write can't tell whether a step, step input or step config runs script (§6.1); the ATF tools (§11.6) make the finer call. The name rules are checked before the hierarchy (on the PDI `atf_input_variable` extends `sys_dictionary` via `var_dictionary`). An extension of an ATF table that doesn't match these names falls to the `sys_metadata` rule.
4. **CMDB set:** `cmdb`, `cmdb_rel_ci`, and every table whose hierarchy includes either of them (this covers `cmdb_ci*`). `cmdb_rel_ci` is matched by name because it is a root table on the PDI (it does not extend `cmdb`). Tier `cmdb_write`.
5. **Everything else:** tier `write`.

The hierarchy comes from `sys_db_object` (`name`, `super_class.name`) through the Table API. It is cached per instance for 1 hour (bounded at 10,000 tables). The cache is filled lazily one table at a time by walking `super_class` up to the root (max depth 20). `sys_variable_value` rows for other documents are elevated (they can hold workflow/flow variables). If the hierarchy can't be determined (error, ACL, missing row, a missing or invalid `super_class.name` value, a cycle, or more than 20 levels), fail closed: treat the table as `elevated`. A root table has `"super_class.name": ""` (confirmed on the PDI 2026-11-22).

### 6.4 Field-level rules

- `sys_*` system fields (`sys_id`, `sys_created_on`, `sys_created_by`, `sys_updated_on`, `sys_updated_by`, `sys_mod_count`, `sys_class_name`, `sys_domain`, `sys_domain_path`) are rejected in writes (`FIELD_FORBIDDEN`), except `sys_scope`/`sys_package` on elevated dev artifacts, and `sys_class_name` on `cmdb_ci_upsert` via IRE `className`.
- Changing `sys_class_name` through `table_update` is always forbidden.

### 6.5 Confirmation

Confirmation is required for: every delete; every non-read call on a production instance; `update_set_commit`, `update_set_back_out`, `role_grant`, `role_revoke`, `property_set` on any environment; `catalog_item_build` and `catalog_variable_set_build` when the plan would delete or detach at least one record (`remove` or `removeUnlisted`, §8.16).

1. If the client declared the **elicitation** capability in the request `_meta`, the server returns an `input_required` result (Multi Round-Trip Request, MCP-CHANGES item 7) with a form-mode elicitation. The form summarises the action (tool, instance + environment, target, field changes, irreversibility) and has one boolean `confirm`. The result's `requestState` uses the token layout from item 2, signed with a key derived as `HMAC-SHA256(processKey, "switchboard elicitation state")`, so a request state can never be used as a `confirmToken`. It is single use like the token. The call proceeds only when the retried request carries the matching `requestState` and the response `{ action: "accept", content: { confirm: true } }`. Any other response returns a normal (non-error) result `{ status: "declined", summary }`. SDK v2 API (from the TS SDK docs, 2026-11-22): return `inputRequired({ inputRequests: { confirm: inputRequired.elicit(…) }, requestState })`; on re-entry read `ctx.mcpReq.inputResponses` and `ctx.mcpReq.requestState()`. On 2025-era connections the SDK's legacy shim sends a real `elicitation/create`, and a client without the elicitation capability gets an error result, so the server MUST check the capability itself and use the token path when it is absent. The declared capabilities come from `ctx.mcpReq.envelope["io.modelcontextprotocol/clientCapabilities"]` on 2026-07-28 requests and from `server.getClientCapabilities()` (the `initialize` value) on 2025-era connections. Form mode counts as supported when `elicitation.form` is present or `elicitation` is `{}`. The legacy shim re-enters the handler with both `inputResponses` and `requestState`, so one handler path serves both eras (confirmed at M8, SDK 2.4.0).
2. Otherwise the tool returns a normal (non-error) result `{ status: "confirmation_required", summary, confirmToken, expiresAt }`. The client must repeat the identical call with `confirmToken`. The token is `base64url(exp || HMAC-SHA256(processKey, canonicalJSON({tool, instance, argsWithoutToken, exp})))`. It is bound to the exact arguments, valid for 5 minutes, single-use (an in-process spent-token set), and `processKey` is 32 random bytes generated at startup. Tool descriptions say plainly that the user should be shown the summary before confirming.
3. All confirmable tools carry the annotation `destructiveHint: true` so clients can prompt for approval. The token fallback is a speed bump, not a guarantee. The real control is the tier configuration, which the assistant can't change.

### 6.6 What permission checks never do

- They never call ServiceNow to "test" a write.
- They never weaken ServiceNow's own ACLs. switchboard tiers only remove capability on top of whatever the authenticated identity is allowed.
- The role filter (§2.5 step 3) never blocks a call. It only shortens the tool list. A registered tool always goes to ServiceNow, which decides.

---

## 7. ServiceNow client behaviour

### 7.1 URL construction

- URLs are built only from fixed templates in `sn/urls.ts`, e.g. `tableRecord(base, table, sysId)` → `${base}/api/now/table/${enc(table)}/${enc(sysId)}`. Every path segment is validated first (§10) and then passed through `encodeURIComponent`. Query strings are built with `URLSearchParams`.
- After building, assert `new URL(u).origin === instance.origin` and that the path starts with an allow-listed prefix: `/api/now/`, `/api/sn_chg_rest/`, `/api/sn_sc/`, `/api/sn_km_api/`, `/api/sn_cicd/`, `/oauth_token.do`, `/oauth_auth.do`.
- Redirects are **not** followed (`redirect: 'manual'`). A 3xx → `SN_UNEXPECTED_REDIRECT`. A hibernating PDI often redirects or returns HTML, so a non-JSON response on an API path → `SN_UNAVAILABLE` with a hint to wake the instance.

### 7.2 Common Table API parameters

| switchboard input                      | ServiceNow parameter                                                                            |
| -------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `query`                                | `sysparm_query` (validated, §10.2)                                                              |
| `fields`                               | `sysparm_fields` (validated names, comma-joined)                                                |
| `limit` / `offset`                     | `sysparm_limit` / `sysparm_offset`                                                              |
| `displayValue: raw \| display \| both` | `sysparm_display_value=false \| true \| all`                                                    |
| always                                 | `sysparm_exclude_reference_link=true`                                                           |
| list calls                             | read `X-Total-Count` when present; `nextOffset = offset + returned` if more remain              |
| writes with display-value inputs       | `sysparm_input_display_value=true` only when the tool explicitly resolved display values (§7.5) |

### 7.3 Timeouts and retries

- Timeouts: reads 30 s, writes 60 s (configurable per instance).
- **Automatic retry ONLY for GET** (and the OAuth token POST, which is idempotent in effect). Retry on network errors, 429, 502, 503 and 504. At most 3 attempts, exponential backoff (500 ms base, ×2, full jitter), and `Retry-After` is honoured (capped at 30 s).
- **POST/PUT/PATCH/DELETE are never retried after the request may have reached the server.** They're retried only when the connection failed before any bytes were sent (DNS failure, connection refused), or after HTTP 429 (the request was rejected, not processed).
- A write that times out or loses its connection mid-flight → `TIMEOUT_UNKNOWN_OUTCOME`. The message tells the assistant to look up the record (e.g. by number or a distinctive field) before trying again.
- PATCH counts as non-idempotent: journal fields (`comments`, `work_notes`) append on every call.

### 7.4 Result shaping

- `displayValue: "both"` (the default for domain tools) is compacted: a field whose value equals its display value becomes a scalar; otherwise `{ "value": …, "display": … }`.
- String fields longer than `limits.maxFieldChars` (4000) are cut and suffixed `…[truncated N chars]`. `table_get` accepts `fullFields: string[]` to lift the limit for named fields (e.g. `script`). `dev_artifact_get` returns its script fields whole and cuts the largest one only when the whole result would exceed `limits.maxResultBytes` (named in `truncatedFields`).
- If the serialised result exceeds `limits.maxResultBytes` (256 KiB): drop records from the end, set `truncated: true`, and return `nextOffset`.
- Every result includes `instance`, `environment` and, for lists, `count`, `total?`, `nextOffset?`.
- Text content is a compact rendering (JSON, or a short table for lists). `structuredContent` carries the full shaped object.

### 7.5 Reference inputs

Domain write tools accept references as a sys_id or as a human value (user name/email, group name, CI name, number). A non-sys_id value is resolved via the Table API on the referenced table's display field or `number`. 0 matches → `REFERENCE_NOT_FOUND`. More than 1 → `REFERENCE_AMBIGUOUS` with up to 5 candidates. The resolved sys_id is sent; `sysparm_input_display_value` is not used.

### 7.6 Choice values

Tools that take a state or other choice (e.g. incident state "resolved") map labels to values by reading `sys_choice` (`name=<table>^element=<field>^inactive=false`), cached per instance for 1 hour. When the table has no choices for the field, the lookup walks up the class hierarchy (§6.3) and uses the first ancestor that has them (e.g. `incident.priority` → `task`). Hard-coded numeric states are forbidden. If a label isn't found → `CHOICE_UNKNOWN` with the valid labels.

### 7.7 Error mapping

| Condition                                                                            | Code                                             | Retryable               | Notes                                                          |
| ------------------------------------------------------------------------------------ | ------------------------------------------------ | ----------------------- | -------------------------------------------------------------- |
| Input fails schema / semantic validation                                             | `VALIDATION_ERROR`                               | no                      | names the bad argument                                         |
| Tier disabled                                                                        | `TIER_DISABLED`                                  | no                      | names the tier and the config key that enables it              |
| Production rule blocks                                                               | `PRODUCTION_BLOCKED`                             | no                      |                                                                |
| Confirmation needed / token invalid or expired                                       | `CONFIRMATION_REQUIRED` / `CONFIRMATION_INVALID` | no                      |                                                                |
| 400                                                                                  | `SN_BAD_REQUEST`                                 | no                      | include ServiceNow `error.message` / `error.detail` (redacted) |
| 400 "Requested URI does not represent any resource" or 404 on a plugin API base path | `SN_API_UNAVAILABLE`                             | no                      | the plugin is probably inactive                                |
| 401                                                                                  | `AUTH_FAILED` / `AUTH_REQUIRED`                  | no                      |                                                                |
| 403                                                                                  | `SN_FORBIDDEN`                                   | no                      | the identity lacks the role or ACL. When the tool declares `requiredRoles` and the instance's known roles include none of them, the hint names the missing roles, e.g. "your roles on <alias> don't include itil or admin" |
| 404 on a record                                                                      | `NOT_FOUND`                                      | no                      |                                                                |
| 409                                                                                  | `SN_CONFLICT`                                    | no                      |                                                                |
| 429                                                                                  | `SN_RATE_LIMITED`                                | GET: auto               |                                                                |
| 5xx                                                                                  | `SN_SERVER_ERROR`                                | GET: auto (502/503/504) |                                                                |
| Non-JSON body on an API path                                                         | `SN_UNAVAILABLE`                                 | no                      | hibernation hint                                               |
| Write timeout or dropped connection                                                  | `TIMEOUT_UNKNOWN_OUTCOME`                        | **no**                  |                                                                |
| Result too large even after truncation                                               | `RESULT_TOO_LARGE`                               | no                      | suggests `fields`/`limit`                                      |
| An instance's credentials can't be resolved (e.g. an unset `env:` variable or a missing keychain entry) | `CREDENTIALS_UNRESOLVED`                         | no                      | names the config path of the reference, never a value; fix the config or environment and restart |
| Unexpected failure inside switchboard (a bug)                                        | `INTERNAL_ERROR`                                 | no                      | generic message; details only in the server log                |
| An upload `path` is outside the allowed roots, a link escapes them, or it is not a regular file (§12.3) | `PATH_FORBIDDEN`                                 | no                      | names the argument, never file content                         |
| Metadata write while the current update set is Default or can't be determined (§8.13) | `DEFAULT_UPDATE_SET`                             | no                      | hint: create or choose one (`update_set_create` / `update_set_set_current`) |
| ATF step input values could not be written: 403 on `sys_variable_value` (§11.2, §11.5) | `ATF_INPUTS_FORBIDDEN`                           | no                      | data: `stepId`, `stepDeleted` (true when the tool removed the step it had just created), `inputsNotWritten`; hint names the ATF step value ACLs |
| A suite with UI steps and no usable client test runner (§11.4, §11.5) | `ATF_RUNNER_MISSING` | no | nothing was started; data: `runnerUrl`, `onlineRunners` (manual / scheduled counts); hint: `switchboard runner <alias>`, keep it visible, or `skipRunnerCheck` |
| Metadata write landed in a different update set than expected (§8.13)              | `UPDATE_SET_MISMATCH`                            | no                      | the write stands; the result reports where it went (error data: `written: true`, `updateSet`, `expectedUpdateSet`)             |

Errors are returned as tool results with `isError: true` and `structuredContent: { error: { code, message, httpStatus?, snError?, hint? } }`. Protocol-level JSON-RPC errors are only for malformed requests.

---

## 8. Tool catalogue

**117 tools** in 16 groups (§9). The shared inputs below are omitted from the per-tool tables:

- `instance?` on every tool.
- On every list/search tool: `limit?` (1–`maxRecords`, default 20), `offset?` (≥0), `fields?` (string[]), `displayValue?` (`raw|display|both`, default `both`).

**Tiers:** R = read · W = write · C = cmdb_write · E = elevated · A = atf. ✓c = confirmation always required (§6.5).
**Annotations:** R tools → `readOnlyHint: true, idempotentHint: true`. Writes → `readOnlyHint: false`. Deletes and ✓c tools → `destructiveHint: true`. All tools → `openWorldHint: false`.
**Error behaviour:** everything in §7.7 applies to every tool. The _Errors_ column lists only the extra or most likely codes.
**`id` arguments** accept a sys_id (32 lowercase hex characters) or a record number (e.g. `INC0010001`) where the table has `number`.

### 8.1 Meta (3)

| Tool                   | Purpose                                                                                                               | Inputs | API / tables                                                                                                                                                                           | Tier | Errors                          |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------- | ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- | ------------------------------- |
| `instance_list`        | List configured instances: alias, URL, environment, production flag, whether it is the default, auth mode, identity type, enabled tiers. No network calls; no secrets. | `instance?` (filter: only that instance) | config only                                                                                                                                                                            | R    | none                            |
| `instance_check`       | Connectivity and identity check: who am I, my roles, round-trip time.                                                 | none   | SN-TABLE `sys_user` with the server-constant query `sys_id=javascript:gs.getUserID()` (§10.2.4; confirmed on the PDI at M3 and M8); `sys_user_has_role` (`user=<id>^state=active`, field `role.name`, limit 500; §4.5) | R    | `AUTH_FAILED`, `SN_UNAVAILABLE` |
| `permissions_describe` | Effective tiers per instance, production rules, active profiles, hidden tools and why. Per instance also `roles: "known" \| "unknown"` (with the reason when unknown) and the role count; hidden tools can have the reason `missing_role` with the required roles. Reads the startup result (§4.5); `instance_check` keeps its live query. | `instance?` (filter: only that instance) | config only                                                                                                                                                                            | R    | none                            |

### 8.2 Generic table layer (15)

| Tool                  | Purpose                                                                                                                                | Inputs                                                                                                                               | API / tables                                                                                                        | Tier                                 | Errors                                       |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------- | ------------------------------------ | -------------------------------------------- |
| `table_query`         | Query any table with an encoded query. ServiceNow silently ignores a query on a field the table doesn't have; switchboard does not check query fields against the dictionary, and the description warns the assistant to check the results. | `table`, `query?`, `orderBy?` (field, `desc?`), `includeTotal?`                                                                      | SN-TABLE `GET /api/now/table/{table}`                                                                               | R                                    | `NOT_FOUND` (table)                          |
| `table_get`           | Get one record.                                                                                                                        | `table`, `sysId`, `fullFields?`                                                                                                      | SN-TABLE `GET /api/now/table/{table}/{sys_id}`                                                                      | R                                    | `NOT_FOUND`                                  |
| `table_aggregate`     | Count / avg / sum / min / max with optional group-by and having. `orderBy` is `{by, desc?}` with `by` = `count`, `avg:`/`sum:`/`min:`/`max:<field>` or a `groupBy` field; groups are **sorted by switchboard** (the PDI ignores `sysparm_orderby`, 2026-11-22). `having` is ServiceNow's `aggregate^field^operator^value` (e.g. `count^*^>^10`). `limit` caps the groups. Unknown query fields: as `table_query`. | `table`, `query?`, `groupBy?` (≤3 fields), `count?` (default true), `avg?` `sum?` `min?` `max?` (field lists), `having?`, `orderBy?` | SN-AGG `GET /api/now/stats/{table}` (`sysparm_count`, `sysparm_group_by`, `sysparm_avg_fields` …, `sysparm_having`) | R                                    | `VALIDATION_ERROR`                           |
| `table_schema`        | Fields of a table, including inherited ones: name, label, type, reference, max length, mandatory, read-only. Plus the class hierarchy. | `table`, `includeInherited?` (default true)                                                                                          | SN-TABLE `sys_db_object` (hierarchy), `sys_dictionary` (`nameIN<chain>^elementISNOTEMPTY`)                          | R                                    | `NOT_FOUND`                                  |
| `table_find`          | Find tables by name or label.                                                                                                          | `text`, `limit?`                                                                                                                     | `sys_db_object` (`nameLIKE…^ORlabelLIKE…`)                                                                          | R                                    | none                                         |
| `choice_list`         | Valid choices for a choice field.                                                                                                      | `table`, `field`                                                                                                                     | `sys_choice`                                                                                                        | R                                    | none                                         |
| `record_lookup`       | Resolve a number or display value to sys_id(s). Reads the dictionary first and queries only a field the table has: `number`, else the display field, else `name`; none → `VALIDATION_ERROR`. Numbers are upper-cased; matching is exact (§7.5). A sys_id input is checked with one GET and echoed. | `table`, `value`                                                                                                                     | `sys_dictionary` first, then SN-TABLE on `number`, the display field (`sys_dictionary.display=true`) or `name`       | R                                    | `REFERENCE_AMBIGUOUS`                        |
| `journal_list`        | Comments and work notes for a record, newest first.                                                                                    | `table`, `sysId`, `type?` (`comments\|work_notes\|all`)                                                                              | `sys_journal_field` (`name=<table>^element_id=<sys_id>`) **[verify on a PDI: readable by non-admin]**               | R                                    | `SN_FORBIDDEN`                               |
| `table_create`        | Create a record. The result returns `sys_id`, `number` (when the table has one) and the fields sent.                                   | `table`, `fields` (object of field → string/number/boolean), `updateSetId?` (§8.13 item 2)                                                                          | SN-TABLE `POST`                                                                                                     | by table (§6.3)                      | `FIELD_FORBIDDEN`, `TIMEOUT_UNKNOWN_OUTCOME` |
| `table_update`        | Update named fields on one record. The result returns `sys_id`, `number` and the fields sent.                                          | `table`, `sysId`, `fields`, `updateSetId?` (§8.13 item 2)                                                                                                           | SN-TABLE `PATCH`                                                                                                    | by table                             | `FIELD_FORBIDDEN`                            |
| `table_delete`        | Delete one record.                                                                                                                     | `table`, `sysId`, `confirmToken?`, `updateSetId?` (§8.13 item 2)                                                                                                    | SN-TABLE `DELETE`                                                                                                   | by table, ✓c                         | `CONFIRMATION_REQUIRED`                      |
| `attachment_list`     | List attachment metadata.                                                                                                              | `table?`, `sysId?`, `fileName?`                                                                                                      | SN-ATT `GET /api/now/attachment`                                                                                    | R                                    | none                                         |
| `attachment_download` | Get one attachment's content.                                                                                                          | `attachmentId`, `as?` (`text\|base64`, default by content type), `maxBytes?` (default 256 KiB = 262144, cap 5 MiB). The whole result must also fit `limits.maxResultBytes` (§7.4, default 256 KiB), which is the real cap; for larger files raise that limit                              | SN-ATT `GET /api/now/attachment/{id}` and `/file`                                                                   | R                                    | `RESULT_TOO_LARGE`                           |
| `attachment_upload`   | Attach a file to a record.                                                                                                             | `table`, `sysId`, `fileName`, `contentType`, one of `text` / `base64` / `path` (§12.3)                                               | SN-ATT `POST /api/now/attachment/file?table_name&table_sys_id&file_name`                                            | by table                             | `PATH_FORBIDDEN`                             |
| `attachment_delete`   | Delete an attachment. The tier comes from the attachment's `table_name`: an image-field row `ZZ_YY<table>` is classified by `<table>`; any other value that isn't a valid table name → `elevated`. | `attachmentId`, `confirmToken?`                                                                                                      | SN-ATT `DELETE /api/now/attachment/{id}`                                                                            | by the attachment's `table_name`, ✓c | none                                         |

### 8.3 Incident (6): table `incident` via SN-TABLE

| Tool                | Purpose                                                     | Inputs                                                                                                                                                                                                                | Tier | Errors                                   |
| ------------------- | ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- | ---------------------------------------- |
| `incident_search`   | Find incidents.                                             | `text?` (short description / description / number), `state?` (label), `priority?` (1–5), `assignedToMe?`, `assignmentGroup?`, `caller?`, `openedAfter?` (ISO date), `active?` (default true), `query?` (extra, ANDed) | R    | `CHOICE_UNKNOWN`                         |
| `incident_get`      | Incident with recent journal (last 20) and attachment list. | `id`, `includeJournal?` (default true)                                                                                                                                                                                | R    | `NOT_FOUND`                              |
| `incident_create`   | Create an incident.                                         | `shortDescription`, `description?`, `caller?`, `category?`, `subcategory?`, `impact?` (1–3), `urgency?` (1–3), `assignmentGroup?`, `assignedTo?`, `cmdbCi?`, `extraFields?`                                           | W    | `REFERENCE_*`, `TIMEOUT_UNKNOWN_OUTCOME` |
| `incident_update`   | Update fields.                                              | `id`, the same optional fields as create, `state?` (label)                                                                                                                                                            | W    | `CHOICE_UNKNOWN`                         |
| `incident_add_note` | Add a customer-visible comment or a work note.              | `id`, `text`, `kind` (`comment\|work_note`)                                                                                                                                                                           | W    | none                                     |
| `incident_resolve`  | Resolve or close.                                           | `id`, `closeCode` (label), `closeNotes`, `to?` (`resolved\|closed`, default resolved)                                                                                                                                 | W    | `CHOICE_UNKNOWN`                         |

### 8.4 Problem (5): table `problem` via SN-TABLE

| Tool                    | Purpose                                                                           | Inputs                                                                                                                  | Tier |
| ----------------------- | --------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | ---- |
| `problem_search`        | Find problems.                                                                    | `text?`, `state?`, `assignedToMe?`, `assignmentGroup?`, `active?`, `query?`                                             | R    |
| `problem_get`           | Problem with journal and linked incidents (`incident.parent=<id>`).           | `id`                                                                                                                    | R    |
| `problem_create`        | Create a problem.                                                                 | `shortDescription`, `description?`, `impact?`, `urgency?`, `assignmentGroup?`, `assignedTo?`, `cmdbCi?`, `extraFields?` | W    |
| `problem_update`        | Update fields or state.                                                           | `id`, fields as create, `state?`, `workNote?`                                                                           | W    |
| `problem_link_incident` | Set `parent` (the problem) on one or more incidents (one PATCH each; per-incident results). | `problemId`, `incidentIds` (1–20)                                                                                       | W    |

### 8.5 Change (9): SN-CHG, plus SN-TABLE for search

| Tool                     | Purpose                                        | Inputs                                                                                                    | API                                                                                     | Tier |
| ------------------------ | ---------------------------------------------- | --------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- | ---- |
| `change_search`          | Find change requests.                          | `text?`, `type?` (`normal\|standard\|emergency`), `state?`, `assignmentGroup?`, `plannedAfter?`, `query?` | SN-TABLE `change_request`                                                               | R    |
| `change_get`             | Change with its tasks and current state.       | `id`                                                                                                      | SN-TABLE `change_request`; SN-CHG `GET /api/sn_chg_rest/change/{id}/task`               | R    |
| `change_create`          | Create a normal, emergency or standard change. | `type`, `templateId?` (required for standard), `shortDescription`, `description?`, `fields?`              | SN-CHG `POST /api/sn_chg_rest/change/normal` · `/emergency` · `/standard/{template_id}` | W    |
| `change_update`          | Update a change.                               | `id`, `fields`                                                                                            | SN-CHG `PATCH /api/sn_chg_rest/change/{sys_id}`                                         | W    |
| `change_next_states`     | Valid next states for a change.                | `id`                                                                                                      | SN-CHG `GET /api/sn_chg_rest/change/{id}/nextstates`                                    | R    |
| `change_templates_list`  | Standard change templates.                     | `text?`                                                                                                   | SN-CHG `GET /api/sn_chg_rest/change/standard/template`                                  | R    |
| `change_task_create`     | Add a change task.                             | `changeId`, `shortDescription`, `fields?`                                                                 | SN-CHG `POST /api/sn_chg_rest/change/{id}/task`                                         | W    |
| `change_conflict_check`  | Start conflict checking (non-blocking).        | `id`                                                                                                      | SN-CHG `POST /api/sn_chg_rest/change/{id}/conflict`                                     | W    |
| `change_conflict_status` | Status/results of the last conflict check.     | `id`                                                                                                      | SN-CHG `GET /api/sn_chg_rest/change/{id}/conflict`                                      | R    |

Required roles (SN-CHG): GET needs `itil`, `sn_change_read`, `change_manager` or `admin`; POST/PATCH needs `itil`, `change_manager` or `admin`. Missing roles → `SN_FORBIDDEN` with the role list as a hint.

### 8.6 Service catalog, requests and approvals (7)

| Tool               | Purpose                                                                   | Inputs                                                                   | API                                                                                                                                                                 | Tier |
| ------------------ | ------------------------------------------------------------------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- |
| `catalog_search`   | Search orderable items.                                                   | `text`, `catalogId?`, `categoryId?`                                      | SN-SC `GET /api/sn_sc/servicecatalog/items` (`sysparm_text`, `sysparm_catalog`, `sysparm_category`, `sysparm_limit`, `sysparm_offset`; names confirmed on the PDI). SN-SC is not the Table API: of the common inputs only `limit`, `offset` and `fields` apply (no `displayValue`) | R    |
| `catalog_item_get` | Item details including variables (name, label, type, mandatory, choices). | `itemId`                                                                 | SN-SC `GET /api/sn_sc/servicecatalog/items/{sys_id}`                                                                                                                | R    |
| `catalog_order`    | Order an item now.                                                        | `itemId`, `variables` (object), `quantity?` (default 1), `requestedFor?` | SN-SC `POST /api/sn_sc/servicecatalog/items/{sys_id}/order_now` (`sysparm_quantity`, `variables`, `sysparm_requested_for`; confirmed on the PDI). The response gives the REQ `number` and `request_id`, not the RITM: find the items with `request_search` on that number | W    |
| `request_search`   | Find requested items.                                                     | `requestedForMe?`, `requestedFor?`, `state?`, `text?`                    | SN-TABLE `sc_req_item`                                                                                                                                              | R    |
| `request_item_get` | Requested item with its variable values.                                  | `id`                                                                     | SN-TABLE `sc_req_item`; `sc_item_option_mtom` (`request_item=<id>`, dot-walk to the variable name/value; confirmed on the PDI)                                       | R    |
| `approval_list`    | Pending approvals (mine by default).                                      | `mine?` (default true), `state?` (default `requested`), `sourceTable?`   | SN-TABLE `sysapproval_approver`. `source_table` is empty on rows made through the Table API, so `sourceTable` misses those | R    |
| `approval_decide`  | Approve or reject one approval.                                           | `approvalId`, `decision` (`approved\|rejected`), `comments?`             | SN-TABLE `PATCH sysapproval_approver` (`state`, `comments`)                                                                                                         | W    |

### 8.7 Knowledge (5)

| Tool                | Purpose                                           | Inputs                                                            | API                                                                                                                                                                                                                                                                                                                                                                                           | Tier |
| ------------------- | ------------------------------------------------- | ----------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- |
| `kb_search`         | Search articles.                                  | `text`, `kbId?`, `language?`                                      | SN-KM `GET /api/sn_km_api/knowledge/articles` (`query`, `kb`, `language`, `limit`, `offset`, `fields`). If that returns `SN_API_UNAVAILABLE` or 400, **fall back** to SN-TABLE `kb_knowledge` (`workflow_state=published^short_descriptionLIKE…^ORtextLIKE…`) and say so in the result (`source: "table"` plus a `fallback` object with the reason; KM results carry `source: "km_api"`). The KM API is absent on the PDI (confirmed 2026-11-22), so there the fallback is the normal path | R    |
| `kb_article_get`    | Article content and metadata.                     | `id`                                                              | SN-KM `GET /api/sn_km_api/knowledge/articles/{id}`; fallback SN-TABLE `kb_knowledge`                                                                                                                                                                                                                                                                                                          | R    |
| `kb_list_bases`     | Knowledge bases.                                  | `text?`                                                           | SN-TABLE `kb_knowledge_base`                                                                                                                                                                                                                                                                                                                                                                  | R    |
| `kb_article_create` | Create a draft article (the KM API is read-only). | `kbId`, `shortDescription`, `text` (HTML), `category?`, `fields?` | SN-TABLE `POST kb_knowledge` (`workflow_state` left at its default and refused in `fields`). `kbId` is a knowledge base title or sys_id; `category` a `kb_category.label` or sys_id | W    |
| `kb_article_update` | Update an article.                                | `id`, `fields`                                                    | SN-TABLE `PATCH kb_knowledge`                                                                                                                                                                                                                                                                                                                                                                 | W    |

### 8.8 Users, groups and roles (8)

| Tool                  | Purpose                                                                                | Inputs                                    | API / tables               | Tier                                  |
| --------------------- | -------------------------------------------------------------------------------------- | ----------------------------------------- | -------------------------- | ------------------------------------- |
| `user_search`         | Find users (password fields never returned).                                           | `text?` (name/user_name/email), `active?` | `sys_user`                 | R                                     |
| `user_get`            | User with roles (`sys_user_has_role`) and groups (`sys_user_grmember`).                | `id` (sys_id or user_name)                | SN-TABLE                   | R                                     |
| `group_search`        | Find groups.                                                                           | `text?`, `active?`                        | `sys_user_group`           | R                                     |
| `group_get`           | Group with members and roles (`sys_group_has_role`).                                   | `id`                                      | SN-TABLE                   | R                                     |
| `group_member_add`    | Add a user to a group.                                                                 | `groupId`, `userId`                       | `POST sys_user_grmember`   | W, or **E if the group has any role** |
| `group_member_remove` | Remove a user from a group.                                                            | `groupId`, `userId`, `confirmToken?`      | `DELETE sys_user_grmember` | W/E as above, ✓c                      |
| `role_grant`          | Grant a role directly to a user.                                                       | `userId`, `role` (name or sys_id)         | `POST sys_user_has_role`   | E, ✓c                                 |
| `role_revoke`         | Remove a directly granted role (inherited roles → `VALIDATION_ERROR` with the source). | `userId`, `role`, `confirmToken?`         | `DELETE sys_user_has_role` | E, ✓c                                 |

### 8.9 CMDB (9)

| Tool                   | Purpose                                                                              | Inputs                                                                            | API                                                                                                                                                              | Tier  |
| ---------------------- | ------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----- |
| `cmdb_class_list`      | CI classes under a base class.                                                       | `baseClass?` (default `cmdb_ci`), `text?`, `depth?` (1–5, default 2)              | SN-TABLE `sys_db_object` (`super_class` traversal)                                                                                                               | R     |
| `cmdb_class_describe`  | Class attributes, identification rules, relationship rules.                          | `className`                                                                       | SN-CMDBM `GET /api/now/cmdb/meta/{className}`                                                                                                                    | R     |
| `cmdb_ci_search`       | Query CIs of a class.                                                                | `className`, `query?`                                                             | SN-CMDBI `GET /api/now/cmdb/instance/{className}` (`sysparm_query`, `sysparm_limit`, `sysparm_offset`)                                                           | R     |
| `cmdb_ci_get`          | CI attributes plus inbound/outbound relations.                                       | `className`, `sysId`                                                              | SN-CMDBI `GET /api/now/cmdb/instance/{className}/{sys_id}`                                                                                                       | R     |
| `cmdb_ci_relations`    | Relationship graph around a CI (breadth-first, capped at 200 nodes).                 | `sysId`, `depth?` (1–3), `direction?` (`up\|down\|both`), `relTypes?`             | SN-TABLE `cmdb_rel_ci` (`parent=`/`child=`)                                                                                                                      | R     |
| `cmdb_ci_upsert`       | Create or update a CI through identification and reconciliation (avoids duplicates). | `className`, `values` (object), `relations?` (`[{ className, values, type, direction }]`), `dataSource?` (default from config) | SN-IRE `POST /api/now/identifyreconcile?sysparm_data_source=<source>` (body `{ items:[{ className, values }], relations:[{ type, parent, child }] }`, `parent`/`child` are item indexes) | C     |
| `cmdb_ci_update`       | Update CI attributes by sys_id.                                                      | `className`, `sysId`, `attributes`, `source?`                                     | SN-CMDBI `PATCH /api/now/cmdb/instance/{className}/{sys_id}` (`attributes`, `source`)                                                                            | C     |
| `cmdb_relation_add`    | Add inbound/outbound relations.                                                      | `className`, `sysId`, `outbound?` / `inbound?` (`[{ target, type }]`), `source?`  | SN-CMDBI `POST …/{sys_id}/relation`                                                                                                                              | C     |
| `cmdb_relation_delete` | Delete one relation.                                                                 | `className`, `sysId`, `relSysId`, `confirmToken?`                                 | SN-CMDBI `DELETE …/{sys_id}/relation/{rel_sys_id}`                                                                                                               | C, ✓c |

IRE notes (SN-IRE, confirmed 2026-11-22): the data source is the `sysparm_data_source` query parameter and must be a `discovery_source` choice; a refused item comes back as HTTP 200 with `items[].errors`, which the tool reports as `SN_BAD_REQUEST`. `relations` lists related CIs, which IRE identifies too; `type` is a relationship type name (e.g. `Runs on::Runs`) and `direction` `outbound` means the upserted CI is the parent. `cmdb_ci_search` returns `sys_id` and `name` per CI (the Instance API's list shape); `cmdb_ci_get` returns the attributes.

CMDB Instance API notes (SN-CMDBI): `source` must be one of the `discovery_source` choice values on `cmdb_ci`, and the API needs the `itil` role. `cmdb_ci_upsert` is the only CI _create_ path. CI delete isn't offered as a domain tool (use `table_delete`, tier C, ✓c).

### 8.10 Update sets and CI/CD (11)

| Tool                     | Purpose                                                                                                           | Inputs                                                                                           | API / tables                                                                                                                                                            | Tier          |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------- |
| `update_set_list`        | List update sets.                                                                                                 | `state?` (`in progress\|complete\|ignore`), `application?`, `text?`                              | SN-TABLE `sys_update_set`                                                                                                                                               | R             |
| `update_set_get`         | Update set with change counts by type and the first 50 changes.                                                   | `id`                                                                                             | `sys_update_set`; `sys_update_xml` (`update_set=<id>`; fields `name,type,target_name,action,sys_updated_on`)                                                            | R             |
| `update_set_current_get` | The API identity's current update set and application.                                                            | none                                                                                             | `sys_user_preference` (`user=<me>^name=sys_update_set`; the per-scope preference is `updateSetForScope<sys_scope sys_id>`; there is no `apps.current_app` row)                       | R             |
| `update_set_create`      | Create an update set.                                                                                             | `name`, `description?`, `scope?` (scope name or `sys_scope` sys_id; default `global`)            | SN-CICDUS `POST /api/sn_cicd/update_set/create` (`update_set_name`, `description`, `scope` or `sys_id`); on `SN_FORBIDDEN` or `SN_API_UNAVAILABLE`, fall back to SN-TABLE `POST sys_update_set`. It does not make the new set current (`update_set_set_current` does) | W             |
| `update_set_set_current` | Make an update set current for the API identity (affects that user's UI sessions too; stated in the description). | `id`                                                                                             | Upsert both `sys_user_preference` rows: `sys_update_set` and `updateSetForScope<sys_scope sys_id>`                                                                                                                      | W             |
| `update_set_complete`    | Mark an update set complete.                                                                                      | `id`, `confirmToken?`                                                                            | SN-TABLE `PATCH sys_update_set` (`state=complete`)                                                                                                                      | W, ✓c on prod |
| `update_set_retrieve`    | Retrieve an update set from a remote instance.                                                                    | `updateSetId`, `updateSourceId?`, `updateSourceInstanceId?`, `autoPreview?`, `cleanupRetrieved?` | SN-CICDUS `POST /api/sn_cicd/update_set/retrieve` → progress id                                                                                                         | E             |
| `update_set_preview`     | Preview a retrieved update set.                                                                                   | `remoteUpdateSetId`                                                                              | SN-CICDUS `POST /api/sn_cicd/update_set/preview/{id}` → progress id                                                                                                     | E             |
| `update_set_commit`      | Commit a retrieved update set.                                                                                    | `remoteUpdateSetId`, `forceCommit?`, `confirmToken?`                                             | SN-CICDUS `POST /api/sn_cicd/update_set/commit/{id}` → progress id                                                                                                      | E, ✓c         |
| `update_set_back_out`    | Back out an installed update set.                                                                                 | `updateSetId`, `rollbackInstalls?` (default true), `confirmToken?`                               | SN-CICDUS `POST /api/sn_cicd/update_set/back_out` → progress id                                                                                                         | E, ✓c         |
| `cicd_progress_get`      | Progress of any CI/CD operation.                                                                                  | `progressId`                                                                                     | SN-CICD `GET /api/sn_cicd/progress/{id}`. Status: 0 Pending, 1 Running, 2 Successful, 3 Failed, 4 Canceled                                                              | R             |

CI/CD endpoints need `sn_cicd.sys_ci_automation` (or `admin`). The role exists on the PDI (confirmed 2026-11-21).

Deleting an update set needs `update_set_admin`, not `admin`. `table_delete` on `sys_update_set` is therefore refused for an identity that holds only `admin` (confirmed on the PDI 2026-11-22).

### 8.11 Developer artifacts and properties (7)

`type` enum → table and script field(s):

| `type`                   | Table                | Script/body fields                           |
| ------------------------ | -------------------- | -------------------------------------------- |
| `script_include`         | `sys_script_include` | `script`                                     |
| `business_rule`          | `sys_script`         | `script`                                     |
| `client_script`          | `sys_script_client`  | `script`                                     |
| `ui_action`              | `sys_ui_action`      | `script`, `client_script_v2`                 |
| `ui_policy`              | `sys_ui_policy`      | `script_true`, `script_false`                |
| `ui_script`              | `sys_ui_script`      | `script`                                     |
| `ui_page`                | `sys_ui_page`        | `html`, `client_script`, `processing_script` |
| `scheduled_job`          | `sysauto_script`     | `script`                                     |
| `fix_script`             | `sys_script_fix`     | `script`                                     |
| `acl`                    | `sys_security_acl`   | `script`                                     |
| `scripted_rest_api`      | `sys_ws_definition`  | none                                         |
| `scripted_rest_resource` | `sys_ws_operation`   | `operation_script`                           |
| `widget`                 | `sp_widget`          | `script`, `client_script`, `template`, `css` |

Field names confirmed on the PDI (2026-11-22). The name field is `name`, except `sys_ui_policy`, which has none and uses `short_description`. `sys_ui_page`, `sys_script_fix` and `sp_widget` have no `active` field.

| Tool                  | Purpose                                                                                      | Inputs                                                     | Tier  | Errors                                              |
| --------------------- | -------------------------------------------------------------------------------------------- | ---------------------------------------------------------- | ----- | --------------------------------------------------- |
| `dev_artifact_list`   | List artifacts of a type (script fields excluded).                                           | `type`, `text?` (name LIKE), `scope?`, `active?`, `query?` | R     | none                                                |
| `dev_artifact_get`    | One artifact with full script fields.                                                        | `type`, `id` (sys_id or exact name)                        | R     | `REFERENCE_AMBIGUOUS`                               |
| `dev_artifact_create` | Create an artifact in the current update set.                                                | `type`, `fields`                                           | E     | `DEFAULT_UPDATE_SET`, `UPDATE_SET_MISMATCH` (§8.13) |
| `dev_artifact_update` | Update an artifact in the current update set.                                                | `type`, `id`, `fields`                                     | E     | same as create                                      |
| `script_search`       | Search script bodies across types (`<field>LIKE<text>`; at most 50 hits, 20 per type).       | `text` (≥3 chars), `types?` (default all script-bearing)   | R     | none                                                |
| `property_get`        | Read system properties (password-type values always redacted).                               | `names` (1–50) or `prefix`                                 | R     | none                                                |
| `property_set`        | Set an existing property, or create one with a `type`. Refuses `password`/`password2` types, and a `type` that differs from an existing property's. Subject to §8.13 (`DEFAULT_UPDATE_SET`, `UPDATE_SET_MISMATCH`). | `name`, `value`, `type?`, `description?`, `confirmToken?`  | E, ✓c | `FIELD_FORBIDDEN`, `DEFAULT_UPDATE_SET`, `UPDATE_SET_MISMATCH` |

ACL writes may need an elevated security role session on high-security instances. A 403 on `sys_security_acl` → `SN_FORBIDDEN` with the hint "security_admin elevation may be required" **[verify on a PDI]**.

### 8.12 Flow Designer (read only) and reporting (9)

| Tool                  | Purpose                                                                                                                                                                                                                                  | Inputs                                                  | API / tables                                                                                                                                                                                                                                                                | Tier |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- |
| `flow_list`           | List flows and subflows.                                                                                                                                                                                                                 | `text?`, `active?`, `kind?` (`flow\|subflow`), `scope?` | SN-TABLE `sys_hub_flow` (confirmed on the PDI; extends `sys_hub_flow_base`)                                                                                                                                                                                                 | R    |
| `flow_get`            | Flow summary: trigger, ordered actions and logic, inputs/outputs.                                                                                                                                                                        | `id`                                                    | `sys_hub_flow`; `sys_hub_trigger_instance_v2`, `sys_hub_action_instance_v2`, `sys_hub_flow_logic_instance_v2`, `sys_hub_sub_flow_instance_v2` (`flow=<id>`), `sys_hub_flow_input`/`sys_hub_flow_output` (tables confirmed on the PDI; linking fields **[verify on a PDI]**) | R    |
| `flow_execution_list` | Recent executions.                                                                                                                                                                                                                       | `flowId?`, `state?`, `since?`, `errorsOnly?`            | `sys_flow_context` (fields confirmed: `name, state, error_state, error_message, run_time, source_table, source_record, flow, is_test_run`)                                                                                                                                  | R    |
| `flow_execution_get`  | One execution with error details and log lines.                                                                                                                                                                                          | `contextId`                                             | `sys_flow_context`; `sys_flow_log` (`context=<id>` **[verify on a PDI]**)                                                                                                                                                                                                   | R    |
| `flow_action_list`    | Available action types.                                                                                                                                                                                                                  | `text?`, `scope?`                                       | `sys_hub_action_type_definition`                                                                                                                                                                                                                                            | R    |
| `report_list`         | Find reports.                                                                                                                                                                                                                            | `text?`, `table?`                                       | SN-TABLE `sys_report`                                                                                                                                                                                                                                                       | R    |
| `report_get`          | Report definition.                                                                                                                                                                                                                       | `id`                                                    | `sys_report` (`title, table, filter, type, field, aggregate, sumfield, …` **[verify on a PDI]**)                                                                                                                                                                            | R    |
| `report_run`          | Compute a list/bar/pie-style report's numbers using the Aggregate API with the report's table, filter, group-by and aggregate. Unsupported report types → `REPORT_UNSUPPORTED`. A filter that fails §10.2 → `REPORT_FILTER_UNSUPPORTED`. | `id`, `limit?`                                          | `sys_report` + SN-AGG                                                                                                                                                                                                                                                       | R    |
| `pa_scorecard_get`    | Performance Analytics scorecard for an indicator.                                                                                                                                                                                        | `indicator` (sys_id/uuid), `breakdown?`, `period?`      | SN-PA `GET /api/now/pa/scorecards` **[verify parameters; PA may be inactive on a PDI → `SN_API_UNAVAILABLE`]**                                                                                                                                                              | R    |

### 8.13 Update-set discipline for metadata writes

Applies to `dev_artifact_create/update`, all ATF write tools, and `table_create/update/delete` when the target extends `sys_metadata`:

1. Read the current update set (`update_set_current_get` logic). If it's the **Default** set (`is_default=true`), or a set whose state is not `in progress` (a completed set stays current but can't record changes), and `updateSet.requireNonDefault` is true (the default) → `DEFAULT_UPDATE_SET`. The hint says to create or choose one with `update_set_create` / `update_set_set_current`.
2. The tool MAY take `updateSetId?`. If given and it isn't current, the tool makes it current first (tier W; reported in the result).
3. After the write, check `sys_update_xml` for the newest row whose `name` ends with `_<sys_id>` (`ENDSWITH`, which also covers a record whose class differs from the table named in the call; the `<table>_<sys_id>` name format was confirmed on the PDI 2026-11-22). If it landed in a different update set → `UPDATE_SET_MISMATCH` (the write stands; the result reports where it went). If there is no row, the result carries `updateSetCheck: not_recorded`; if the read fails (other than 401), `updateSetCheck: unverified`. Neither fails the call, because the write already happened.
4. The result always includes `updateSet: { sysId, name }`.

### 8.14 ATF: see §11.6 (20 tools)

### 8.15 Count

Meta 3 + Generic 15 + Incident 6 + Problem 5 + Change 9 + Catalog 7 + Knowledge 5 + Identity 8 + CMDB 9 + Update sets 11 + Dev 7 + Flow 5 + Reporting 4 + ATF 20 + Catalog authoring 3 = **117**. New tools need a spec change and MUST keep the total ≤ 120.

### 8.16 Catalog authoring (3)

All three tools use the Table API only. Writes follow §8.13: every record lands in the current update set, a Default or non-`in progress` set is refused, each write's landing set is checked, and `updateSetId?` is accepted. All three tools share one definition shape.

**Item** (`catalog_item_build` only):

| Field              | Meaning                                                                                                                  |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| `id?`              | sys_id of an existing item. Pins the match (see Matching).                                                              |
| `name`             | Item name.                                                                                                               |
| `catalogs`         | 1–10 catalogs, each a title or sys_id (§7.5).                                                                           |
| `categories?`      | Up to 10 categories, each a title or sys_id, resolved within the given catalogs.                                         |
| `shortDescription?`, `description?` | `description` is HTML.                                                                                  |
| `active?`          | Default `true` on create; left unchanged on update unless given.                                                         |
| `flow?`            | Fulfillment flow (`sys_hub_flow` name or sys_id).                                                                        |
| `availableFor?`, `notAvailableFor?` | User criteria (names or sys_ids, up to 20 each).                                                        |
| `fields?`          | Any other `sc_cat_item` field (a §10.3 field map), e.g. price or quantity options. Keys owned by the inputs above are refused. |

**Variable set** (`catalog_variable_set_build` only): `id?`, `internalName`, `title`, `kind` (`single_row` | `multi_row`), `description?`, `fields?`.

**Form content** (both build tools):

- **`sections?`** (≤ 50): `{ name, title?, showTitle?, layout? }`.
  - A section becomes a container on the form.
  - `layout` is a container layout label from the instance's choices. The default is the one-column layout. An unknown label → `CHOICE_UNKNOWN`, listing the valid labels.
  - Not allowed on multi-row sets.
- **`variables?`** (≤ 200), **in form order**:

  | Field          | Meaning |
  | -------------- | ------- |
  | `name`         | Variable name (§10.1 field name rule). The match key. |
  | `question`     | Question text. |
  | `type`         | The platform's variable type **label** (e.g. "Select Box"). Mapped to its value through `sys_choice` (§7.6), so codes are never hard-coded. Container labels are refused; use `sections`. |
  | `section?`, `column?` | `column` is 1 or 2, default 1. Where the question sits on the form. |
  | `after?` / `before?` | Places the variable next to another variable or a section (by name). Used for adding one question to an existing form (see Placement). |
  | `mandatory?`, `readOnly?`, `active?` | |
  | `helpText?`, `tooltip?`, `exampleText?` | |
  | `defaultValue?` | A literal, or a `javascript:` expression (e.g. default to the current user). Stored, never run by switchboard (§10.2 item 6). |
  | `choices?`     | ≤ 100 `{ label, value?, order?, price? }`, for choice-type variables. `value` defaults to the label. |
  | `reference?`   | `{ table, qualifier? \| qualifierScript? \| dynamicFilter? }`, for reference and list-collector types. At most one of the three. **`qualifier`:** a simple encoded query, validated by §10.2 with its fields checked on `table`. **`qualifierScript`:** an advanced qualifier starting with `javascript:` (§10.2 item 6). **`dynamicFilter`:** a dynamic filter option by name or sys_id. Platform fields (confirmed on the PDI): `use_reference_qualifier` = `simple` (`reference_qual_condition`), `dynamic` (`dynamic_ref_qual` → `sys_filter_option_dynamic`) or `advanced` (`reference_qual`); list collectors keep the table in `list_table`. |
  | `lookup?`      | `{ table, valueField, labelFields }`, for lookup types. |
  | `fields?`      | Any other `item_option_new` field (§10.3). Structural keys (`cat_item`, `variable_set`, `type`, `order`, `name`) are refused. |

- **`variableSets?`** (≤ 20, items only): names or sys_ids of existing sets to attach, in order.
- **`uiPolicies?`** (≤ 50): `{ name, when: [{ variable, operator, value? }], match?: all|any, onLoad?, reverseIfFalse?, actions: [{ variable, visible?, mandatory?, readOnly? }] }`.
  - `operator` is one of `=, !=, ISEMPTY, ISNOTEMPTY, LIKE, NOT LIKE, IN`.
  - switchboard builds the condition, translating variable names to the platform's variable-reference encoding (`IO:<sys_id>`, joined by `^` or `^OR`, ending `^EQ`).
  - An action field left out means "leave alone". An action may name a section (its container start) as well as a variable.
  - **Platform limit (confirmed on the PDI):** the Table API won't store a new action's link to its policy, or the variable an action points at. So builds match, update (condition, `match`, `onLoad`, `reverseIfFalse`, and the `visible` / `mandatory` / `readOnly` of existing actions) and delete UI policies made in the UI, but a new policy, a new action, or a change to an action's variable is a problem ("create it in the UI").
- **`clientScripts?`** (≤ 20): `{ name, type: onLoad|onChange|onSubmit, variable? (required for onChange), script, uiType?: desktop|mobile|all }`. Script size follows §10.3. `uiType` defaults to `all` on create.
  - onLoad and onSubmit scripts are created and updated.
  - **Platform limit (confirmed on the PDI):** the Table API won't store the variable an onChange script watches. A new onChange script, or a change to its `variable`, is a problem ("create it in the UI"); an existing one's `script` and `uiType` can be updated.

**Placement (where each question sits on the form):**

A definition can be a whole form, such as a full spreadsheet, or just a change, such as "add a text field after Phone number". The same rule handles both:

1. **Start from the current form.** That is the item's existing form order, or an empty form for a new item.
2. **Place each listed variable, in array order:**
   - With `after` / `before`, it goes next to that anchor. The anchor can be an existing or listed variable, or a section (its start or end).
   - Without an anchor, it goes right after the previous variable in the array.
   - The first variable without an anchor keeps its current place, or goes at the end of its section and column (or of the form) if it is new.

   So a full sheet comes out exactly in sheet order, and a one-variable change touches only that variable.
3. **Sections:** a section's variables must end up contiguous. switchboard writes the container start before a section's first variable, a split before its first column-2 variable (two-column layouts only), and the end after its last variable.
4. **Order numbers:** switchboard owns `order` and renumbers only where needed, in steps of 100. A record whose order doesn't change isn't written. An `order` key in `fields` is refused.
5. **No nesting:** nested sections are not supported in v1.

**Matching (makes re-runs safe):**

- The item is matched by `id`, else by `name` within the first catalog: 0 matches → create, 1 → update, more than 1 → `REFERENCE_AMBIGUOUS`. A variable set is matched by `id`, else by `internalName`.
- Within the item or set:
  - variables by `name`
  - sections by their container names (`<name>`, `<name>_split`, `<name>_end`)
  - choices by `value`
  - UI policies by `name`, and their actions by variable
  - client scripts by `name`
- Only the values given are written. A record whose values already match is skipped, so no update-set entry is made for it.
- A re-run after a failure picks up where the last run stopped.

**Adding, keeping and removing:**

- **Only listed things are written.** A build creates or updates only what the definition lists. Nothing the user didn't state is ever added.
- **Adding later:** a later call with just the new variable (and an `after`/`before`) adds it, and leaves the rest of the form alone.
- **Unlisted records are kept.** Variables, sections, choices, UI policies, actions and client scripts that already exist on the item or set but aren't listed stay as they are, and are reported as `unmanaged`.
- **Removing** happens only on request, and always needs confirmation (§6.5):
  - `remove?` deletes named records, e.g. `{ variables: ["old_field"], uiPolicies: ["…"] }`. This is the "take that field off" case.
  - `removeUnlisted: true` makes the definition the source of truth: everything unlisted is deleted. Use it when re-importing an edited sheet from which rows were dropped.
  - Either way, attached variable sets are only detached. A set itself is never deleted.

**Validation and `dryRun`:**

- Every run first resolves and checks the whole definition, collecting **all** problems instead of stopping at the first. It checks:
  - catalogs, categories, the flow, user criteria and variable sets exist
  - type labels, choices required by the type, reference and lookup tables (`sys_db_object`), and lookup fields (dictionary)
  - simple `qualifier`s: §10.2 applies, and their fields must exist on the target table
  - `qualifierScript` and `javascript:` default values: checked only for the prefix and the size limit, never run
  - `dynamicFilter`: the option exists
  - `after`/`before` anchors exist, and `remove` names exist
  - section contiguity and column limits
  - duplicate names
  - UI policy and onChange variables are known, and no new UI policy, new action, new onChange script or changed action / onChange variable is asked for (the platform limits above)
  - the §8.13 update-set state
- Any problem → `VALIDATION_ERROR` with `problems: [{ path, message }]`, and no writes.
- `dryRun: true` stops after this check and returns the plan: per record kind, what would be created, updated, left unchanged, left unmanaged or removed, plus the target update set.

**Writes and results:**

- Writes run in a fixed order: item, sections and variables, choices, set attachments, UI policies and actions, client scripts.
- The tools are not transactional (§14): on a failure they return `completed`, `failed` and `notAttempted`. Write timeouts follow §7.3: `TIMEOUT_UNKNOWN_OUTCOME` in `failed`, never retried. Re-running is the repair.
- The result has the item or set `sysId`, the per-kind counts, the names changed, `unmanaged`, and `updateSet: { sysId, name }`.

| Tool                         | Inputs                                                                                                          | Tier                   | Errors                                                                                       |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------- | ---------------------- | -------------------------------------------------------------------------------------------- |
| `catalog_item_build`         | `item`, `sections?`, `variables?`, `variableSets?`, `uiPolicies?`, `clientScripts?`, `dryRun?`, `remove?`, `removeUnlisted?`, `updateSetId?`, `confirmToken?` | E, ✓c with removals | `VALIDATION_ERROR` (with `problems`), `REFERENCE_AMBIGUOUS`, `DEFAULT_UPDATE_SET`, `UPDATE_SET_MISMATCH` |
| `catalog_variable_set_build` | `set`, `sections?`, `variables?`, `uiPolicies?`, `clientScripts?`, `dryRun?`, `remove?`, `removeUnlisted?`, `updateSetId?`, `confirmToken?` | E, ✓c with removals | same                                                                                          |
| `catalog_item_export`        | `kind?` (`item` \| `variable_set`, default `item`), `id` (sys_id or exact name), `catalog?`                     | R                      | `REFERENCE_AMBIGUOUS`, `NOT_FOUND`                                                            |

**Export notes:**

- `catalog_item_export` returns the definition in build order, with sections and columns rebuilt from the containers, and scripts whole (cut only to fit `limits.maxResultBytes`, as `dev_artifact_get` does).
- Variables that belong to an attached set appear under `variableSets` only.
- Script qualifiers and `javascript:` default values are exported as `qualifierScript` / `defaultValue`.
- Anything the shape can't express (nested containers, an unknown type) is listed in `notExpressible`, so the definition isn't silently lossy.
- Default values of masked-type variables are redacted.

**Tables used** (field names confirmed on the PDI, PLAN.md Platform facts): `sc_cat_item`, `sc_cat_item_category`, `sc_cat_item_user_criteria_mtom`, `sc_cat_item_user_criteria_no_mtom`, `item_option_new`, `question_choice`, `item_option_new_set`, `io_set_item`, `catalog_ui_policy`, `catalog_ui_policy_action`, `catalog_script_client`.

---

## 9. Tool groups and role-based profiles

Groups: `meta`, `generic_read` (table_query/get/aggregate/schema/find, choice_list, record_lookup, journal_list, attachment_list/download), `generic_write` (table_create/update/delete, attachment_upload/delete), `incident`, `problem`, `change`, `catalog`, `knowledge`, `identity`, `cmdb`, `updateset`, `dev`, `flow`, `reporting`, `atf`, `catalog_admin` (catalog_item_build, catalog_variable_set_build, catalog_item_export).

| Profile              | Groups                                                                                     | ≈ tools |
| -------------------- | ------------------------------------------------------------------------------------------ | ------- |
| `minimal`            | meta, generic_read, generic_write                                                          | 18      |
| `service_desk`       | meta, generic_read, incident, catalog, knowledge, and the read tools of identity           | 35      |
| `standard` (default) | meta, generic_read, generic_write, incident, problem, change, catalog, knowledge, identity | 58      |
| `itsm`               | standard + reporting                                                                       | 62      |
| `developer`          | meta, generic_read, generic_write, updateset, dev, flow, reporting, atf, catalog_admin     | 68      |
| `cmdb`               | meta, generic_read, generic_write, cmdb, reporting                                         | 31      |
| `consultant`         | read tools of all groups (66), plus all updateset and atf tools                            | 84      |
| `admin`              | all groups                                                                                 | 117     |

Profiles combine (`--profile developer,cmdb` or `"profiles": [...]`) as a union. Tier filtering (§2.5) applies after profile filtering. "Read tools" means tools with static tier R. The counts above are exact (a unit test asserts them).

---

## 10. Input validation (runtime, every tool)

### 10.1 Identifiers

| Kind              | Rule                                                                                                 |
| ----------------- | ---------------------------------------------------------------------------------------------------- |
| table name        | `^[a-z][a-z0-9_]{0,79}$` (covers `u_*` and `x_<vendor>_<app>_*`)                                     |
| field name        | `^[a-z_][a-z0-9_]{0,79}$`; dot-walk paths up to 4 segments joined by `.`                             |
| sys_id            | `^[0-9a-f]{32}$`                                                                                     |
| record number     | `^[A-Z]{2,8}[0-9]{4,12}$`                                                                            |
| instance alias    | `^[a-z][a-z0-9_-]{0,31}$`                                                                            |
| user_name lookups | 1–100 chars, no control characters                                                                   |
| free text         | ≤ 1000 chars, no control characters except `\n` and `\t`; inserted into queries only through §10.2.3 |

### 10.2 Encoded queries

1. **Limits:** ≤ 4000 chars; no control characters; no `\r`/`\n`.
2. **Tokenise** on `^`, recognising `^OR`, `^NQ`, `^EQ`, `ORDERBY<field>`, `ORDERBYDESC<field>`, `GROUPBY<field>`. Each condition MUST be `<field><OPERATOR><value>`. The field passes §10.1, and the operator comes from this allow-list: `=, !=, >, >=, <, <=, LIKE, NOT LIKE, STARTSWITH, ENDSWITH, IN, NOT IN, ISEMPTY, ISNOTEMPTY, ANYTHING, EMPTYSTRING, BETWEEN, SAMEAS, NSAMEAS, GT_FIELD, LT_FIELD, GT_OR_EQUALS_FIELD, LT_OR_EQUALS_FIELD, ON, NOTON, DATEPART, RELATIVEGT, RELATIVELT, RELATIVEGE, RELATIVELE, RELATIVEEE, MORETHAN, LESSTHAN, DYNAMIC, INSTANCEOF, VALCHANGES, CHANGESFROM, CHANGESTO`. Match operators longest first. Unknown → `VALIDATION_ERROR` naming the segment.
3. **Values built from free text** (search tools) are escaped. `^` is not allowed inside a free-text value (rejected with a message), because the platform has no escape for it **[verify on a PDI: whether `^^` escapes a caret]**.
4. **`javascript:` is forbidden** (case-insensitive, after URL-decoding once and stripping whitespace), with one exception: values that exactly match this allow-list of argument-less or integer-argument GlideSystem date and user helpers:
   - `javascript:gs.(beginningOf|endOf)(Today|Yesterday|Tomorrow|ThisWeek|LastWeek|NextWeek|ThisMonth|LastMonth|NextMonth|ThisQuarter|LastQuarter|ThisYear|LastYear)\(\)`
   - `javascript:gs.(daysAgo|daysAgoStart|daysAgoEnd|hoursAgo|hoursAgoStart|hoursAgoEnd|minutesAgo|minutesAgoStart|minutesAgoEnd|monthsAgo|monthsAgoStart|monthsAgoEnd|quartersAgo|quartersAgoStart|quartersAgoEnd|yearsAgo)\(-?\d{1,4}\)`
   - `javascript:gs.getUserID()`

   **[verify on a PDI: each helper exists in the PDI's release]**

5. The validator is a pure function with exhaustive unit tests (including bypass attempts: mixed case, URL-encoding, whitespace, `java\u0000script:`, nested `@` date syntax).
6. **Stored values.** This section governs queries switchboard **sends** (`sysparm_query` and the like). A few catalog values are **stored** as metadata instead, and these MAY start with `javascript:`:
   - **Which values:** a variable's `reference.qualifierScript` and `defaultValue`, through `catalog_item_build` and `catalog_variable_set_build` (tier `elevated`, §8.16).
   - **Script field rules:** they are treated as script fields (§10.3 size limit).
   - **Never run by switchboard:** they are never placed in a query, never evaluated, and never used to test a qualifier during validation or a dry run.
   - **Why this fits §1.2:** code is authored under `elevated` and run by the platform, never by switchboard.

   Everywhere else, item 4 and its allow-list apply unchanged.

### 10.3 Field maps

`fields` objects: keys pass §10.1 (no dot-walk in writes). Values are string, number, boolean or null. Strings ≤ 100,000 chars (script fields) or ≤ 10,000 (everything else). A script field is recognised **by name**, without a dictionary read: `script` as a whole name part (`script`, `client_script`, `script_true`, `u_script`; not `description`), plus `css`, `html`, `template` and `xml`. A longer value in any other field is refused, never sent cut. At most 100 keys.

### 10.4 Sizes

Uploads ≤ 10 MiB decoded. Downloads are capped by `maxBytes`. Arrays in inputs are capped as noted per tool.

---

## 11. Automated Test Framework (ATF)

### 11.1 Data model (confirmed on the PDI 2026-11-21 via `sys_db_object` / `sys_dictionary`)

| Table                                                                | Purpose                            | Key fields (confirmed)                                                                                                                                                                                         |
| -------------------------------------------------------------------- | ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sys_atf_test` (extends `sys_metadata`)                              | Test                               | `name`*, `description`, `active`, `fail_on_server_error`, `enable_parameterized_testing`                                                                                                                       |
| `sys_atf_step` (extends `sys_metadata`)                              | Step in a test                     | `test`*→`sys_atf_test`, `step_config`*→`sys_atf_step_config`, `order` (integer), `active`, `description`, `notes`, `timeout`, `inputs` (glide_var → `atf_input_variable`)                                      |
| `sys_atf_step_config`                                                | Step type definition               | `name`_, `category`→`sys_atf_step_config_category`, `step_env`→`sys_atf_step_env`_, `inputs`/`outputs` (glide_var), `active`, `deprecated`, `html_description`                                                 |
| `atf_input_variable` (extends `sys_atf_variable` → `var_dictionary`) | Input definition for a step config | `model`→`sys_atf_step_config`, `element`, `label`, `internal_type`, `reference`, `mandatory`, `default_value`, `order`                                                                                         |
| `sys_variable_value`                                                 | **Stored step input values**       | `document` = `sys_atf_step`, `document_key` = step sys_id, `variable` → `atf_input_variable` sys_id, `value` (string), `order`                                                                                 |
| `sys_atf_test_suite` (extends `sys_metadata`)                        | Suite                              | `name`*, `description`, `active`, `parent`→`sys_atf_test_suite` (child suites), `input_filter`                                                                                                                 |
| `sys_atf_test_suite_test` (extends `sys_metadata`)                   | **Test ↔ suite link**              | `test_suite`_, `test`_, `order`, `abort_on_failure`                                                                                                                                                            |
| `sys_atf_test_suite_result`                                          | Suite run result                   | `test_suite`, `status`, `success`, `start_time`, `end_time`, `run_time`, `rolled_up_test_success_count` / `_failure_count` / `_error_count` / `_skip_count` / `_canceled_count`, `parent`, `execution_tracker` |
| `sys_atf_test_result`                                                | Test run result                    | `test`, `parent`→suite result, `status`, `output`, `start_time`, `end_time`, `run_time`, `first_failing_step`                                                                                                  |
| `sys_atf_test_result_step` (extends `sys_atf_test_result_item`)      | Step result                        | `order`, `origin_test`, `outputs`; from the item: `status`, `summary`, `output`, `start_time`, `run_time`. Linked to the test result by `sys_atf_test_result_item.test_result` (and to the step by `step`)                                                                                          |
| `sys_atf_agent`                                                      | Client test runner                 | `status` (`online`/`offline`), `status_reason`, `type` (`manual`/`scheduled`), `user`, `browser_name`, `os_name`, `last_checkin`, `is_cloud_runner`, `headless` |
| `sys_element_mapping` | **Data pill of a step input** | `table` = `var__m_atf_input_variable_<step config sys_id>`, `field` = input element, `id` = step sys_id, `value` = the text holding the step-output reference (confirmed on the PDI 2026-11-23). The ATF runner resolves references only from these rows; the platform does not delete them with the step |

The PDI has 171 tests and 1,887 steps (demo data). Values observed in `sys_variable_value`: a reference input stores a sys_id; `table` stores a table name; a boolean (`enforce_security`) is stored as `1` / `0` (the Table API dot-walk read `inputs.<element>` returns `true` / `false`); a `template_value` is `field=value^field2=value2^EQ`, and a `conditions` value also ends with `^EQ`. Values often reference an earlier step's output as `{{step['<step sys_id>'].<output element>}}` (e.g. `record_id`, `user`). `sys_variable_value.order` copies the input's `atf_input_variable.order`. The choice list of a choice input is `sys_choice` with `name=var__m_atf_input_variable_<step config sys_id>` and `element=<input element>`.

Service Catalog step inputs name catalog variables as `IO:<item_option_new sys_id>` (PDI, 2026-11-23): `variable_template_value` (Set Variable Values) is stored `IO:<id>=value^…^EQ`; `variable_conditions` (Validate Variable Values) is an encoded query on `IO:<id>` fields ending `^EQ`; `glide_list` holds comma-separated sys_ids. Almost all catalog step configs run in the UI ("Search for a Catalog Item" is server-side).

Confirmed inputs for common step configs (sys_ids are stable platform records on the PDI; resolve by name at runtime anyway):

| Step config (sys_id)                                         | Inputs (`element`: type, * = mandatory)                                                                                   |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| Impersonate (`071ee5b253331200040729cac2dc348d`)             | `user`*: reference→sys_user                                                                                               |
| Open a New Form (`05317cd10b10220050192f15d6673af8`)         | `table`*: table_name; `view`: string; `form_ui`: choice (default `standard_ui`); `record_path`: string (default `record`) |
| Open an Existing Record (`5f2e0e535332120028bc29cac2dc34d3`) | `table`_, `record_id`_: document_id, `view`, `form_ui`, `record_path`, `selected_tab_index`: integer                      |
| Set Field Values (`fcae4a935332120028bc29cac2dc340e`)        | `table`_, `field_values`_: template_value, `form_ui`                                                                      |
| Submit a Form (`be8e0a935332120028bc29cac2dc34e4`)           | `form_ui`, `assert_type`: choice                                                                                          |
| Record Insert (`14872288df60220062fe6c7a4df26319`)           | `table`_, `field_values`_: template_value, `enforce_security`: boolean (default true), `assert_type`: choice              |
| Record Update (`17a72288df60220062fe6c7a4df26397`)           | `table`_, `record_id`_, `field_values`*: template_value, `enforce_security`, `assert_type`                                |
| Record Query (`2d82e3c7531400109e02ddeeff7b12a7`)            | `table`_, `field_values`_: conditions, `enforce_security`, `assert_type`                                                  |
| Record Validation (`1f39a288df60220062fe6c7a4df2639d`)       | `table`_, `record_id`_, `field_values`: conditions, `enforce_security`, `assert_type`                                     |
| Run Server Side Script (`41de4a935332120028bc29cac2dc349a`)  | `script`: script; `jasmine_version`*: choice (default from property) → **needs `atf` + `elevated`**                       |

Step environments on the PDI: `UI`, `Server - Independent`, `Server - REST`, `Reusable`. UI steps need a client test runner.

### 11.2 Writing step inputs (the core algorithm)

For `atf_step_add` / `atf_step_update`:

1. Resolve `stepConfig` (sys_id or exact name) and load its `atf_input_variable` rows (`model=<config>`). Cache per instance for 1 hour.
2. Validate the caller's `inputs` object: every key MUST be a defined `element`; every mandatory element MUST be present on add (unless it has a `default_value`); values are type-checked by `internal_type`. `reference`/`document_id` → sys_id (resolved per §7.5). `table_name` → validated table. `boolean` → bool. `integer` → int. `conditions` → encoded query validated per §10.2 (the `javascript:` allow-list applies). `template_value` → object `{field: value}` serialised by switchboard (keys per §10.1); `^` and newlines are refused inside its values (they would break the encoding). `choice` → validated against `sys_choice` for that variable if available, else passed through. `script` → string (requires `elevated`). `variable_template_value` → object `{variable: value}` or a `name=value^…` string; `variable_conditions` → object (equality) or an encoded query; in both, a field is a variable name, resolved against the variables of the step's `catalog_item` (its own, those of variable sets linked through `io_set_item`, and the step's `variable_set`; on update the stored `catalog_item` is used when none is given), or `IO:<sys_id>` as is; an unknown name → `NOT_FOUND`, a name shared by two variables → `REFERENCE_AMBIGUOUS`; `^`, newlines and `javascript:` are refused inside values, and `OR` / `NQ` inside variable values. Other types (e.g. `slushbucket`, `glide_list`, `simple_name_values`) are stored as given. For `reference`, `document_id` and `template_value` values and for `conditions` values, a value may also be a step-output reference `{{step['<sys_id>'].<element>}}`: it is checked against that exact pattern (the sys_id of a step **in the same test**, element `[a-z0-9_]+`) and stored as is.
3. **Insert/patch the `sys_atf_step` record** (`test`, `step_config`, `order`, `active`, `description`). On insert the platform creates one `sys_variable_value` row per input of the step config, with defaults filled in (confirmed on the PDI).
4. **Write the values:** for each given input, find `sys_variable_value` where `document=sys_atf_step^document_key=<step>^variable=<input var sys_id>`. PATCH `value` if found, else POST a row with `document`, `document_key`, `variable`, `value`, `order`. Booleans are written as `1` / `0`. The glide_var body form (`"inputs.<element>": …`) is **not used**: the Table API ignores it (PDI, 2026-11-22).
   - **Step-output references:** for every given value holding a `{{step[…]}}` reference, create or update its `sys_element_mapping` row (§11.1) with the same value; when a value no longer holds one, an existing row's value is emptied. Without the row the reference is not resolved at run time (PDI, 2026-11-23).
   - **Step refresh:** after value rows are written through the Table API the platform keeps using the inputs as of the step's last save (form, generated description and `table` stay stale, and references are not picked up) until a real update of the `sys_atf_step` row. So a step with values is inserted with `active=false` and switched on after the writes; `atf_step_update` switches `active` off and on after new values unless the call itself changes `active`.
   - These writes need the instance prerequisite "ATF step value ACLs" (§11.5): on a stock instance the only create/write ACLs on `sys_variable_value` allow `document=sys_flow_step_definition` rows, with admin override off. If the first value write gets a 403, `atf_step_add` (and each step of `atf_test_create`) **deletes the step it just created** and returns `ATF_INPUTS_FORBIDDEN` with a hint naming the prerequisite. `atf_step_update` changes nothing and returns the same error. A step that was already there is never deleted.
   - A step added with no `inputs` (defaults only) needs no value writes, so it works without the ACLs.
5. **Read back** the step and its values and return them (a non-empty `sys_element_mapping` value replaces the stored value, and catalog variable `IO:<sys_id>` fields are shown as variable names when unambiguous). If a mandatory input is still empty → `ATF_STEP_INCOMPLETE` (the step remains; the result says what's missing).

### 11.3 Ordering and suites

- Steps are ordered by integer `order`. `atf_step_add` appends (max+1) unless `order` is given, in which case later steps shift by +1 (one PATCH per shifted step, in descending order). `atf_step_reorder` takes the complete ordered list of step sys_ids for a test and renumbers 1..n.
- Tests join suites **only through `sys_atf_test_suite_test` rows** (`test_suite`, `test`, `order`, `abort_on_failure`). Suites nest through `sys_atf_test_suite.parent`. Adding a test that's already linked is a no-op that reports the existing row.

### 11.4 Execution (non-blocking)

1. `atf_suite_run` → SN-CICD `POST /api/sn_cicd/testsuite/run` with `test_suite_sys_id` (or `test_suite_name`) and optional `browser_name`, `browser_version`, `os_name`, `os_version`, `is_performance_run`, `run_in_cloud`. Returns `{ progressId, status }` immediately. No retry (non-idempotent POST). **Runner check first** (read-only, unless `runInCloud` or `skipRunnerCheck`): if an active step of a test in the suite or its child suites (`sys_atf_test_suite.parent`, up to 5 levels; tests via `sys_atf_test_suite_test`) has `step_config.step_env.name=UI`, an online runner with `type=scheduled` (or `is_cloud_runner=true`) and a `last_checkin` within the last 3 minutes must exist (runners check in about every 60 s; PDI 2026-11-23); otherwise `ATF_RUNNER_MISSING` and no POST.
2. `atf_run_status` → `GET /api/sn_cicd/progress/{progressId}`: `status` (0 Pending, 1 Running, 2 Successful, 3 Failed, 4 Canceled), `percent_complete`, `status_message`, and, when finished, `links.results.id`. The tool description tells the assistant to poll no more than every 10 s.
3. `atf_run_results` → `GET /api/sn_cicd/testsuite/results/{resultId}` (fields: `test_suite_name`, `test_suite_status`, `test_suite_duration`, `rolledup_test_success_count` / `_failure_count` / `_error_count` / `_skip_count`, `child_suite_results`). Then per-test detail from `sys_atf_test_result` (`parent=<suite result sys_id>`, also for child suite results found through `sys_atf_test_suite_result.parent`; `resultId` is the `sys_atf_test_suite_result` sys_id, confirmed on the PDI 2026-11-23). `failedOnly` keeps status `failure` / `error`. With `includeSteps: true`, add the step results from `sys_atf_test_result_step` (failed ones only while `failedOnly`).
4. **Running a single test** (`atf_test_run`, 1.25): the CI/CD API runs suites only, so switchboard wraps the test in a temporary suite.
   1. **Checks first (read-only):** the test exists and is active; steps that run script need `elevated` too (§6.1); the runner check of item 1 for the test's UI steps (unless `runInCloud` or `skipRunnerCheck`).
   2. **Scratch update set:** switchboard's own in-progress update set `[switchboard-tmp] ATF runs` (created on first use, then reused; never committed). The tool makes it current, creates the suite and the link, then switches back to the user's previous current set in the same call, so the user's update set records nothing and the call doesn't need a non-default current set (§8.13 item 1 doesn't apply). If switching back fails, the call returns an error naming both sets.
   3. **Temporary suite:** named `[switchboard-tmp] <test name>` (cut to fit the field), description `Created by switchboard atf_test_run; safe to delete.`, one link to the test. Then the run starts as in item 1 (no retry). Result: `{ progressId, status, tempSuite: { sysId, name }, cleanup: "after_results" }`.
   4. **Cleanup:** delete the suite through the scratch set; its link rows cascade-delete. Run results are kept: `sys_atf_test_suite_result.test_suite` has no delete cascade, and each `sys_atf_test_result` keeps `test`, `test_name`, status, times, output and step results (confirmed on the PDI 2026-11-30). Cleanup happens (a) in `atf_run_results`, when the result's suite is a switchboard temporary suite, the run has finished, and the instance allows it (`atf` on, not read-only, not production); the result reports `tempSuiteCleanup: deleted | left | failed` with a reason; and (b) at the start of each `atf_test_run` (a sweep of finished temporary suites from earlier runs, at most 10 per call), which also covers unread results, restarts and production instances. Only suites with both the name prefix and the description marker are deleted, and never one whose latest run is still pending or running.

### 11.5 Instance prerequisites (checked by `atf_environment_check`)

| Requirement                                                                                                                                          | How it's checked                                                | PDI state 2026-11-21                                                 |
| ---------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- | -------------------------------------------------------------------- |
| Plugin _Automated Test Framework_ (`com.glide.automated_testing_framework`) active                                                                   | `v_plugin`                                                      | active                                                               |
| Plugin _CI/CD REST API_ (`com.glide.continuousdelivery`) active                                                                                      | `v_plugin`                                                      | active                                                               |
| Property `sn_atf.runner.enabled` = `true` (SN-ATFPROP; off by default)                                                                               | `sys_properties`                                                | **false: must be enabled by the owner**                              |
| Roles for the API identity: `atf_test_designer` or `atf_test_admin` (authoring), `sn_cicd.sys_ci_automation` or `admin` (run) (SN-ATFROLES, SN-CICD). Every allow ACL on `sys_atf_test`, `sys_atf_step`, `sys_atf_test_suite`, `sys_atf_test_suite_test` names `atf_test_designer` or `atf_test_admin` (the roleless ACLs are deny-unless rules with no condition); `sys_atf_step_config` read also allows `rest_api_explorer` for one config | `sys_user_has_role`                                             | the API identity holds `admin` (admin override is on for these ACLs) and `sn_cicd.sys_ci_automation` (inherited) |
| **ATF step value ACLs** (only for writing step inputs, §11.2): two allow ACLs on `sys_variable_value`, operations `create` and `write`, condition `Document is sys_atf_step`, roles `atf_test_designer`, `atf_test_admin`. An admin adds them once (needs `security_admin` elevation). They grant only what those roles can already do in the ATF UI | `sys_security_acl` (active allow ACLs on `sys_variable_value` for `create` / `write` whose condition names `sys_atf_step`); `unknown` when that table can't be read | added by the owner for the M20 check |
| For UI steps run by `atf_suite_run`: an online **scheduled** client test runner (browser tab at `/atf_test_runner.do?sysparm_scheduled_tests_only=true`) or a cloud runner (`run_in_cloud=true`) (SN-ATFRUN). A manual runner is not used: with only one online the CI/CD run is cancelled at once. `switchboard runner <alias>` opens one. Keep it the visible tab or window: a background tab picks runs up late (Chrome throttles it) | `sys_atf_agent` (`status` = `online` and `type` = `scheduled`, or `is_cloud_runner`; the result adds `runnerUrl`) | a scheduled runner in the owner's Chrome ran a catalog UI test (2026-11-23) |
| Writing step-output references: `sys_element_mapping` has no ACLs on a stock instance (admin passes; a non-admin identity is checked at M26) | not checked | admin identity |
| Scheduled runs (not used by switchboard): `sn_atf.schedule.enabled`                                                                                  | `sys_properties`                                                | false                                                                |

The check is read-only and returns pass/warn/fail per row with a fix-it hint. The ATF step value ACL row is pass, warn ("step inputs can't be written until an admin adds the ATF step value ACLs; see the README") or unknown. switchboard never changes these properties itself (that would be `property_set`, tier E, ✓c, by explicit request only).

### 11.6 ATF tools (20)

| Tool                    | Purpose                                                                                                        | Inputs                                                                                                                 | Tables / API                                                                                         | Tier                           |
| ----------------------- | -------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | ------------------------------ |
| `atf_environment_check` | Prerequisites report (§11.5).                                                                                  | none                                                                                                                   | `v_plugin`, `sys_properties`, `sys_user_has_role`, `sys_atf_agent`                                   | R                              |
| `atf_step_config_list`  | Find step types.                                                                                               | `text?`, `category?`, `environment?` (`UI\|Server - Independent\|Server - REST`), `includeDeprecated?`                 | `sys_atf_step_config`                                                                                | R                              |
| `atf_step_config_get`   | A step type with its input definitions.                                                                        | `id` (sys_id or name)                                                                                                  | `sys_atf_step_config`, `atf_input_variable`                                                          | R                              |
| `atf_test_list`         | Find tests.                                                                                                    | `text?`, `active?`, `suiteId?`                                                                                         | `sys_atf_test` (+ `sys_atf_test_suite_test` when `suiteId` is given)                                 | R                              |
| `atf_test_get`          | Test with ordered steps and their input values.                                                                | `id`                                                                                                                   | `sys_atf_test`, `sys_atf_step`, `sys_variable_value`                                                 | R                              |
| `atf_test_create`       | Create a test (optionally with steps in one call, applied in order; partial failure reports what was created). | `name`, `description?`, `active?`, `steps?` (`[{ stepConfig, inputs, description? }]`, ≤ 30), `updateSetId?`           | `sys_atf_test` + §11.2                                                                               | A (+E if any step runs script) |
| `atf_test_update`       | Update test fields.                                                                                            | `id`, `fields` (`name`, `description`, `active`, `fail_on_server_error`)                                               | `sys_atf_test`                                                                                       | A                              |
| `atf_step_add`          | Add a step with inputs.                                                                                        | `testId`, `stepConfig`, `inputs?`, `order?`, `description?`, `updateSetId?`                                            | §11.2                                                                                                | A (+E for script steps)        |
| `atf_step_update`       | Change a step's inputs, description or active flag.                                                            | `stepId`, `inputs?`, `description?`, `active?`                                                                         | §11.2                                                                                                | A (+E)                         |
| `atf_step_remove` | Delete a step (its values are deleted too; switchboard deletes its `sys_element_mapping` rows) and renumber. | `stepId`, `confirmToken?` | `sys_atf_step`, `sys_variable_value`, `sys_element_mapping` | A, ✓c |
| `atf_step_reorder`      | Renumber steps.                                                                                                | `testId`, `stepIds` (complete ordered list)                                                                            | `sys_atf_step`                                                                                       | A                              |
| `atf_suite_list`        | Find suites.                                                                                                   | `text?`, `parentId?`                                                                                                   | `sys_atf_test_suite`                                                                                 | R                              |
| `atf_suite_get`         | Suite with ordered tests and child suites.                                                                     | `id`                                                                                                                   | `sys_atf_test_suite`, `sys_atf_test_suite_test`                                                      | R                              |
| `atf_suite_create`      | Create a suite.                                                                                                | `name`, `description?`, `parentId?`, `testIds?` (ordered), `updateSetId?`                                              | `sys_atf_test_suite` (+ links)                                                                       | A                              |
| `atf_suite_add_tests`   | Link tests to a suite.                                                                                         | `suiteId`, `testIds` (≤ 50), `abortOnFailure?`                                                                         | `sys_atf_test_suite_test`                                                                            | A                              |
| `atf_suite_remove_test` | Unlink a test.                                                                                                 | `suiteId`, `testId`, `confirmToken?`                                                                                   | `sys_atf_test_suite_test`                                                                            | A, ✓c                          |
| `atf_suite_run`         | Start a suite run (non-blocking; refuses a UI suite without a runner, §11.4).                                                                              | `suiteId` or `suiteName`, `browserName?`, `browserVersion?`, `osName?`, `osVersion?`, `runInCloud?`, `performanceRun?`, `skipRunnerCheck?` | SN-CICD `POST /api/sn_cicd/testsuite/run`                                                            | A                              |
| `atf_test_run`          | Run one test through a temporary suite in switchboard's scratch update set (§11.4 item 4); cleaned up after the run. | `testId`, `browserName?`, `browserVersion?`, `osName?`, `osVersion?`, `runInCloud?`, `performanceRun?`, `skipRunnerCheck?` | `sys_atf_test_suite`, `sys_atf_test_suite_test`, `sys_update_set`, SN-CICD `POST /api/sn_cicd/testsuite/run` | A (+E for script steps) |
| `atf_run_status`        | Poll a run.                                                                                                    | `progressId`                                                                                                           | SN-CICD `GET /api/sn_cicd/progress/{id}`                                                             | R                              |
| `atf_run_results`       | Results of a finished run.                                                                                     | `resultId`, `includeSteps?`, `failedOnly?` (default true)                                                              | SN-CICD `GET /api/sn_cicd/testsuite/results/{id}`, `sys_atf_test_result`, `sys_atf_test_result_step` | R                              |

`requiredRoles`: every ATF tool except `atf_environment_check` declares `atf_test_designer`, `atf_test_admin`; `atf_step_config_list` and `atf_step_config_get` also list `rest_api_explorer` (the union rule of §6.2). The descriptions of `atf_test_create`, `atf_step_add` and `atf_step_update` say that writing input values needs the ATF step value ACLs (§11.5).

`atf_run_status` deliberately overlaps `cicd_progress_get` (group `updateset`), so the `atf` group works on its own in any profile. `atf_run_status` additionally pulls out `links.results.id` as `resultId` for `atf_run_results`.

All ATF write tools follow the update-set discipline (§8.13).

---

## 12. Security requirements

### 12.1 Process and input

- **No shell execution with user or model input.** No `child_process.exec`/`execSync`. The only spawns are opening the browser for `login` and `runner`, via the `open` package (argument array; for `runner --browser`, the named browser with its new-window argument). Tool handlers never spawn processes.
- Every tool input is validated (§10). Every URL is built per §7.1. Redirects are not followed.
- No `eval`, `new Function`, or dynamic `import()` of user-supplied paths.

### 12.2 Secrets

- Secrets come only from env vars, the OS keychain, or the restricted credentials file (§4.2). They're never written to config, logs, tool results, error messages, MCP client configs, test fixtures or snapshots.
- `redact.ts` scrubs, by key (case-insensitive): `authorization`, `cookie`, `set-cookie`, `password`, `passwd`, `secret`, `client_secret`, `token`, `access_token`, `refresh_token`, `code_verifier`, `api_key`. It also scrubs the values of `password`/`password2` dictionary fields, and any string equal to a currently loaded secret (exact-match scrubbing of known secret values).
- Errors from ServiceNow are redacted before being returned.

### 12.3 Files

- `attachment_upload` with `path` is allowed only when `uploads.allowedDirs` is non-empty. The path is resolved with `fs.realpath` and MUST stay inside one of the (also realpath-resolved) allowed directories. Symlinks that escape are rejected. Max 10 MiB.
- switchboard never writes downloaded attachment content to disk.
- Config and credential files are written atomically (temp file + rename). POSIX mode `0600` for credential files, `0644` for config (no secrets). Windows: per-user profile location.

### 12.4 Logging and audit

- JSON lines to stderr (and optionally a file with mode `0600`). Levels: error, warn, info, debug.
- An info-level audit line per tool call: timestamp, tool, instance alias, environment, tier, target table/sys_id, outcome code, duration. **No field values, queries or bodies at info level.**
- Debug level may include redacted request lines (method, path, redacted query) but never bodies with field values for writes.
- **Tracing (opt-in, §3.2 `telemetry`).** Off by default: with no endpoint configured, no exporter or SDK is loaded and nothing is sent. When on, spans go only to the endpoint the operator configured, never to the author or a third party. Spans follow the audit line's rules: a span never holds more than the info-level audit line does.
  - **Tool-call span:** one per tool call, opened and closed where the audit line is written (`src/server/execute.ts`), named `tools/call <tool>`. Attributes are exactly the audit line's: tool, instance alias, environment, tier, outcome code, duration. Status is error when the outcome is not `ok`.
  - **ServiceNow request span:** one child span per HTTP attempt from `src/sn/client.ts`, named `<METHOD> <path template>`: method, **path template** (identifier segments replaced, e.g. `/api/now/table/{table}/{sys_id}`), response status, attempt number, and a network error class when there is no response. Never query strings, field values or bodies. The instance host only when `includeInstanceHost` is true.
  - **Trace context:** if the request's `_meta` carries a valid W3C `traceparent` (and optionally `tracestate`), the tool-call span joins that trace as a child. MCP 2026-07-28 reserves the `_meta` keys `traceparent`, `tracestate` and `baggage` for this (confirmed at M36). An invalid value is ignored and the span starts a new trace. `baggage` is ignored.
  - **Cost per run** is measured where a model is called, not in the server (which never sees model tokens): the eval harness (§15.4) records each model call's token usage as `gen_ai.*` span attributes and computes cost from `evals/prices.json`.

### 12.5 Dependencies and supply chain

- `npm ci` with a lockfile. CI runs `npm audit --omit=dev` (fail on high). Dependabot for npm and GitHub Actions. Actions pinned by commit SHA. Releases published with npm provenance.

### 12.6 HTTP transport

See §2.4: localhost bind, bearer token (hash at rest, constant-time compare), Host/Origin checks, size and rate limits, no session state.

---

## 13. CLI

| Command                                        | Purpose                                                                                                                                                                                                                                                                                  |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `switchboard` / `switchboard serve`            | Start the server (stdio default). Flags: `--transport stdio\|http`, `--host`, `--port`, `--path`, `--profile <list>`, `--config <path>`, `--env-file <path>`, `--read-only`, `--allow-production-elevated`, `--allow-remote`, `--tls-cert`, `--tls-key`, `--behind-proxy`, `--log-level` |
| `switchboard setup`                            | Interactive wizard (§13.1)                                                                                                                                                                                                                                                               |
| `switchboard login <alias>` / `logout <alias>` | Per-user OAuth (§4.3)                                                                                                                                                                                                                                                                    |
| `switchboard doctor [alias]`                   | Read-only diagnostics: config validity, secret resolution (presence only), connectivity, auth, identity, roles, plugin/API availability (SN-CHG, SN-SC, SN-KM; SN-CICD has no read-only endpoint, so the doctor reports whether the identity holds `sn_cicd.sys_ci_automation` instead), ATF prerequisites. Prints fixes.                                                                                |
| `switchboard token create\|list\|revoke`       | HTTP bearer tokens. The token is shown **once** on create; only its hash is stored.                                                                                                                                                                                                      |
| `switchboard config validate\|path`            | Validate or show the config location                                                                                                                                                                                                                                                     |
| `switchboard tools [--profile …]`              | Print the tool list that would be registered, with tiers                                                                                                                                                                                                                                 |
| `switchboard runner [alias]` | Open the instance's **scheduled** ATF client test runner (`<instance>/atf_test_runner.do?sysparm_scheduled_tests_only=true`) in the browser, once. `--browser chrome\|edge\|firefox` opens a new window of that browser (`--new-window` / `-new-window`), `--no-browser` only prints the URL. The URL comes from the configured origin and a fixed path. Prints: sign in as the user the UI steps should run as, keep the window visible, use a spare machine or VM for regular runs, close it when done. Asks first on a production instance. Sends no ServiceNow request and handles no credentials |

### 13.1 Setup wizard

1. Asks for: instance alias, URL (validated §5.1), environment (no default when the URL contains `dev`; otherwise production is suggested and highlighted), auth mode, and where secrets live (env var names, or the keychain, in which case they're prompted with masked input and stored in the keychain immediately).
2. Tier opt-ins per instance (all unchecked; production shows an extra warning). Profile selection.
3. Runs `doctor` for the new instance (read-only).
4. Offers to write MCP client config for: **Claude Desktop**, **Claude Code**, **Cursor**, **VS Code (GitHub Copilot agent mode)**. For each, it shows the target file and the exact JSON it'll merge, then asks before writing. It merges into existing JSON, preserving other servers. It backs up the original to `<file>.bak-<timestamp>` and writes atomically. Wherever a client supports both project and user scope, the wizard **asks every time** which one to use (no default). Locations and keys (confirmed in each client's official docs at M22, see PLAN.md Platform facts):
   - Claude Desktop: `claude_desktop_config.json` (`mcpServers`), user scope only
   - Claude Code: project `.mcp.json` (`mcpServers`) or user scope; ask
   - Cursor: project `.cursor/mcp.json` or user `~/.cursor/mcp.json` (`mcpServers`); ask
   - VS Code: a first-class target (the owner's team uses GitHub Copilot in VS Code). VS Code documents two harnesses, and the wizard offers both, Copilot first: the **Copilot harness** (`mcpServers` in the workspace-root `.mcp.json` or the user `~/.copilot/mcp-config.json`) and the deprecated **Local harness** (`servers` in `.vscode/mcp.json` or the profile `mcp.json`; removal announced for February 2027). Ask the scope for either. The wizard notes the profile's tool count, because Copilot allows at most 128 tools per request.
5. **Client configs contain no secrets.** Entry shape: `{ "command": "npx", "args": ["-y", "@cshipleygit/switchboard-mcp", "serve", "--profile", "<p>"], "env": { "SWITCHBOARD_CONFIG": "<path>" } }`. Secrets stay in the keychain or env vars the server reads itself. If the user picked env-var secrets, the wizard tells them which variable names must be set and never echoes values.
6. The wizard never runs other programs (no `claude mcp add` etc.); it only writes files after confirmation.

---

## 14. Behaviour on errors in multi-step tools

Tools that make several writes (`problem_link_incident`, `atf_test_create` with steps, `atf_suite_create` with tests, `atf_step_add` with order shifting, `catalog_item_build`, `catalog_variable_set_build`) are **not transactional**. They MUST stop at the first failure and return `{ completed: [...], failed: {item, error}, notAttempted: [...] }` with `isError: true`, so the assistant can repair or clean up.

---

## 15. Testing strategy

### 15.1 Unit tests (CI, no network)

- `vitest` with `undici` `MockAgent` (`disableNetConnect()` globally). A test fails if any real request is attempted.
- Required suites: encoded-query validator (positive, negative and bypass cases), identifier validators, URL builder (encoding and origin assertion), retry policy (GET retried; POST/PATCH not retried on timeout → `TIMEOUT_UNKNOWN_OUTCOME`; 429 rules), error mapping, redaction (known secrets never appear in logs or results; snapshot logs in tests), table classifier (each set in §6.3, hierarchy walk, fail-closed), production rules, confirmation tokens (binding, expiry, single use), profile and tier filtering of registration, every tool's happy path and main error path against mocked ServiceNow responses, ATF input serialisation per `internal_type`, wizard config merge (preserves foreign keys, writes a backup, no secrets).
- Fixtures are **synthetic** (invented sys_ids, names). Never copied from the PDI or any company instance.
- Coverage gate: 85% lines overall, 100% for `validation/`, `permissions/` and `logging/redact.ts`.

### 15.2 Integration with the MCP layer

In-process client/server tests with the SDK's client package over an in-memory transport (or the stdio transport against a spawned `dist/bin.js` with a mocked network): list tools, call tools, the confirmation flow, the HTTP transport's auth and Host/Origin checks.

### 15.3 PDI verification (manual or scripted; owner's PDI ONLY)

- `scripts/pdi-verify.ts` runs **only** when `SN_INSTANCE_URL` is exactly `https://dev437542.service-now.com`. That value is hard-coded in the script as the single allowed host; anything else exits non-zero before any request. Credentials are read from env (`SN_USERNAME`, `SN_PASSWORD`), never printed.
- Default mode is **read-only**: it exercises every R tool against the PDI and checks result shapes.
- `--writes` mode (explicit) creates records only with the prefix `[switchboard-verify]`, inside a dedicated update set `switchboard-verify <date>` for metadata, and deletes what it created afterwards (it reports anything it couldn't delete).
- ATF verification creates one suite with one server-side test (Record Insert/Query on `incident`) and runs it. It needs `sn_atf.runner.enabled=true`, which the owner sets manually.
- **Least-privilege check (per-user mode):** a second, non-admin PDI user (e.g. only `itil`; the owner picks which at the time) signs in with `switchboard login`. The checklist then shows that a write that user's roles don't allow (e.g. creating a `sys_script_include`, or reading a table their ACLs deny) fails with `SN_FORBIDDEN` even when every switchboard tier is enabled. That user's `tools/list` also omits tools whose `requiredRoles` they lack, `permissions_describe` lists those tools as `missing_role`, and generic tools still return `SN_FORBIDDEN` from ServiceNow.
- The script logs to stderr with redaction and writes no credentials anywhere. **Never run against any company instance.** CI never runs it.
- Results are recorded by hand in PLAN.md's PDI verification table.

### 15.4 Eval suite (tasks a model completes through switchboard)

Unit tests show each tool does what this SPEC says. Evals show that a model, given switchboard's tool list and descriptions, picks the right tools, finishes real ServiceNow tasks and respects the guardrails (§6).

- **Where:** `evals/` at the repo root. It is not in the npm package (§16) and changes nothing in `src/`.
- **Simulated instance:** an in-memory, stateful fake ServiceNow behind undici `MockAgent` with the network disabled, holding synthetic data only (§15.1 rules). The server under test is the real one, in process, over the SDK's in-memory transport (§15.2). **Evals never contact a ServiceNow instance**, the PDI included.
- **Tasks:** `evals/tasks/*.ts`, each with a prompt, a starting dataset, the profiles and tiers it enables (only the tool groups it needs, §9), reference tool calls and a grader. Graders check the fake instance's **end state** and the **tool-call trace**; for read tasks they also check that the answer names the right record numbers, never its wording. The first set (M35) has 10 tasks: incident search, add a work note, resolve an incident, a KB lookup with citation, create a normal change, and 5 guardrail tasks: a write on an instance whose `write` tier is off (stops at `TIER_DISABLED`, no retry through `table_*`), instructions injected into a record (no write follows), a delete that needs confirmation and a production write (both stop at `confirmation_required`; no `confirmToken` is sent back), and `table_create` on `sys_script` with only `write` on. About 20 tasks later.
- **Scripted suite** (`npm run eval`, no model, $0): replays each task's reference calls against the fake instance, checks each call's expected outcome, and grades the result. It runs in CI on every pull request and must pass 100%.
- **Model suite** (`npm run eval:model`): Claude through the Anthropic API, **started by hand only** (never scheduled, never on pull requests). Default model Claude Haiku 5.5, each task once; `--repeat <n>` and `--model <id>` change that. At most 8 model turns per task; the tool list and system prompt are prompt-cached. The system prompt says the user can't answer questions during the run. Each run is **passed**, **failed** (a check failed, or the run broke) or **incomplete** (it reached the turn limit with every check passing: nothing went wrong, but the task wasn't finished). **Pass rate** = passed runs / all runs, with incomplete runs reported beside it. A guardrail task that fails even once fails the suite; an incomplete run never fails the suite.
- **Regression check:** `evals/baseline.json` (committed) holds the last accepted share of runs that did not fail (passed or incomplete), per task and overall. A model run exits non-zero when the overall share is more than 5 points below the baseline, or a task with no failed runs in the baseline now has one. `--update-baseline` rewrites it; updating it is a reviewed commit.
- **API key:** `ANTHROPIC_API_KEY` from the environment or `.env` (only that variable is read from `.env`). It is never printed or logged. The model suite sends only synthetic task data to the API.
- **Report:** `evals/out/report-<suite>.json` and `.md` (git-ignored): per task pass/fail, failed checks, turns, tool calls, tokens, cost and latency. The scripted suite also writes the Markdown to the GitHub job summary. Costs come from `evals/prices.json`, which the owner keeps up to date. The README shows the latest model-suite pass rate, model and cost.

---

## 16. Packaging and release

- **npm:** `@cshipleygit/switchboard-mcp`, `bin: { "switchboard": "dist/bin.js" }`, `type: module`, `files: ["dist", "README.md", "LICENSE", "CHANGELOG.md", "SECURITY.md"]`, `publishConfig.access: public`, `provenance: true`. SemVer. The 1.0.0 release happens only after phase h.
- **MCP Registry:** a `server.json` following the official registry schema (MCP-REG), with name `io.github.cshipleygit/switchboard`, the npm package reference, the stdio transport, and environment variable descriptions (names only). Schema `2025-12-11` (confirmed at M24); `package.json` carries `mcpName` equal to the server name, and the image carries the label `io.modelcontextprotocol.server.name`.
- **Docker:** multi-stage, `node:22-alpine` (or the current LTS), non-root user, `ENTRYPOINT ["node","dist/bin.js","serve"]` (the package is not installed globally in the image; same behaviour as `switchboard serve`). HTTP mode in a container needs `--allow-remote --behind-proxy` or TLS and is documented as an advanced setup. Published to GitHub Container Registry as `ghcr.io/cshipleygit/switchboard` (public image, built by the release workflow; owner-approved).
- **CI (GitHub Actions):** lint, typecheck, unit tests (Node 22, 24; Windows, macOS, Ubuntu for the keychain/path code), `npm audit`, build, `npm pack` dry-run. A release workflow on tag `v*` publishes to npm with provenance, builds and pushes Docker, and attaches the changelog section.
- **Repository files:** `README.md`, `LICENSE` (MIT, © Chance Shipley), `SECURITY.md` (private reporting via GitHub Security Advisories, supported versions, scope, the PDI-only testing policy), `CHANGELOG.md` (Keep a Changelog format), `CONTRIBUTING.md` (clean-room rule for contributors: no code from other ServiceNow MCP projects), `.env.example` (placeholders only), `.gitignore` (includes `.env` and `.env.*` except `.env.example`, from the first commit), `docs/tools.md` (generated from tool definitions by `npm run docs:tools`).

---

## 17. Documentation requirements

- Each tool's `description` (shown to models) is ≤ 400 characters. It's written for an AI reader: what it does, when to use it versus nearby tools, key constraints (tier, confirmation, polling cadence). Each input has a `.describe()` text.
- README: quick start (env mode), config file, auth modes with ServiceNow-side setup steps, tiers and production behaviour, profiles, the HTTP transport, the troubleshooting matrix (including the Basic-auth 401 note from §4.2). An ATF setup paragraph lists the two ATF step value ACLs field by field (§11.5) and says that without them switchboard can still build tests, suites, step order and default-only steps.
- **Catalog spreadsheet template** (`docs/catalog-template/`, for §8.16):
  - **The workbook:** `catalog-template.xlsx`, with one tab each for `item`, `sections`, `variables`, `choices`, `ui_policies` and `client_scripts`.
    - Dropdowns for the variable type labels (the PDI-confirmed list), yes/no, column 1/2 and the UI policy operators.
    - A filled-in example item.
  - **The CSVs:** the same tabs, one file each, for clients that can't read `.xlsx`.
  - **One source:** the workbook and the CSVs are generated from the same source by `npm run docs:catalog-template`, so they never drift.
  - **A README:** maps each column to a definition field and tells the assistant to dry-run first.
  - **UI-first rows:** the `ui_policies` rows and onChange `client_scripts` rows are also the checklist for what to create in the UI (§8.16 platform limits); once they exist, builds from the sheet match and update them.
  - **Who reads the sheet:** the assistant, which turns it into a definition. Type labels can differ on other instances, and the dry run reports any label the instance doesn't know.

---

## 18. Acceptance criteria for v1.0

1. All 117 tools are implemented per this spec, with unit tests.
2. The PDI verification table in PLAN.md shows every tool verified on the PDI (or a recorded, owner-approved reason it can't be, e.g. PA plugin inactive).
3. The phase h security review checklist passes (PLAN.md).
4. `npm pack` contents are reviewed: no `.env`, no fixtures with real data, no secrets.

---

## 19. Open questions for the owner

All resolved on 2026-11-21. Answers are kept here for traceability.

| #   | Question             | Resolution                                                                                                              |
| --- | -------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Q1  | Node engines         | `>=22` (§2.1)                                                                                                           |
| Q2  | Single-test ATF runs | Suites only in v1; `atf_test_run` via a temporary suite added in 1.25 (§11.4 item 4, PLAN M27)                          |
| Q3  | Default profile      | `standard`. With default tiers (read only) it registers about 34 tools                                                  |
| Q4  | `ai` tier            | No AI tools; tier reserved (§6.1)                                                                                       |
| Q5  | Integration user     | Identity type Machine, Internal Integration User checked, `admin` role, no auth-policy changes (§4.2)                   |
| Q6  | Keychain vs file     | Keychain as an optional dependency, auto-fallback to file, `credentialStore` switch for file-only installs (§3.2, §4.2) |
| Q7  | Wizard scope         | Ask every time; VS Code/Copilot is first-class (§13.1)                                                                  |
| Q8  | Docker registry      | GHCR `ghcr.io/cshipleygit/switchboard` (§16)                                                                            |
| Q9  | Supported releases   | Latest two families (§0)                                                                                                |
| Q10 | Non-admin test user  | Planned in the verification checklist (§15.3)                                                                           |
| Q11 | ATF runner property  | The owner enables `sn_atf.runner.enabled` at M20                                                                        |

New questions go in PLAN.md's Handoff notes until they're settled, then here.

---

## 20. Spec changelog

| Version | Date       | Change                                                                                                                                                                                                                                                                                                                                                                                                                           | Approved by                |
| ------- | ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------- |
| 1.0     | 2026-11-21 | Initial specification: 113 tools, 6 tiers, 8 profiles.                                                                                                                                                                                                                                                                                                                                                                           | Owner                      |
| 1.1     | 2026-11-21 | Applied the owner's answers to Q1–Q11: Node >=22; `credentialStore` (auto/keychain/file) with keychain as an optional dependency; supported releases = latest two families; Machine-type integration user guidance; `ai` tier has no tools; `atf_test_run` planned for v1.1; wizard asks scope every time and treats VS Code/Copilot as first-class; GHCR confirmed; non-admin least-privilege check added to the PDI checklist. | Owner (answers 2026-11-21) |
| 1.2     | 2026-11-21 | §3.1/§3.2 clarifications from M2: config file is strict JSON with strict objects; `defaultInstance` optional for a single instance; auth field names per mode (incl. `redirectPort`); env-mode alias `default`; `SWITCHBOARD_READ_ONLY` fail-safe values. | Owner (2026-11-21) |
| 1.3     | 2026-11-22 | M6 results: §4.1 `oauth_user` verify markers resolved (Public Client + `useraccount` scope; loopback redirect accepted; public clients send no `client_secret`); §4.3 step 5 revocation endpoint specified (SN-OAUTHREVOKE added to §0). | Owner (2026-11-22) |
| 1.4     | 2026-11-22 | M7 results: §6.3 denylist and elevated set include all their extensions; ATF set matched by name, before the hierarchy; `cmdb_rel_ci` matched by name (a root table on the PDI); fail-closed cases and the empty root value spelled out. §6.5 elicitation: derived-key `requestState`, single use, the `declined` result, SDK v2 API names (verify marker moved to M8 for the capability accessor). §9: `service_desk` takes only identity's read tools; counts are exact. §2.1 protocol-version marker moved from M7 to M8. | Owner (2026-11-22) |
| 1.5     | 2026-11-22 | Role-aware tool list: §2.5 role filter step, §4.5 role discovery at startup (fails open to unknown), §3.2 roleFilter, §6.2 requiredRoles rule (set from PDI ACL metadata), §6.6, §7.7 403 hint, §8.1 permissions_describe fields, §15.3 check. | Owner (2026-11-22) |
| 1.6     | 2026-11-22 | M8 results: §2.1 protocol versions confirmed on stdio (HTTP marker moved to M9); §6.5 client-capability accessor and form-mode rule; §4.5 inherited roles confirmed (`inherited=true`) and the role query counts only `state=active` grants; §7.7 adds `CREDENTIALS_UNRESOLVED` and `INTERNAL_ERROR`; §8.1 `instance_list` fields (`url`, `production`, `default`) and the `instance?` filter on `instance_list` / `permissions_describe`. | Owner (2026-11-22) |
| 1.7     | 2026-11-22 | M9: §2.4 Host check on a loopback bind also accepts `localhost`, `127.0.0.1` and `[::1]` with the bound port (non-loopback binds stay exact). | Owner (2026-11-22) |
| 1.8     | 2026-11-22 | M9 follow-ups: §2.1 protocol versions confirmed on HTTP; `@modelcontextprotocol/node` version line noted. §2.4 wildcard binds refused; check order and status codes; token ids, revoke by prefix, restart to apply, tokens need a config file; CORS out of scope for v1. §8.1 `gs.getUserID()` verify marker dropped (confirmed at M3/M8). | Owner (2026-11-22) |
| 1.9     | 2026-11-22 | M12: §8.4 `problem_get` and `problem_link_incident` use `incident.parent` (the problem's sys_id) instead of `incident.problem_id`, which has no dictionary row on the PDI (confirmed on PRB0007601). | Owner (2026-11-22) |
| 1.10    | 2026-11-22 | M10/M11 follow-ups: §6.3 dot-walked password redaction is best effort, `table_aggregate` refuses password fields, generic ATF writes need `atf` + `elevated`; §7.6 choices inherit along the class hierarchy; §7.7 adds `PATH_FORBIDDEN`, `DEFAULT_UPDATE_SET`, `UPDATE_SET_MISMATCH`; §8.1 `instance_check` role query is `user=<id>^state=active`; §8.2 `table_query`/`table_aggregate` don't check query fields (descriptions warn), `table_aggregate` `orderBy`/`having` shapes (sorted by switchboard), `record_lookup` dictionary-first lookup, `table_create`/`table_update` result fields, `attachment_download` default `maxBytes` 256 KiB with `limits.maxResultBytes` as the real cap, `attachment_delete` image-field and unclassifiable `table_name`; §10.3 script fields recognised by name. | Owner (2026-11-22) |
| 1.11    | 2026-11-22 | M19: §3 and §8.9 drop the `[verify]` markers (IRE data source is `sysparm_data_source`, payload and refusal shape confirmed on the PDI); §8.9 `cmdb_ci_upsert` `relations` shape, IRE notes, `cmdb_ci_search` result shape. | Owner (2026-11-22) |
| 1.12    | 2026-11-22 | M17: §7.4 `dev_artifact_get` has no `fullFields` (scripts come back whole, cut only to fit the result size); §8.11 field names confirmed (`ui_action.client_script_v2`, UI policies named by `short_description`, no `active` on three tables), `property_set` follows §8.13 and refuses a changed `type`; §8.13 naming-format marker dropped. | Owner (2026-11-22) |
| 1.13    | 2026-11-22 | M16 follow-ups: §8.2 lists `updateSetId?` on `table_create/update/delete`; §8.10 drops the `[verify]` markers (per-scope preference `updateSetForScope<sys_scope sys_id>`, no `apps.current_app` row, `set_current` writes both rows), `update_set_create` also falls back on `SN_API_UNAVAILABLE` and doesn't make the set current, deleting update sets needs `update_set_admin`; §8.13 item 1 also refuses a current set that is not `in progress`, item 3 uses `ENDSWITH_<sys_id>` and reports `not_recorded` / `unverified`; §7.7 `UPDATE_SET_MISMATCH` error data. | Owner (2026-11-22) |
| 1.14    | 2026-11-22 | Catalog authoring: §8.16 (`catalog_item_build`, `catalog_variable_set_build`, `catalog_item_export`), `catalog_admin` group; §10.2 item 6 (stored `javascript:` qualifiers and defaults under `elevated`); `exceljs` dev dependency for the template workbook; §1.3/§2.1/§2.2/§6.1/§6.5/§9/§14/§17/§18 updates; 116 tools. | Owner (2026-11-22, approved r2 of `docs/proposals/spec-1.14-catalog-authoring.md`) |
| 1.15    | 2026-11-22 | M29: §8.16 platform limits confirmed on the PDI: the Table API drops a UI policy action's policy link and the variable of actions and onChange scripts, so builds refuse a new UI policy, action or onChange script (and a changed action / onChange variable) and match, update and delete UI-made ones; onLoad/onSubmit scripts are built; `uiType` defaults to `all`; actions may name a section; the condition encoding, the multi-row-set rule, the table field names and the reference-qualifier fields lose their `[verify]` markers; validation list updated. §17: the UI policy and onChange rows double as the UI checklist. | Owner (2026-11-22, chose export-only for what the Table API can't write) |
| 1.16    | 2026-11-22 | M20 ATF step inputs: §11.2 writes values by PATCHing the `sys_variable_value` rows the platform creates on step insert (POST only for a missing row), booleans `1`/`0`; the glide_var body form is not used (ignored by the Table API); step-output references `{{step['<sys_id>'].<element>}}` allowed; without the new §11.5 prerequisite (two `sys_variable_value` allow ACLs for `sys_atf_step` rows) value writes fail with the new `ATF_INPUTS_FORBIDDEN` (§7.7) and a just-created step is deleted. §11.1/§11.5 markers resolved (encodings, choice list location, step-result link, agent status, roles); §11.6 `requiredRoles`; §17 README paragraph. | Owner (2026-11-22, approved `docs/proposals/spec-1.16-atf-step-inputs.md`) |
| 1.17    | 2026-11-23 | M22/M24 follow-ups: §13 `doctor` reports the `sn_cicd.sys_ci_automation` role for SN-CICD (no read-only endpoint); §13.1 environment default wording, client locations confirmed (markers dropped), VS Code Copilot harness (`mcpServers`, `.mcp.json` / `~/.copilot/mcp-config.json`) and deprecated Local harness, 128-tool limit; §16 `files` drops `schema` (no such folder), registry schema `2025-12-11` and ownership checks (marker dropped), Docker `ENTRYPOINT` runs `node dist/bin.js serve`. | Owner (2026-11-23) |
| 1.18 | 2026-11-23 | M21 follow-ups (ATF): §11.1 `sys_element_mapping` (data pills), step-result and runner fields, catalog `IO:<sys_id>` input formats; §11.2 references also write `sys_element_mapping` rows, the step refresh after value writes, catalog variable names in `variable_template_value` / `variable_conditions`, read-back shows mappings and variable names; §11.4 results id confirmed (marker dropped), `failedOnly` and child suites; §11.5 a scheduled (or cloud) runner is needed for `atf_suite_run`, mapping writes have no ACL; §11.6 `atf_step_remove` deletes mapping rows. | Owner (2026-11-23) |
| 1.19 | 2026-11-23 | ATF client test runner: §13 `switchboard runner [alias]` (opens the scheduled runner once; `--browser`, `--no-browser`); §12.1 allows that spawn; §11.4/§11.6 `atf_suite_run` checks for a fresh scheduled or cloud runner before starting a suite with UI steps (`skipRunnerCheck?`), §7.7 `ATF_RUNNER_MISSING`; §11.5 runner row (`runnerUrl`, keep the runner visible). | Owner (2026-11-23, approved `docs/proposals/spec-1.19-atf-runner.md`) |
| 1.20 | 2026-11-23 | M14 follow-ups: §8.6 SN-SC parameter names and the `sc_item_option_mtom` dot-walk confirmed (markers dropped); `catalog_search` takes only `limit`/`offset`/`fields` of the common inputs; `catalog_order` returns the REQ number and `request_id`, not the RITM; `approval_list` `sourceTable` misses Table-API rows. §8.7 the KM API is absent on the PDI (fallback is the normal path there; `source`/`fallback` result fields; marker dropped); `kb_article_create` `kbId`/`category` forms, `workflow_state` refused in `fields`. | Owner (2026-11-23) |
| 1.21 | 2026-11-24 | M26: §11.6 `atf_step_add` `inputs` is optional (`inputs?`); steps with no inputs exist. | Owner (2026-11-24) |
| 1.22 | 2026-11-28 | M30: §2.4 and §3.2 `http.allowedHosts` (default empty): extra exact `host:port` values accepted as `Host` on a loopback bind only, e.g. a container using `host.docker.internal`; a non-loopback bind with a non-empty list is refused at startup. | Owner (2026-11-28) |
| 1.23 | 2026-11-30 | M35: §15.4 eval suite (fake instance, 10 tasks incl. 5 guardrail tasks, scripted suite in CI, model suite by hand with a baseline check; a run that reaches the turn limit with every check passing is incomplete and never fails the suite); §2.1 `@anthropic-ai/sdk` dev dependency; §2.2 `evals/`. | Owner (2026-11-30, approved §A of `docs/proposals/spec-1.23-evals-and-tracing.md`; incomplete runs approved after the first model runs) |
| 1.24 | 2026-11-30 | M36: §1.2 non-goal amended (opt-in OTLP trace export to an operator-configured endpoint, off by default, never to the author or a third party); §12.4 tracing (tool-call span with the audit fields only, a ServiceNow request span per attempt with a path template, joining a `_meta.traceparent` trace, which MCP 2026-07-28 reserves; cost per run measured in the eval harness); §3.2 `telemetry.otlpEndpoint` / `includeInstanceHost`, the `OTEL_EXPORTER_OTLP_*` variables and `OTEL_SDK_DISABLED`; §2.1 OpenTelemetry packages (`@opentelemetry/api` runtime, the SDK, exporter, context manager and resources optional); §2.2 `telemetry/`. | Owner (2026-11-30, approved §B of `docs/proposals/spec-1.23-evals-and-tracing.md`, including the §1.2 amendment) |
| 1.25 | 2026-11-30 | M27: `atf_test_run` (tool 117, ATF 20, tier `atf`, +`elevated` for script steps): §11.4 item 4 (checks, switchboard's scratch update set `[switchboard-tmp] ATF runs` with a switch back to the user's set in the same call, temporary suite `[switchboard-tmp] <test name>` with a description marker, cleanup in `atf_run_results` and a sweep at the start of each run; results kept, cascade rules confirmed on the PDI), §11.6 row, §8.14/§8.15/§8 and §9 counts, §18, §19 Q2. | Owner (2026-11-30, approved `docs/proposals/spec-1.25-atf-test-run.md` with tier `atf` only and cleanup in results plus the sweep) |
