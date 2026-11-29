# n8n incident triage example

An [n8n](https://n8n.io) workflow that uses switchboard to triage new ServiceNow incidents with Claude. A person approves each note before anything is written to the incident:

1. Every 5 minutes it looks for new test incidents.
2. For one incident it asks Claude, through four **read-only** switchboard tools, to draft a triage work note that cites the records it used.
3. It rejects a draft that cites a record no tool call returned.
4. It shows the draft on an n8n form behind a sign-in and waits up to 24 hours for **Approve** or **Reject**.
5. Only on Approve does it add that exact text as a work note, once, through a **separate** switchboard endpoint that can write.

It's built for a developer instance (PDI) and only touches incidents whose short description starts with `[switchboard-verify]`. Tested with n8n 2.49.8 in Docker Desktop on Windows, `claude-opus-5-5` and a ServiceNow Australia PDI.

![The triage workflow in n8n: poll, draft, citation check, approval form, then the single write node](screenshots/01-workflow.png)

## Contents

- [Why it's built this way](#why-its-built-this-way)
- [How the workflow runs](#how-the-workflow-runs)
- [Error handling](#error-handling)
- [Setup](#setup)
- [Try it](#try-it)
- [Limitations](#limitations)
- [Files](#files)

## Why it's built this way

**The model can't write.** The agent's MCP connection is a switchboard server started with `--read-only` and the `service_desk` profile, and the agent node only lists four tools: `incident_get`, `incident_search`, `kb_search` and `kb_article_get`. Record text is written by other people and can contain instructions. A model that reads it shouldn't be able to act on it, so nothing the model does reaches the write endpoint.

<img src="screenshots/02-agent-tools.png" alt="The agent's switchboard tool node: read endpoint on port 8765, Bearer auth, four selected read tools" width="420">

**Writes need a person.** The write runs on a second switchboard server (its own port and token, tier `write` only), called by a plain MCP Client node, not by the agent. Its arguments come from what the workflow stored **before** the approval form was shown: the incident's `sys_id` and the draft text. No model runs after the approval, so the text the person approved is the text that's written.

<img src="screenshots/06-write-node.png" alt="The Add work note node: write endpoint on port 8767, tool incident_add_note, JSON input built from Prepare approval" width="420">

**Fail closed.** The write happens only when the form came back with exactly one answer and that answer is `Approve`. Reject, a timeout, a missing answer or anything unexpected ends the run without a write.

**Check before writing.** Before the write, the workflow reads the incident again and stops unless it's the same record (same `sys_id` and number), its short description still starts with `[switchboard-verify]`, and none of its latest 20 work notes already has the same text. The write node runs once, isn't retried, and its result has to show a work note added to that incident.

**Citations are checked, not trusted.** A draft passes only if the agent read the incident, cited at least one record, and every record number it cites was the `number` of a record one of its tool calls returned. A number that only appears inside another record's text doesn't count.

<img src="screenshots/03-execution-draft.png" alt="Output of Check citations in a run: accepted true, five cited records and the drafted note" width="590">

## How the workflow runs

`workflows/triage.json` ("switchboard incident triage", 32 nodes):

| Step            | Nodes                                                                                 | What happens                                                                                                                                    |
| --------------- | ------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Start           | Every 5 minutes, Breaker table, Drafted table                                         | Creates the two data tables if they don't exist                                                                                                 |
| Circuit breaker | Breaker closed?                                                                       | Stops here if `switchboard_triage_breaker` has an `AUTH_FAILED` row                                                                             |
| Poll            | Poll new incidents, List new incidents                                                | `incident_search` for `short_descriptionSTARTSWITH[switchboard-verify]` in state New (up to 10); the Code node checks the prefix again          |
| One incident    | Not drafted yet, Take one incident, Mark as drafted                                   | Skips incidents that already have a row in `switchboard_triage_drafted`, takes the first, and adds its row **before** the model runs            |
| Draft           | Draft triage note, Anthropic Chat Model, switchboard                                  | AI Agent with `claude-opus-5-5` (adaptive thinking, effort medium), at most 8 iterations, the four read tools                                   |
| Check           | Check citations, Sign-in failed during triage?, Draft accepted?                       | Citation check; an `AUTH_FAILED` tool result opens the breaker                                                                                  |
| Approval        | Prepare approval, Record approval link, Wait for approval, Read decision              | Stores the draft and the form link, writes the link to the incident's row, shows the form (Basic auth, 24 hours, one required field `Decision`) |
| Write           | Approved?, Read incident again, Check write target, Add work note, Check write result | Reads the incident on the read endpoint, checks it, calls `incident_add_note` (`kind: work_note`) on the write endpoint, checks the result      |
| End             | Note written, End: not approved, Stop: …                                              | `Stop:` nodes fail the run on purpose (poll failed, draft rejected, sign-in failed), so the error workflow records them                         |

## Error handling

`workflows/error-handler.json` ("switchboard triage errors") is the triage workflow's error workflow. For each failed run it adds a row to the data table `switchboard_triage_errors` with the workflow, execution id and link, the step that failed, the error code (from `Error CODE:` in switchboard's message) and advice:

- A failure at `Add work note` or `Check write result`, or any `TIMEOUT_UNKNOWN_OUTCOME`, says the note **may or may not have been written**: check the incident's work notes before running it again.
- `AUTH_FAILED` says to fix the credentials, restart the servers and reset the circuit breaker (below).
- A failure at any earlier step says no work note was written. If n8n doesn't say which step failed, it says to open the execution first.

![Rows in switchboard_triage_errors: two failures at Add work note with the "may or may not have been written" advice, one NOT_FOUND at Read incident again](screenshots/08-errors-table.png)

n8n runs error workflows for **published** (active) workflows only, not for manual test runs.

**Sign-in failures.** A Basic-auth 401 isn't retried by switchboard, but each poll would be a new sign-in, and repeated failures can lock the ServiceNow account. So after `AUTH_FAILED` (at the poll or during triage) the workflow adds a row to `switchboard_triage_breaker` and every later run stops before calling switchboard. To reset: fix the credentials, restart the switchboard server, then delete the rows in that table.

## Setup

You need Docker, Node.js 22 or later, an n8n 2.49.8 container, an Anthropic API key, and a ServiceNow developer instance with an integration user that can read incidents and knowledge articles and add work notes (for example `itil`).

### 1. Two switchboard servers

Both run on this machine and listen on `127.0.0.1` only. `http.allowedHosts` lets the n8n container connect as `host.docker.internal` (see the main README, [HTTP transport](../../README.md#http-transport)).

1. Copy the two templates and set your instance URL in each:

   ```powershell
   Copy-Item examples/n8n-triage/switchboard.read.example.json examples/n8n-triage/switchboard.read.json
   ```

   ```powershell
   Copy-Item examples/n8n-triage/switchboard.write.example.json examples/n8n-triage/switchboard.write.json
   ```

   The copies are git-ignored. They hold only references (`env:SN_USERNAME`, `env:SN_PASSWORD`); the values come from your environment or a `.env` file you keep out of version control. Keep `environment: "development"`: the write server should never point at production.

2. Create one token per server. Each command prints its token **once**; copy it into an n8n credential in step 3 and don't save it anywhere else.

   ```powershell
   npx @cshipleygit/switchboard-mcp token create --config examples/n8n-triage/switchboard.read.json
   ```

   ```powershell
   npx @cshipleygit/switchboard-mcp token create --config examples/n8n-triage/switchboard.write.json
   ```

3. Start each server in its own terminal:

   ```powershell
   npx @cshipleygit/switchboard-mcp serve --transport http --port 8765 --read-only --config examples/n8n-triage/switchboard.read.json --env-file .env
   ```

   ```powershell
   npx @cshipleygit/switchboard-mcp serve --transport http --port 8767 --config examples/n8n-triage/switchboard.write.json --env-file .env
   ```

   If the first call returns `AUTH_FAILED`, stop and fix the credentials before trying again.

Working in this repository, `npm run build` and then `node dist/bin.js` replace `npx @cshipleygit/switchboard-mcp`. The maintainer's helper scripts (`npm run pdi:n8n-serve -- read|write`, `npm run pdi:n8n-seed`) do the same with extra checks, but they only run against the maintainer's own PDI.

### 2. n8n

Run n8n on the loopback address only:

```powershell
docker run -d --name n8n -p 127.0.0.1:5678:5678 -v n8n_data:/home/node/.n8n docker.n8n.io/n8nio/n8n:2.49.8
```

Open `http://localhost:5678` and finish the owner setup. If n8n offers "Add a code sandbox", close the dialog: it's for n8n's own assistant, and this example doesn't need it.

### 3. Import and credentials

1. **Import the error workflow first:** Workflows › Import from File › `workflows/error-handler.json`. Then import `workflows/triage.json`.
2. Create these credentials in n8n and pick them on the nodes:

   | Credential type | Value                                                      | Nodes                                                      |
   | --------------- | ---------------------------------------------------------- | ---------------------------------------------------------- |
   | Bearer Auth     | the **read** token                                         | `Poll new incidents`, `switchboard`, `Read incident again` |
   | Bearer Auth     | the **write** token                                        | `Add work note` only                                       |
   | Basic Auth      | a user name and password the approver will use on the form | `Wait for approval`                                        |
   | Anthropic       | your API key                                               | `Anthropic Chat Model`                                     |

   The Basic Auth credential protects the n8n form. It isn't a ServiceNow account.

3. Open the triage workflow's **Settings** and check that **Error workflow** is "switchboard triage errors". An import can give the error workflow a new id; pick it again if the setting is empty.

   ![Workflow settings with Error Workflow set to switchboard triage errors](screenshots/10-error-settings.png)

4. **Publish** the triage workflow so it polls (and so the error workflow runs).

## Try it

1. Create a test incident whose short description starts with `[switchboard-verify]`, in state New (for example `[switchboard-verify] n8n: VPN drops every few minutes`). A couple of similar resolved `[switchboard-verify]` incidents give the agent something to cite.
2. Within 5 minutes a run should stop at `Wait for approval`. Open the data table `switchboard_triage_drafted` and copy the incident's `approval_url`.

   ![The switchboard_triage_drafted table with one row per drafted incident (approval links blurred)](screenshots/09-tables.png)

3. Open the link, sign in with the Basic Auth credential, read the draft and choose **Approve** or **Reject**.

   <img src="screenshots/04-approval-form.png" alt="The approval form: title Triage note for INC0010426, the draft as plain text, and the Decision dropdown" width="328">

4. On Approve, the incident gets exactly one work note with the draft, and the run ends at `Note written`. On Reject (or after 24 hours) it ends at `End: not approved` and nothing is written.

   ![The incident's activity stream in ServiceNow with the one work note the run added](screenshots/05-work-note.png)

   ![A rejected run: the path ends at End: not approved and the write branch doesn't run](screenshots/07-rejected-run.png)

5. Later polls skip the incident because its row exists. To draft it again, delete its row.
6. Delete the test incidents when you're done, and unpublish the workflow if you don't want it to keep polling.

Failed runs show up in `switchboard_triage_errors`.

## Limitations

- **One incident per run.** Each 5-minute run drafts at most one incident, so a form answers for exactly one draft. A backlog of 10 takes about 50 minutes to draft.
- **No notification.** The approver finds the form link in the data table `switchboard_triage_drafted`. Add an email or chat node after `Record approval link` if you want one.
- **A deleted row means a redraft.** If someone deletes an incident's row while it's being drafted, that run ends without a form, and a later poll drafts the incident again.
- **The error workflow id can change on import.** Check the triage workflow's Settings after importing (setup step 3).
- **Thinking blocks in replayed turns.** n8n 2.49.8 keeps one thinking block per assistant turn when it sends the conversation back to the model. If the model returns two thinking blocks in one turn (thinking between tool calls), the replayed turn is edited. The Claude API can reject edited thinking history with a 400 error about an invalid `signature`. This didn't happen in our test runs, where no replayed turn had a thinking block, so it's untested, not ruled out. If you see it, ask the model in the system message not to comment between tool calls, or turn thinking off.
- **Test incidents only.** The poll and the pre-write check both require the `[switchboard-verify]` prefix. Using real incidents means changing the poll query, the Code nodes that check the prefix, and your own review of what the agent may read.
- **The endpoints are local.** The servers listen on `127.0.0.1`. Docker Desktop lets any local container reach them as `host.docker.internal`, so the tokens are what keep other containers out. Give n8n its own tokens and revoke them (`token revoke <id>`) when you're done.
- **Cost.** Each draft is several model calls with tool results in the context, billed to your Anthropic account.

## Files

| File                             | What it is                                                                     |
| -------------------------------- | ------------------------------------------------------------------------------ |
| `workflows/triage.json`          | The triage workflow                                                            |
| `workflows/error-handler.json`   | Its error workflow                                                             |
| `switchboard.read.example.json`  | Config template for the read-only server (port 8765)                           |
| `switchboard.write.example.json` | Config template for the write server (port 8767, tier `write`)                 |
| `screenshots/`                   | The screenshots in this README                                                 |
| `screenshots.md`                 | What each screenshot shows, and the rules for retaking them                    |
| `../../n8n-node/`                | Optional: **Switchboard Citation Check**, a custom node for the citation check |

The workflow files have no credentials, pinned data or n8n instance ids. If you change a workflow and export it again, remove `meta`, `versionId`, `tags` and the `credentials` on each node before sharing it. `npm test` checks the committed files for this.
