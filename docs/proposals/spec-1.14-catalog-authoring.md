# Proposed SPEC 1.14: catalog authoring

**Status:** **approved by the owner (r2, 2026-11-22) and applied as SPEC 1.14.** SPEC.md is now authoritative; this file is kept as design history.
**Drafted:** 2026-11-22. r2 applies the owner's answers to the four open questions (§5). **Version:** 1.14, or the next free number if the M14 follow-ups are approved first.

## 1. Summary

Add a `catalog_admin` group with **3 tools**. With them a developer can build a complete catalog item, including its form layout, from one structured definition. The AI assistant fills that definition in from a spreadsheet the user fills in.

| Tool                         | Purpose                                                                                                                                                                               | Tier                            |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------- |
| `catalog_item_build`         | Create or update a whole catalog item: item record, form sections and columns, variables, choices, variable sets, catalog UI policies and catalog client scripts. Supports a dry run. | E (✓c when it removes anything) |
| `catalog_variable_set_build` | The same for a variable set (single-row or multi-row), so a set can be built once and attached to many items.                                                                         | E (✓c when it removes anything) |
| `catalog_item_export`        | Read an item or a variable set back **in the same shape the build tools take**.                                                                                                       | R                               |

Tool count goes from 113 to **116**, under the 120 cap (§1.1). The cap and goal 1 stay as they are.

**Why it's needed.** The SN-SC tools (§8.6) cover ordering, not authoring. Building an item through `table_create` takes dozens of calls. The model would have to know the platform's variable type codes, the container start/split/end records behind the form layout, how variables are linked to items and sets, and the `IO:<sys_id>` encoding in UI policy conditions. A single declarative build tool removes those failure points and can be re-run safely.

**Out of scope (unchanged non-goals, §1.2):**

- Service Portal page layout, record producers, order guides, Catalog Builder.
- Running anything: client scripts are only authored.
- Images: a picture or icon is added with `attachment_upload` to the item's image field after the build.

## 2. Changes by SPEC section

### §1.3 Target users

ServiceNow developer row, typical needs: add "catalog items and their forms".

### §2.2 Module layout

`tools/` gains `catalogadmin/`.

### §6.1 Tiers

`elevated` grants: add "catalog item definitions (items, variables, variable sets, catalog UI policies, catalog client scripts)".

The tables involved extend `sys_metadata`. On the PDI, `item_option_new` > `question` > `sys_metadata` and `catalog_script_client` > `sys_script_client` are already confirmed (M7 classification sample). `sc_cat_item` and the rest are **[verify on a PDI]**. So the generic tools already classify these tables as `elevated`, and the new tools take a static tier of E to match.

### §2.1 Platform

Add `exceljs` as a **dev dependency only**, used by the script that generates the template workbook (§17). It is not a runtime dependency, and the server never reads spreadsheets. **[verify at the milestone: licence MIT, maintained, no install scripts]**. Recorded in the Decisions log.

### §6.5 Confirmation

Add: `catalog_item_build` and `catalog_variable_set_build` when the plan would delete or detach at least one record (`remove` or `removeUnlisted`).

### §10.2 Encoded queries

Add item 6: §10.2 governs queries that switchboard **sends** (`sysparm_query` and the like). A few catalog values are **stored** as metadata instead, and these MAY start with `javascript:`:

- **Which values:** a variable's `reference.qualifierScript` and `defaultValue`, through `catalog_item_build` and `catalog_variable_set_build` (tier `elevated`).
- **Script field rules:** they are treated as script fields (§10.3 size limit).
- **Never run by switchboard:** they are never placed in a query, never evaluated, and never used to test a qualifier during validation or a dry run.
- **Why this fits §1.2:** code is authored under `elevated` and run by the platform, never by switchboard.

Everywhere else, the §10.2.4 rule and its allow-list are unchanged.

### §8 Tool catalogue

Header: **116 tools** in 16 groups.

New section **§8.16 Catalog authoring (3)**, which renumbers nothing. The proposed text follows.

---

#### 8.16 Catalog authoring (3)

All three tools use the Table API only. Writes follow §8.13: every record lands in the current update set, a Default or non-`in progress` set is refused, each write's landing set is checked, and `updateSetId?` is accepted. All three tools share one definition shape.

**Item** (`catalog_item_build` only):

