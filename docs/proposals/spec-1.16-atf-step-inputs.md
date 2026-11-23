# Proposed SPEC 1.16: ATF step inputs (M20)

Status: **approved by the owner (2026-11-22) and applied as SPEC 1.16**. Owner direction already given: "ACL opt-in + fallback".

## Why

M20's PDI checks (read-only probe `npm run pdi:atf:probe`, write experiment `npm run pdi:atf:glidevar`, both on 2026-11-22) found that SPEC §11.2 step 4 cannot work on a stock instance:

- Inserting a `sys_atf_step` through the Table API makes the platform create one `sys_variable_value` row per input of the step config. Inputs with a default get the default (`assert_type` = `record_successfully_inserted`, `enforce_security` = `1`); the others get an empty value.
- Sending `"inputs.<element>"` in the step body (POST or PATCH) is silently ignored. So is `inputs` sent as an object, a JSON string or an encoded string.
- POST and PATCH on `sys_variable_value` return 403. The only create/write/delete ACLs on that table are allow ACLs with the condition `document=sys_flow_step_definition` and **admin override off**, so no REST caller can write ATF step values, admin included. The ATF UI writes them server-side, which these ACLs don't stop.
- Deleting the step deletes its value rows (cascade). Test and step writes are recorded in the current update set as `sys_atf_test_<id>` / `sys_atf_step_<id>`, and the step's update XML carries its values.

## Proposed changes

### §11.1 Data model

- Boolean encoding: stored as `1` / `0` in `sys_variable_value.value`. The Table API dot-walk read `inputs.<element>` returns `true` / `false`. Drop the `[verify]` marker.
- `template_value`: `field=value^field2=value2^EQ` (confirmed). `conditions` values also end with `^EQ`. Drop the marker.
- Values in demo steps often reference an earlier step's output, as `{{step['<step sys_id>'].<output element>}}` (e.g. `record_id`, `user`). This is added as an allowed value form (see §11.2).
- `sys_variable_value.order` copies the input's `atf_input_variable.order`.
- Choice inputs: the choice list is `sys_choice` with `name=var__m_atf_input_variable_<step config sys_id>` and `element=<input element>`.
- Step results: `sys_atf_test_result_item.test_result` → `sys_atf_test_result` is the link field (`step` → `sys_atf_step`). Drop the marker (used at M21).
- Step environments on the PDI: `UI`, `Server - Independent`, `Server - REST`, `Reusable`.

### §11.2 Writing step inputs (replaces steps 3–4)

3. Insert or patch the `sys_atf_step` record (`test`, `step_config`, `order`, `active`, `description`). On insert the platform creates the value rows, with defaults filled in.
4. Write the values: for each given input, find `sys_variable_value` where `document=sys_atf_step^document_key=<step>^variable=<input var sys_id>`. PATCH `value` if found, else POST a row with `document`, `document_key`, `variable`, `value`, `order`. Booleans are written as `1` / `0`. The glide_var body form (`inputs.<element>`) is **not used**: the Table API ignores it.
   - These writes need the instance prerequisite "ATF step value ACLs" (§11.5). If the first value write gets a 403, `atf_step_add` (and each step of `atf_test_create`) **deletes the step it just created** and returns `ATF_INPUTS_FORBIDDEN`, with a hint that names the prerequisite. `atf_step_update` changes nothing and returns the same error. A step that was already there is never deleted.
   - A step added with no `inputs` (only defaults) needs no value writes, so it works without the ACLs.
5. (unchanged) Read back. A mandatory input still empty → `ATF_STEP_INCOMPLETE`.

Validation addition (step 2): for `reference`, `document_id`, `template_value` values and `conditions` values, a value may also be a step-output reference `{{step['<sys_id>'].<element>}}`. It's checked against that exact pattern (sys_id of a step **in the same test**, element `[a-z0-9_]+`) and stored as is. `^` and newlines are refused inside template values (they would break the encoding).

### §11.5 Instance prerequisites (new row, two updated rows)

| Requirement                                                                                                                                                                                                                                                                                                                                    | How it's checked                                                                                                                                                                                                                                                                                                                                                                                                                | PDI state                                  |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| **ATF step value ACLs** (only for writing step inputs): two allow ACLs on `sys_variable_value`, operations `create` and `write`, condition `Document is sys_atf_step`, roles `atf_test_designer`, `atf_test_admin`. An admin adds them once (needs `security_admin` elevation). They grant only what those roles can already do in the ATF UI. | `sys_security_acl` read (active allow ACLs on `sys_variable_value` for `create`/`write` whose condition names `sys_atf_step`); `unknown` when the ACL table can't be read                                                                                                                                                                                                                                                       | to be added by the owner for the M20 check |
| Roles (updated)                                                                                                                                                                                                                                                                                                                                | ACLs read on the PDI: every allow ACL on `sys_atf_test`, `sys_atf_step`, `sys_atf_test_suite`, `sys_atf_test_suite_test` names `atf_test_designer` or `atf_test_admin` (the roleless ACLs are deny-unless rules with no condition). `sys_atf_step_config` read also allows `rest_api_explorer` for one config. The PDI API identity holds `admin` (admin override is on for these) and `sn_cicd.sys_ci_automation` (inherited). |                                            |
| Client test runner (updated)                                                                                                                                                                                                                                                                                                                   | `sys_atf_agent.status` values are `online` / `offline`. Drop the marker.                                                                                                                                                                                                                                                                                                                                                        |                                            |

`atf_environment_check` reports the new row as pass / warn ("step inputs can't be written until an admin adds the ATF step value ACLs; see the README") / unknown.

### §11.6 ATF tools

- `requiredRoles`: all authoring tools and the list/get tools declare `atf_test_designer`, `atf_test_admin`. `atf_step_config_list` and `atf_step_config_get` also list `rest_api_explorer` (the union rule of §6.2). `atf_environment_check` declares none.
- `atf_step_add` / `atf_step_update` / `atf_test_create`: descriptions mention that writing input values needs the ATF step value ACLs (§11.5).

### §7.7 Error table

- Add `ATF_INPUTS_FORBIDDEN`: step input values could not be written (403 on `sys_variable_value`). Not retryable. Data: `stepId`, `stepDeleted` (true when the tool removed the step it had just created), `inputsNotWritten`.

### §17 README

- One setup paragraph with the two ACLs (field by field), and the note that without them switchboard can still build tests, suites, step order and default-only steps.

## Not changed

Tool count (116), tiers, confirmation rules, M21 execution design.
