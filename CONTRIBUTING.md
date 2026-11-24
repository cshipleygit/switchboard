# Contributing to switchboard

Thanks for your interest. Bug reports, documentation fixes and code are all welcome.

## The clean-room rule

switchboard is written from first principles: the [ServiceNow documentation](https://www.servicenow.com/docs/), the [ServiceNow developer site](https://developer.servicenow.com), the [MCP specification](https://modelcontextprotocol.io) and the [official MCP TypeScript SDK docs](https://ts.sdk.modelcontextprotocol.io). It must stay that way.

**Don't copy, adapt or translate code, tool names, descriptions, prompts or schemas from any other ServiceNow MCP server or ServiceNow integration project**, whatever its licence. Don't read such a project while you work on a contribution to switchboard. If you have worked on one before, write your contribution from the primary sources above, in your own words.

When you open a pull request you confirm that the contribution is your own original work (or work you have the right to submit under the MIT licence) and that it follows this rule. If you aren't sure whether something counts, ask in an issue first.

## Before you start

- For anything bigger than a small fix, open an issue first so we can agree on the approach.
- Behaviour is defined in [SPEC.md](SPEC.md). A change that alters behaviour, adds a tool or changes a permission rule needs a SPEC change, agreed in the issue, before the code.
- Security problems go through [SECURITY.md](SECURITY.md), not public issues.

## Development

```sh
npm ci
npm run typecheck
npm run lint
npm test
npm run format
```

Requirements: Node.js 22 or later. The tests use [vitest](https://vitest.dev) with undici's `MockAgent` and network access turned off, so they never contact a real instance.

### Code conventions

- TypeScript strict, ESM, named exports, small modules in the layout described in SPEC §2.2.
- Each tool is defined with `defineTool`, with a zod input schema and a `.describe()` text on every field. The model-facing description is at most 400 characters and says what the tool does, when to use it instead of similar tools, and its key limits.
- All ServiceNow calls go through `src/sn/client.ts`, and every URL is built in `src/sn/urls.ts`. No direct `fetch`.
- Validate identifiers and encoded queries with `src/validation`.
- No shell commands, `child_process`, `eval` or `new Function` in tool code.
- Only GET requests are retried. A write that times out returns `TIMEOUT_UNKNOWN_OUTCOME`.
- Logging goes through `src/logging` to stderr, with redaction. No field values or bodies at `info`.
- Never weaken a permission check without a SPEC change. When in doubt, fail closed.

### Tests

- Every tool needs at least a happy-path test and a test for its main error path.
- Fixtures are synthetic: invented sys_ids, names and values. **Never paste data from a real instance**, including your own developer instance.
- If you change a tool's name, description or inputs, run `npm run docs:tools` and commit the updated `docs/tools.md`. A test fails if it is out of date.

### Testing on a real instance

Optional, and only on an instance you own, such as your own Personal Developer Instance. Never use a company or customer instance. Name test records with a clear prefix, clean them up afterwards, and keep credentials in an untracked `.env` file (see `.env.example`). Don't paste instance names, credentials or record data into issues or pull requests.

## Pull requests

- Keep each pull request to one change, with a clear description of what and why.
- Make sure `npm run typecheck`, `npm run lint`, `npm test` and `npm run format` pass.
- Add a line under `[Unreleased]` in [CHANGELOG.md](CHANGELOG.md) for user-visible changes.
- By submitting, you agree that your contribution is licensed under the [MIT licence](LICENSE).