| Field                               | Meaning                                                                                                                        |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `id?`                               | sys_id of an existing item. Pins the match (see Matching).                                                                     |
| `name`                              | Item name.                                                                                                                     |
| `catalogs`                          | 1–10 catalogs, each a title or sys_id (§7.5).                                                                                  |
| `categories?`                       | Up to 10 categories, each a title or sys_id, resolved within the given catalogs.                                               |
| `shortDescription?`, `description?` | `description` is HTML.                                                                                                         |
| `active?`                           | Default `true` on create; left unchanged on update unless given.                                                               |
| `flow?`                             | Fulfillment flow (`sys_hub_flow` name or sys_id).                                                                              |
| `availableFor?`, `notAvailableFor?` | User criteria (names or sys_ids, up to 20 each).                                                                               |
| `fields?`                           | Any other `sc_cat_item` field (a §10.3 field map), e.g. price or quantity options. Keys owned by the inputs above are refused. |

**Variable set** (`catalog_variable_set_build` only): `id?`, `internalName`, `title`, `kind` (`single_row` | `multi_row`), `description?`, `fields?`.

**Form content** (both build tools):

- **`sections?`** (≤ 50): `{ name, title?, showTitle?, layout? }`.
  - A section becomes a container on the form.
  - `layout` is a container layout label from the instance's choices. The default is the one-column layout. An unknown label → `CHOICE_UNKNOWN`, listing the valid labels.
  - Not allowed on multi-row sets **[verify on a PDI]**.
- **`variables?`** (≤ 200), **in form order**:

  | Field                                   | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
  | --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | `name`                                  | Variable name (§10.1 field name rule). The match key.                                                                                                                                                                                                                                                                                                                                                                                                                 |
  | `question`                              | Question text.                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
  | `type`                                  | The platform's variable type **label** (e.g. "Select Box"). Mapped to its value through `sys_choice` (§7.6), so codes are never hard-coded. Container labels are refused; use `sections`.                                                                                                                                                                                                                                                                             |
  | `section?`, `column?`                   | `column` is 1 or 2, default 1. Where the question sits on the form.                                                                                                                                                                                                                                                                                                                                                                                                   |
  | `after?` / `before?`                    | Places the variable next to another variable or a section (by name). Used for adding one question to an existing form (see Placement).                                                                                                                                                                                                                                                                                                                                |
  | `mandatory?`, `readOnly?`, `active?`    |                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
  | `helpText?`, `tooltip?`, `exampleText?` |                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
  | `defaultValue?`                         | A literal, or a `javascript:` expression (e.g. default to the current user). Stored, never run by switchboard (§10.2 item 6).                                                                                                                                                                                                                                                                                                                                         |
  | `choices?`                              | ≤ 100 `{ label, value?, order?, price? }`, for choice-type variables. `value` defaults to the label.                                                                                                                                                                                                                                                                                                                                                                  |
  | `reference?`                            | `{ table, qualifier? \| qualifierScript? \| dynamicFilter? }`, for reference and list-collector types. At most one of the three. **`qualifier`:** a simple encoded query, validated by §10.2 with its fields checked on `table`. **`qualifierScript`:** an advanced qualifier starting with `javascript:` (§10.2 item 6). **`dynamicFilter`:** a dynamic filter option by name or sys_id. The platform fields and the dynamic-filter table are **[verify on a PDI]**. |
  | `lookup?`                               | `{ table, valueField, labelFields }`, for lookup types.                                                                                                                                                                                                                                                                                                                                                                                                               |
  | `fields?`                               | Any other `item_option_new` field (§10.3). Structural keys (`cat_item`, `variable_set`, `type`, `order`, `name`) are refused.                                                                                                                                                                                                                                                                                                                                         |

- **`variableSets?`** (≤ 20, items only): names or sys_ids of existing sets to attach, in order.
- **`uiPolicies?`** (≤ 50): `{ name, when: [{ variable, operator, value? }], match?: all|any, onLoad?, reverseIfFalse?, actions: [{ variable, visible?, mandatory?, readOnly? }] }`.
  - `operator` is one of `=, !=, ISEMPTY, ISNOTEMPTY, LIKE, NOT LIKE, IN`.
  - switchboard builds the condition, translating variable names to the platform's variable-reference encoding **[verify on a PDI]**.
  - An action field left out means "leave alone".
- **`clientScripts?`** (≤ 20): `{ name, type: onLoad|onChange|onSubmit, variable? (required for onChange), script, uiType?: desktop|mobile|all }`. Script size follows §10.3.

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
  - UI policy and onChange variables are known
  - the §8.13 update-set state
- Any problem → `VALIDATION_ERROR` with `problems: [{ path, message }]`, and no writes.
- `dryRun: true` stops after this check and returns the plan: per record kind, what would be created, updated, left unchanged, left unmanaged or removed, plus the target update set.

