/** Catalog variable names in ATF step inputs (SPEC §11.2; IO:<sys_id> encoding). Synthetic data. */
import { afterEach, describe, expect, it } from 'vitest';
import {
  WRITE_TABLES,
  createWriteEnv,
  currentUpdateSet,
  type WriteEnv,
} from '../../../helpers/generic-write.js';
import type { TableStore } from '../../../helpers/catalogadmin.js';
import {
  ATF_TABLES,
  CATALOG_ROWS,
  CFG,
  ITEM_ID,
  STEP1,
  TEST_ID,
  VAR,
  VAR_SET_ID,
  atfStore,
  seedStep,
  storedValues,
  useAtfStore,
} from '../../../helpers/atf.js';

let env: WriteEnv | undefined;
afterEach(async () => {
  await env?.close();
  env = undefined;
});

function store(): TableStore {
  return atfStore({ extra: CATALOG_ROWS });
}

async function start(s: TableStore): Promise<WriteEnv> {
  env = await createWriteEnv({
    tables: { ...WRITE_TABLES, ...ATF_TABLES },
    tiers: ['atf'],
    profiles: ['developer'],
  });
  env.on(currentUpdateSet(false));
  useAtfStore(env, s);
  return env;
}

describe('catalog variable names in step inputs', () => {
  it('stores Set Variable Values from names, including set variables, and reads names back', async () => {
    const s = store();
    const e = await start(s);
    const r = await e.call('atf_step_add', {
      testId: TEST_ID,
      stepConfig: CFG.setVars,
      inputs: {
        variable_values: { acrobat: true, Notes_text: 'hello', shared: 2 },
        catalog_item: ITEM_ID,
      },
    });
    expect(r.isError).toBe(false);
    const stepId = r.data['stepId'] as string;
    expect(storedValues(s, stepId)['variable_values']).toBe(
      `IO:${VAR.acrobat}=true^IO:${VAR.notes}=hello^IO:${VAR.shared}=2^EQ`,
    );
    expect((r.data['inputs'] as Record<string, unknown>)['variable_values']).toEqual({
      acrobat: 'true',
      Notes_text: 'hello',
      shared: '2',
    });
  });

  it('rewrites names in Validate Variable Values conditions, with operators and OR', async () => {
    const s = store();
    const e = await start(s);
    const r = await e.call('atf_step_add', {
      testId: TEST_ID,
      stepConfig: CFG.validateVars,
      inputs: {
        catalog_item: ITEM_ID,
        catalog_conditions: 'acrobat=true^Notes_textLIKEhel^ORsharedSTARTSWITH2',
      },
    });
    expect(r.data['error'] ?? null).toBeNull();
    expect(r.isError).toBe(false);
    expect(storedValues(s, r.data['stepId'] as string)['catalog_conditions']).toBe(
      `IO:${VAR.acrobat}=true^IO:${VAR.notes}LIKEhel^ORIO:${VAR.shared}STARTSWITH2^EQ`,
    );
    expect((r.data['inputs'] as Record<string, unknown>)['catalog_conditions']).toBe(
      'acrobat=true^Notes_textLIKEhel^ORsharedSTARTSWITH2',
    );
  });

  it('keeps IO:<sys_id> fields as they are', async () => {
    const s = store();
    const e = await start(s);
    const raw = `IO:${VAR.acrobat}=false^EQ`;
    const r = await e.call('atf_step_add', {
      testId: TEST_ID,
      stepConfig: CFG.validateVars,
      inputs: { catalog_item: ITEM_ID, catalog_conditions: raw },
    });
    expect(r.isError).toBe(false);
    expect(storedValues(s, r.data['stepId'] as string)['catalog_conditions']).toBe(raw);
  });

  it('refuses unknown and ambiguous names, names without a catalog item, and script', async () => {
    const e = await start(store());
    const add = (inputs: Record<string, unknown>) =>
      e.error('atf_step_add', { testId: TEST_ID, stepConfig: CFG.setVars, inputs });
    expect((await add({ catalog_item: ITEM_ID, variable_values: { nope: 1 } }))['code']).toBe(
      'NOT_FOUND',
    );
    const dup = await add({ catalog_item: ITEM_ID, variable_values: { dup: 1 } });
    expect(dup['code']).toBe('REFERENCE_AMBIGUOUS');
    expect((await add({ catalog_item: ITEM_ID, variable_values: { other: 1 } }))['code']).toBe(
      'NOT_FOUND',
    );
    expect(
      (
        await e.error('atf_step_add', {
          testId: TEST_ID,
          stepConfig: CFG.validateVars,
          inputs: { catalog_item: `{{step['${STEP1}'].record_id}}`, catalog_conditions: 'a=1' },
        })
      )['code'],
    ).toBe('VALIDATION_ERROR');
    expect(
      (await add({ catalog_item: ITEM_ID, variable_values: { acrobat: 'javascript:x()' } }))[
        'code'
      ],
    ).toBe('VALIDATION_ERROR');
    expect(
      (await add({ catalog_item: ITEM_ID, variable_values: 'acrobat=1^ORNotes_text=2' }))['code'],
    ).toBe('VALIDATION_ERROR');
    expect(e.writes()).toHaveLength(0);
  });

  it('resolves names against the stored catalog item on update', async () => {
    const s = store();
    seedStep(s, STEP1, TEST_ID, CFG.setVars, 1, { catalog_item: ITEM_ID });
    const e = await start(s);
    const r = await e.call('atf_step_update', {
      stepId: STEP1,
      inputs: { variable_values: 'shared=3^acrobat=false' },
    });
    expect(r.isError).toBe(false);
    expect(storedValues(s, STEP1)['variable_values']).toBe(
      `IO:${VAR.shared}=3^IO:${VAR.acrobat}=false^EQ`,
    );
  });

  it('shows variable names in atf_test_get (and leaves unknown ids alone)', async () => {
    const s = store();
    const unknown = 'f'.repeat(32);
    seedStep(s, STEP1, TEST_ID, CFG.validateVars, 1, {
      catalog_item: ITEM_ID,
      catalog_conditions: `IO:${VAR.shared}=1^IO:${unknown}=2^IO:${VAR.dupSet}=3^EQ`,
    });
    const e = await start(s);
    const r = await e.call('atf_test_get', { id: TEST_ID });
    const step = (r.data['steps'] as Array<Record<string, unknown>>)[0];
    expect((step?.['inputs'] as Record<string, unknown>)['catalog_conditions']).toBe(
      `shared=1^IO:${unknown}=2^IO:${VAR.dupSet}=3`,
    );
    expect(VAR_SET_ID).toHaveLength(32);
  });
});
