# Proposed SPEC 1.19: ATF client test runner (CLI command and run check)

Status: **approved by the owner (2026-11-23) and applied as SPEC 1.19**. Confirmed at build: runners check in about every 60 s (freshness window 3 min); the UI-step query works; `open` 11 passes app arguments.

## Why

The M21 catalog checks (2026-11-23, `npm run pdi:atf:run -- --catalog`) showed what UI tests need when they're started through the CI/CD API (`atf_suite_run`):

- A **scheduled** client test runner (`/atf_test_runner.do?sysparm_scheduled_tests_only=true`) must be online, or a cloud runner. With only a manual runner online the run was **cancelled at once** ("All suites were canceled", the test skipped). What happens with no runner at all wasn't tested.
- The runner is a browser tab signed in as the person whose session runs the steps. It stays open and serves every run.
- Pickup times varied (about 2.5 and 7 minutes, and more than 6 minutes once). The owner saw a run start only after switching to the runner tab. That fits Chrome throttling timers in background tabs, and in fully covered windows on Windows. A runner that stays visible picks runs up promptly.
- `sys_atf_agent.status` stayed `online` for a while after the runner tab was closed, until its check-in timed out.

So the assistant can start a UI suite that can't run (no usable runner), and the person has to know the runner URL and keep it visible. Opening a browser window from the server on every run is **not** proposed:

- it breaks §12.1 (tool handlers never spawn processes);
- it doesn't work when the server runs elsewhere (HTTP, Docker);
- a runner is long-lived, so a window per run would pile up runners;
- a new window can still be throttled once it's covered.

## Proposed changes

### §13 CLI: new command `switchboard runner [alias]`

| Command                      | Purpose                                                                                                                                                                                                                                                                   |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `switchboard runner [alias]` | Open the instance's **scheduled** ATF client test runner (`<instance>/atf_test_runner.do?sysparm_scheduled_tests_only=true`) in the browser, once. Flags: `--browser chrome\|edge\|firefox` (open a **new window** of that browser), `--no-browser` (only print the URL). |

- The URL is built from the configured instance origin and a fixed path (§7.1 style: the origin from the config, nothing from input). It is checked with the same guard as `login` (`isBrowserSafeUrl`).
- Without `--browser` the system default browser opens it (a new tab or window, as that browser decides). With `--browser`, the `open` package starts that browser with its new-window argument (Chrome and Edge `--new-window`, Firefox `-new-window`) **[verify at build: `open`'s app names and argument passing on Windows, macOS and Linux]**.
- It prints the guidance: sign in as the user the UI steps should run as; keep the window **visible** (a background tab or covered window picks runs up late); for regular runs, use a spare machine or VM; close it when done (an open runner runs scheduled tests in that session).
- On a production instance it asks for confirmation first, and says that UI steps run as the signed-in user.
- It contacts nothing itself (no ServiceNow request) and never handles credentials: the person signs in in the browser.
- **§12.1** changes from "The only spawn is opening the browser for `login`" to "for `login` and `runner`". Tool handlers still never spawn processes.

### §11.6 `atf_suite_run`: runner check before the POST

- Before starting, `atf_suite_run` checks read-only whether the suite needs a client runner: one `sys_atf_step` query for an active UI step (`step_config.step_env.name=UI`) in the tests linked to the suite and its child suites, `limit=1` **[verify on a PDI: the dot-walk query and how child-suite tests are best collected]**.
- If it does, and `runInCloud` is not set, it checks `sys_atf_agent` for an online runner with `type=scheduled` (or `is_cloud_runner=true`) whose `last_checkin` is recent **[verify on a PDI: check-in interval and a sensible freshness window, e.g. 5 minutes]**.
- With no usable runner it does **not** start the run. It returns the new error **`ATF_RUNNER_MISSING`** (§7.7) with `data.runnerUrl` (the scheduled-runner URL), and a hint: "open it with `switchboard runner <alias>` or in a browser signed in to the instance, keep it visible, then run again", plus the manual-runner note when only a manual runner is online.
- New optional input `skipRunnerCheck` (boolean, default false) starts the run anyway, e.g. when a runner is about to come online. A server-only suite is never blocked.
- `atf_environment_check`'s runner row adds `runnerUrl` to its result.
- The description of `atf_suite_run` mentions the check and `ATF_RUNNER_MISSING` (within the 400-character limit).

### §7.7 error codes

- Add `ATF_RUNNER_MISSING`: a suite with UI steps and no online scheduled or cloud runner; nothing was started.

### §11.5 runner row

- Mention `switchboard runner` as the way to open one, and the visibility note.

## Not proposed

- Opening a browser from the server, or on every run.
- Waiting inside `atf_suite_run` for a runner to appear (the call stays non-blocking).

## Build notes (if approved)

- Size: small. `src/cli/runner.ts` (reuses `openSystemBrowser` with an optional app), wiring in `src/cli/main.ts`, the check in `src/tools/atf/runs.ts`, tests (CLI with a fake opener; tool with a server-only suite, a UI suite with no runner, with only a manual runner, with a stale scheduled runner, with a fresh one, `runInCloud`, `skipRunnerCheck`).
- PDI: read-only for the check (`pdi:atf:run-probe` addition for check-in timing); the CLI opens the runner page in the owner's browser with the owner watching.
- Docs (M23): README section "Running UI tests" (scheduled runner, keep it visible, spare machine/VM, cloud runner).