**Writes and results:**

- Writes run in a fixed order: item, sections and variables, choices, set attachments, UI policies and actions, client scripts.
- The tools are not transactional (§14): on a failure they return `completed`, `failed` and `notAttempted`. Write timeouts follow §7.3: `TIMEOUT_UNKNOWN_OUTCOME` in `failed`, never retried. Re-running is the repair.
- The result has the item or set `sysId`, the per-kind counts, the names changed, `unmanaged`, and `updateSet: { sysId, name }`.

| Tool                         | Inputs                                                                                                                                                        | Tier                | Errors                                                                                                   |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------- | -------------------------------------------------------------------------------------------------------- |
| `catalog_item_build`         | `item`, `sections?`, `variables?`, `variableSets?`, `uiPolicies?`, `clientScripts?`, `dryRun?`, `remove?`, `removeUnlisted?`, `updateSetId?`, `confirmToken?` | E, ✓c with removals | `VALIDATION_ERROR` (with `problems`), `REFERENCE_AMBIGUOUS`, `DEFAULT_UPDATE_SET`, `UPDATE_SET_MISMATCH` |
| `catalog_variable_set_build` | `set`, `sections?`, `variables?`, `uiPolicies?`, `clientScripts?`, `dryRun?`, `remove?`, `removeUnlisted?`, `updateSetId?`, `confirmToken?`                   | E, ✓c with removals | same                                                                                                     |
| `catalog_item_export`        | `kind?` (`item` \| `variable_set`, default `item`), `id` (sys_id or exact name), `catalog?`                                                                   | R                   | `REFERENCE_AMBIGUOUS`, `NOT_FOUND`                                                                       |

**Export notes:**

- `catalog_item_export` returns the definition in build order, with sections and columns rebuilt from the containers, and scripts whole (cut only to fit `limits.maxResultBytes`, as `dev_artifact_get` does).
- Variables that belong to an attached set appear under `variableSets` only.
- Script qualifiers and `javascript:` default values are exported as `qualifierScript` / `defaultValue`.
- Anything the shape can't express (nested containers, an unknown type) is listed in `notExpressible`, so the definition isn't silently lossy.
- Default values of masked-type variables are redacted.

**Tables used** (field names **[verify on a PDI]**): `sc_cat_item`, `sc_cat_item_category`, `sc_cat_item_user_criteria_mtom`, `sc_cat_item_user_criteria_no_mtom`, `item_option_new`, `question_choice`, `item_option_new_set`, `io_set_item`, `catalog_ui_policy`, `catalog_ui_policy_action`, `catalog_script_client`.

---

### §8.15 Count

Add "+ Catalog authoring 3", for a total of **116**.

### §9 Groups and profiles

Groups: add `catalog_admin` (`catalog_item_build`, `catalog_variable_set_build`, `catalog_item_export`).

| Profile      | Change                                       | Tools     |
| ------------ | -------------------------------------------- | --------- |
| `developer`  | adds `catalog_admin`                         | 64 → 67   |
| `consultant` | picks up `catalog_item_export` (a read tool) | 82 → 83   |
| `admin`      | all groups                                   | 113 → 116 |

`minimal`, `service_desk`, `standard`, `itsm` and `cmdb` are unchanged.

### §14 Multi-step tools

Add `catalog_item_build` and `catalog_variable_set_build` to the list.

### §17 Documentation

Add a **catalog spreadsheet template** in `docs/catalog-template/`:

- **The workbook:** `catalog-template.xlsx`, with one tab each for `item`, `sections`, `variables`, `choices`, `ui_policies` and `client_scripts`.
  - Dropdowns for the variable type labels (the PDI-confirmed list), yes/no, column 1/2 and the UI policy operators.
  - A filled-in example item.
- **The CSVs:** the same tabs, one file each, for clients that can't read `.xlsx`.
- **One source:** the workbook and the CSVs are generated from the same source by `npm run docs:catalog-template`, so they never drift.
- **A README:** maps each column to a definition field and tells the assistant to dry-run first.
- **Who reads the sheet:** the assistant, which turns it into a definition. Type labels can differ on other instances, and the dry run reports any label the instance doesn't know.

### §18 Acceptance criteria

"All 113 tools" becomes "All 116 tools".

### §20 Changelog row (on approval)

