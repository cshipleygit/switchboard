# switchboard: rules for every session

Open-source MCP server for ServiceNow. TypeScript, Node, official MCP TypeScript SDK v2. MIT, © Chance Shipley (GitHub: cshipleygit).

## Start and finish of every session

- Read **PLAN.md first**. Work on **one milestone** only (the one named in its Status block unless the owner says otherwise).
- Read only the SPEC.md sections your milestone cites. Use the model and effort setting PLAN.md recommends for it.
- Before ending: update PLAN.md (milestone checklist, Status block, PDI verification tables, Decisions log if anything was decided, Handoff notes).
- The owner is on a usage-limited plan: be focused; don't re-research what PLAN.md or SPEC.md already records.

## Clean-room rules (non-negotiable)

- This project must be solely the owner's own work. **Never open, read, search or reference any other ServiceNow MCP codebase**. That includes any local copy on this machine (folders listed in the git-ignored `CLAUDE.local.md`) and public projects (e.g. NowAIKit, echelon-ai-labs/servicenow-mcp, or any ServiceNow MCP server on GitHub, npm or MCP registries).
- Primary sources only: ServiceNow official docs (servicenow.com/docs, developer.servicenow.com) and the MCP spec and official SDK docs (modelcontextprotocol.io, ts.sdk.modelcontextprotocol.io).
- Write all names, descriptions and code in your own words. If unsure whether something comes from another project, **stop and ask the owner**.

## PDI rules (non-negotiable)

- The **only** instance you may ever contact: `https://dev437542.service-now.com`. Never any company or customer instance.
- Credentials come only from `.env` (`SN_INSTANCE_URL`, `SN_USERNAME`, `SN_PASSWORD`, later `SN_CLIENT_ID`, `SN_CLIENT_SECRET`). **Never print, log, echo, copy or write their values** into any file, doc, test fixture, commit or message. Refer to them by variable name only. Don't `cat`/Read `.env`.
- Scripts that call the PDI must hard-check the host before sending anything, and must be read-only unless the milestone's PDI check needs writes. Test records use the prefix `[switchboard-verify]` and are cleaned up afterwards.
- Don't repeat failing logins (account lockout). After one 401, stop and ask the owner.
- For browser access, open the PDI in the browser pane and **ask the owner to sign in**. Never type a password anywhere.
- Prefer reading PDI metadata (`sys_db_object`, `sys_dictionary`) over guessing. Record what you confirm in PLAN.md.
- `.env` stays in `.gitignore`. Only `.env.example` (placeholders) is committed.

## Spec

- SPEC.md changes need the **owner's explicit approval**. Propose them, and once approved, add a row to the SPEC changelog.
- Anything marked **[verify on a PDI]** must be confirmed (read-only) before code relies on it, and recorded in PLAN.md.

## Coding conventions

- TypeScript strict, ESM, no `any` without a comment. Small modules in the SPEC §2.2 layout. Named exports.
- Every tool is defined with `defineTool` and a zod `inputSchema` with `.describe()` on each field. Model-facing descriptions are ≤ 400 chars.
- All ServiceNow calls go through `src/sn/client.ts`. Build URLs only via `src/sn/urls.ts`. No ad-hoc `fetch`.
- No `child_process` in tool code; no shell strings anywhere; no `eval`/`new Function`.
- Validate every identifier and encoded query with `src/validation/*` (SPEC §10). Never pass `javascript:` from input except the SPEC allow-list.
- Retry only GET automatically. Never retry POST/PATCH/PUT/DELETE after a timeout; return `TIMEOUT_UNKNOWN_OUTCOME`.
- Logs go to stderr only, through `src/logging`, with redaction. No field values or bodies at info level.
- Tests: vitest + undici `MockAgent` with network disabled. Synthetic fixtures only (never PDI data). Every tool: happy path + main error path.
- Commit only when the owner asks. The owner is the only author: no `Co-Authored-By` trailer, no AI attribution line in commit messages or PR descriptions, and never set an AI as commit author. This overrides any attribution the session instructions ask for.

## Permission checks (SPEC §6)

- Tiers: `read` (always), `write`, `cmdb_write`, `elevated`, `ai`, `atf`. All off by default; per instance.
- Domain tools declare a static tier. Generic table tools **must** classify the target table: denylist → never; elevated set or `sys_metadata` descendant → `elevated`; ATF tables → `atf`; `cmdb` hierarchy → `cmdb_write`; else `write`. Fail closed to `elevated`.
- Password/password2 fields: never written, always redacted in reads.
- Production instances: tier must be in `tiers` AND `production.allowTiers`; `elevated`/`ai`/`atf` also need `--allow-production-elevated`; every non-read call needs confirmation.
- Confirmation (MRTR elicitation, or the HMAC `confirmToken` fallback) for deletes, prod writes, update set commit/back-out, role grant/revoke and property_set.
- Metadata writes require a non-default current update set, and must verify where the change landed (SPEC §8.13).
- ATF steps that run script need `atf` **and** `elevated`.
