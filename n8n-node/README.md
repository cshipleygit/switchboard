# n8n-nodes-switchboard

An n8n community node for workflows that use switchboard: **Switchboard Citation Check**.

It takes an AI Agent node's draft and its intermediate steps (the tool calls and what they returned) and passes the draft only if every record number it cites, such as `INC0010001` or `KB0000003`, came back from a tool call in the same run. It sends each item to one of three outputs:

- **Accepted:** the agent read the record the draft is about, cited at least one record, and every citation was returned by a tool.
- **Rejected:** anything else, with the reason (empty draft, record not read, nothing cited, or the numbers no tool returned).
- **Sign-in Failed:** a tool call failed with `AUTH_FAILED`, so the workflow can stop calling ServiceNow (the triage example's circuit breaker).

Only the `number` of a returned record counts. A number that appears inside a record's text (for example "see INC0000099" in a description) does not, so the agent can't cite a record it never fetched.

In `examples/n8n-triage/workflows/triage.json` this node replaces the **Check citations** Code node and the two IF nodes after it. A test runs that Code node's committed text and this node's check on the same inputs and expects the same decision.

The node makes no network calls and needs no credentials.

## Settings

| Setting            | Default                         | What it is                                                                          |
| ------------------ | ------------------------------- | ----------------------------------------------------------------------------------- |
| Record Number      | (required)                      | The record the draft is about, e.g. `{{ $('Take one incident').item.json.number }}` |
| Record Sys ID      | empty                           | Passed through to the output for the write steps                                    |
| Draft              | `{{ $json.output }}`            | The AI Agent's answer                                                               |
| Intermediate Steps | `{{ $json.intermediateSteps }}` | Turn on **Return Intermediate Steps** in the AI Agent node                          |
| Options            |                                 | Citation pattern, read tool (default `incident_get`), and the two rules on/off      |

## Develop

```
npm install --legacy-peer-deps
npm run typecheck
npm test
npm run build
```

`n8n-workflow` is a dev dependency for types and tests only; at runtime the node uses the one inside n8n. The package is marked `private` so it can't be published by accident.

## Try it in n8n (Docker)

Following n8n's guide to installing private nodes:

```
npm run build
docker build --tag n8n-switchboard:2.49.8 .
docker run -d --name n8n-switchboard -p 127.0.0.1:5682:5678 -v n8n-switchboard-data:/home/node/.n8n n8n-switchboard:2.49.8
```

Then open `http://localhost:5682`, finish the owner setup, add **Switchboard Citation Check** to a workflow and run it. This uses its own data volume, so your existing n8n and its workflows are untouched.

For a quick check, import [`try-it.workflow.json`](try-it.workflow.json) (Workflows → Import from file) and run it. It feeds the node four synthetic agent runs; expect 1 item on **Accepted**, 2 on **Rejected** and 1 on **Sign-in Failed**, each with its reason. In n8n the node's type is `CUSTOM.switchboardCitationCheck` (nodes loaded from `N8N_CUSTOM_EXTENSIONS` get the `CUSTOM` prefix).