| 1.14 | <date> | Catalog authoring: §8.16 (`catalog_item_build`, `catalog_variable_set_build`, `catalog_item_export`), `catalog_admin` group; §10.2 item 6 (stored `javascript:` qualifiers and defaults under `elevated`); `exceljs` dev dependency for the template workbook; §1.3/§2.1/§2.2/§6.1/§6.5/§9/§14/§17/§18 updates; 116 tools. | Owner (<date>) |

## 3. PDI checks before code relies on it (read-only)

1. The hierarchy of each table in the list above (expected: every one extends `sys_metadata`, so tier E).
2. Field names on `sc_cat_item`: catalogs list, category, flow, active, and the image fields. Whether categories also need `sc_cat_item_category` rows.
3. Fields on `item_option_new`:
   - set and item links, question text, type, order, mandatory, read only, help text, tooltip, default and example values
   - reference fields: table, the simple, dynamic and advanced qualifier fields, and the switch that picks between them
   - the dynamic filter option table, and how a variable references an option
   - list table, lookup table and fields
   - container layout and show-title fields
4. The `type` choice labels on `item_option_new` / `question`, including the container labels and the layouts with two (or more) columns.
5. The `question_choice` fields, and the `item_option_new_set` kind values (single-row and multi-row).
6. `catalog_ui_policy`:
   - item and set links, `applies_to`, the condition field and its variable encoding
   - on-load and reverse-if-false fields
   - action fields and their true/false/leave values
7. `catalog_script_client`: item and set links, `applies_to`, type, variable field and its encoding, UI type.
8. That every record type lands in the current update set (`sys_update_xml`).
9. The ACLs behind `requiredRoles` (§6.2), probably `catalog_admin` or `admin`.

## 4. PLAN impact (on approval)

Two new milestones in phase d, run **next, before M20**. Why before M20:

- They depend only on finished work: M14 catalog, the M16 update-set guard, and the M17 script-field handling.
- M20 is blocked until the owner enables `sn_atf.runner.enabled`.
- Doing them first means M22 (wizard tool counts) and M23 (docs) see the final tool list.

They keep new numbers so that existing milestone references don't change:

- **M28: Catalog authoring, part 1** · L · Opus 5.5 / high.
  - The PDI field checks (§3).
  - Shared definition schema, validation and dry run, the matching and placement rules, and remove / `removeUnlisted`.
  - Item, sections, variables (including qualifiers and defaults), choices and variable-set attachments.
  - `catalog_variable_set_build` and `catalog_item_export`.
- **M29: Catalog authoring, part 2** · M · Sonnet 5.5 / medium.
  - Catalog UI policies and client scripts in both build tools and in export.
  - The template workbook and CSVs (`exceljs` dev dependency, `npm run docs:catalog-template`) and their README.
  - The full PDI check below.

Model: the diff-based build and the placement rules deserve the stronger model; part 2 is routine.

**PDI check (writes):** in a test update set, build an inactive `[switchboard-verify]` item with:

- two sections, one of them two-column
- about 10 variables of mixed types, including a select box with choices, a reference with a qualifier and a list collector
- an attached test variable set
- one UI policy and one onChange client script

Then:

- re-run the build and expect everything unchanged
- change one question, run, and expect one update
- add one text field with `after`, and check only it and its neighbours' order change
- remove it with `remove`, after confirmation
- add a reference variable with a `javascript:` advanced qualifier and a `javascript:` default value, then open the item in the UI (owner signs in) to see that it works
- export and compare the result with the input
- dry-run with `removeUnlisted`
- clean up with `table_delete`

The test update set stays behind, because deleting update sets needs `update_set_admin` (see the M16 handoff).

## 5. Owner answers (2026-11-22), applied in r2

1. **Dynamic reference qualifiers are essential.** Applied:
   - Added `qualifierScript` (advanced `javascript:` qualifiers) and `dynamicFilter`, and allowed `javascript:` default values.
   - The new §10.2 item 6 allows these as **stored** values under `elevated`, never run by switchboard.
   - Note: CLAUDE.md's "never pass `javascript:` except the SPEC allow-list" then covers these through §10.2 item 6; CLAUDE.md itself needs no change.
2. **Never add unlisted things; adding one more field later must be easy.** Applied:
   - Builds only ever write what is listed.
   - `after`/`before` let a later call add a single variable in the right place without restating the form.
   - Removal is opt-in only: `remove` for named records, `removeUnlisted` for sheet-as-source-of-truth. Both need confirmation.
3. **`.xlsx` workbook too.** Applied: the workbook plus CSVs, generated from one source, with `exceljs` as a dev dependency only.
4. **Milestone placement.** Decided: two milestones (M28, M29) run next, before M20 (see §4).
