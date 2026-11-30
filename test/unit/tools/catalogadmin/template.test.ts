/** The catalog spreadsheet template (SPEC §17; M29): one source, and its example builds. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  EXAMPLE,
  LISTS,
  TABS,
  TYPE_LABELS,
  readme,
  rowsToDefinition,
  toCsv,
  writeWorkbook,
} from '../../../../scripts/catalog-template.js';
import {
  WRITE_TABLES,
  createWriteEnv,
  currentUpdateSet,
  type WriteEnv,
} from '../../../helpers/generic-write.js';
import { CATALOG_TABLES, catalogStore, useStore } from '../../../helpers/catalogadmin.js';

let env: WriteEnv | undefined;
afterEach(async () => {
  await env?.close();
  env = undefined;
});

describe('catalog template', () => {
  it('has the six tabs SPEC §17 names, and every example cell is a known column', () => {
    expect(TABS.map((t) => t.name)).toEqual([
      'item',
      'sections',
      'variables',
      'choices',
      'ui_policies',
      'client_scripts',
    ]);
    for (const tab of TABS) {
      const headers = new Set(tab.columns.map((c) => c.header));
      for (const row of EXAMPLE[tab.name]) {
        for (const key of Object.keys(row)) expect(headers, `${tab.name}.${key}`).toContain(key);
        for (const c of tab.columns) {
          const v = row[c.header];
          if (c.list !== undefined && v !== undefined && v !== '') {
            expect(LISTS[c.list], `${tab.name}.${c.header}`).toContain(v);
          }
        }
      }
    }
    expect(TYPE_LABELS).not.toContain('Container Start');
  });

  it('the example becomes a definition that builds, re-runs unchanged and exports back', async () => {
    const store = catalogStore();
    // The synthetic store names only some types; add the two more the example uses.
    for (const [value, label] of [
      ['107', 'CheckBox'],
      ['109', 'Date'],
    ] as const) {
      store.insert('sys_choice', {
        name: 'question',
        element: 'type',
        label,
        value,
        inactive: 'false',
        sequence: '0',
      });
    }
    env = await createWriteEnv({
      tables: { ...WRITE_TABLES, ...CATALOG_TABLES },
      tiers: ['elevated'],
      profiles: ['developer'],
    });
    env.on(currentUpdateSet(false));
    useStore(env, store);

    // The full sheet: the dry run asks for the UI policy and the onChange script to be made in
    // the UI (the platform won't link them through the Table API), and writes nothing.
    const full = rowsToDefinition(EXAMPLE);
    const refused = await env.error('catalog_item_build', { ...full, dryRun: true });
    expect((refused['problems'] as Array<{ path: string }>).map((p) => p.path)).toEqual([
      'uiPolicies[0].name',
      'clientScripts[0].variable',
    ]);
    expect(env.writes()).toHaveLength(0);

    // Without them (README step 4) it builds, re-runs unchanged and exports back.
    const def = { ...full, uiPolicies: undefined, clientScripts: undefined };
    const dry = await env.call('catalog_item_build', { ...def, dryRun: true });
    expect(dry.isError, JSON.stringify(dry.data)).toBe(false);
    expect(dry.data['counts']).toMatchObject({
      variable: { create: 10 },
      section: { create: 2 },
      choice: { create: 5 },
    });
    const built = await env.call('catalog_item_build', def);
    expect(built.isError, JSON.stringify(built.data)).toBe(false);
    expect(store.rows('sc_cat_item')[0]?.['active']).toBe('false');
    const before = env.writes().length;
    expect((await env.call('catalog_item_build', def)).isError).toBe(false);
    expect(env.writes().length).toBe(before);

    const exported = await env.call('catalog_item_export', { id: 'Laptop request (example)' });
    const out = exported.data['definition'] as Record<string, unknown>;
    expect(exported.data['notExpressible']).toEqual([]);
    const names = (d: Record<string, unknown>) =>
      (d['variables'] as Array<Record<string, unknown>>).map((v) => [
        v['name'],
        v['section'],
        v['column'] ?? 1,
      ]);
    expect(names(out)).toEqual(names(def));
  });

  it('writes CSVs with quoting, a README naming every column, and a workbook with dropdowns', async () => {
    const scripts = TABS.find((t) => t.name === 'client_scripts');
    const csv = toCsv(scripts as (typeof TABS)[number], EXAMPLE.client_scripts);
    expect(csv.split('\r\n')[0]).toBe('name,type,variable,ui_type,script');
    expect(csv).toContain('"function onChange(control, oldValue, newValue, isLoading) {');

    const text = readme();
    for (const tab of TABS) {
      expect(text).toContain(`## Tab \`${tab.name}\``);
      for (const c of tab.columns) expect(text).toContain(`| \`${c.header}\` |`);
    }
    expect(text).toContain('dryRun: true');

    const dir = mkdtempSync(join(tmpdir(), 'sb-template-'));
    try {
      const path = join(dir, 'template.xlsx');
      await writeWorkbook(path);
      const { default: ExcelJS } = await import('exceljs');
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.readFile(path);
      expect(wb.worksheets.map((w) => [w.name, w.state])).toEqual([
        ...TABS.map((t) => [t.name, 'visible']),
        ['lists', 'hidden'],
      ]);
      const vars = wb.getWorksheet('variables');
      expect(vars?.getCell('A2').value).toBe('requested_for');
      expect(vars?.getCell('C2').dataValidation).toMatchObject({
        type: 'list',
        formulae: [`lists!$A$2:$A$${TYPE_LABELS.length + 1}`],
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    // Building the workbook with exceljs is slow under coverage when the suite runs in parallel.
  }, 30_000);
});
