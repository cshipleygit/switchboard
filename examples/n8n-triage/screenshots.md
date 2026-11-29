# Screenshots for the n8n triage example

The screenshots in [README.md](README.md), taken 2026-11-29 with n8n 2.49.8. To retake one, save it as PNG in `examples/n8n-triage/screenshots/` under the same file name.

When taking them:

- Use a PDI and `[switchboard-verify]` test incidents only. No real names, companies or instance names beyond the PDI's.
- Hide or crop anything secret: tokens, API keys, Basic Auth passwords, the credential dialogs' values. Credential **names** (for example "switchboard read") are fine.
- Crop the browser to the n8n or ServiceNow page (no bookmarks bar, other tabs or desktop).
- Light theme, browser zoom 100 %, window about 1600 × 900.

| File                     | Where                                                   | What it should show                                                                                                                           |
| ------------------------ | ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `01-workflow.png`        | n8n, the triage workflow's canvas                       | The whole workflow (Zoom to fit), so the read path, the approval step and the single write node are all visible                               |
| `02-agent-tools.png`     | n8n, the `switchboard` MCP Client Tool node             | Endpoint `…:8765/mcp`, Bearer auth, "Tools to Include: Selected" with the four read tools                                                     |
| `03-execution-draft.png` | n8n, a run's execution view at `Check citations`        | The output with `accepted: true`, the drafted note and the cited record numbers                                                               |
| `04-approval-form.png`   | Browser, the approval form after the Basic Auth sign-in | The title "Triage note for INC…", the draft as plain text, and the `Decision` dropdown                                                        |
| `05-work-note.png`       | ServiceNow, the test incident's Activity stream         | The one work note the run added, matching the draft on the form                                                                               |
| `06-write-node.png`      | n8n, the `Add work note` node                           | Endpoint `…:8767/mcp`, tool `incident_add_note`, and the JSON input built from `Prepare approval` (no model output)                           |
| `07-rejected-run.png`    | n8n, a run that ended at `End: not approved`            | The path after a Reject, with no write node run                                                                                               |
| `08-errors-table.png`    | n8n, Data tables › `switchboard_triage_errors`          | A row from a failed write (for example with the write server stopped): node `Add work note` and the "may or may not have been written" advice |
| `09-tables.png`          | n8n, Data tables › `switchboard_triage_drafted`         | Rows with `sys_id`, `number` and `approval_url` (blur the `approval_url` values: each link opens a waiting form)                              |

Optional:

| File                    | Where                                             | What it should show                                                                                    |
| ----------------------- | ------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `10-error-settings.png` | n8n, the triage workflow's Settings               | Error workflow set to "switchboard triage errors"                                                      |
| `11-servers.png`        | The two terminals running the switchboard servers | Both listening on `127.0.0.1` (8765 read-only, 8767 write). Check that no token or password is in view |
