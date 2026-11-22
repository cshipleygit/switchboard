import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { REDACTED } from '../../../src/logging/redact.js';
import { SnError } from '../../../src/sn/errors.js';
import {
  clampLimit,
  listRecords,
  nextOffset,
  parseTotalCount,
  tableListParams,
} from '../../../src/sn/paging.js';
import { fitToSize, shapeRecord, truncateText } from '../../../src/sn/shape.js';
import { ValidationError } from '../../../src/validation/errors.js';
import { JSON_HEADERS, createMockSn, type MockSn } from '../../helpers/mock-sn.js';

describe('shapeRecord', () => {
  it('compacts display-value pairs', () => {
    expect(
      shapeRecord(
        {
          number: { value: 'INC0000001', display_value: 'INC0000001' },
          state: { value: '2', display_value: 'In Progress' },
          caller_id: { value: '0123456789abcdef0123456789abcdef', display_value: 'Synthetic User' },
          plain: 'raw string',
          count: 3,
          nothing: null,
        },
        { maxFieldChars: 4000 },
      ),
    ).toEqual({
      number: 'INC0000001',
      state: { value: '2', display: 'In Progress' },
      caller_id: { value: '0123456789abcdef0123456789abcdef', display: 'Synthetic User' },
      plain: 'raw string',
      count: 3,
      nothing: null,
    });
  });

  it('truncates long strings unless the field is listed in fullFields', () => {
    const long = 'x'.repeat(30);
    const out = shapeRecord(
      { description: long, script: long, pair: { value: long, display_value: long }, n: 1 },
      { maxFieldChars: 10, fullFields: new Set(['script']) },
    );
    expect(out).toEqual({
      description: 'xxxxxxxxxx…[truncated 20 chars]',
      script: long,
      pair: 'xxxxxxxxxx…[truncated 20 chars]',
      n: 1,
    });
  });

  it('redacts password fields whatever their shape', () => {
    expect(
      shapeRecord(
        { user_password: { value: 'p', display_value: '••' }, u_pin: '1234', name: 'n' },
        { maxFieldChars: 100, redactFields: new Set(['user_password', 'u_pin']) },
      ),
    ).toEqual({ user_password: REDACTED, u_pin: REDACTED, name: 'n' });
  });

  it('does not treat arrays or partial objects as pairs', () => {
    expect(shapeRecord({ a: ['x'], b: { value: 'v' } }, { maxFieldChars: 100 })).toEqual({
      a: ['x'],
      b: { value: 'v' },
    });
  });

  it('truncateText leaves short text alone', () => {
    expect(truncateText('abc', 3)).toBe('abc');
  });
});

describe('fitToSize', () => {
  const records = Array.from({ length: 10 }, (_, i) => ({ n: i, pad: 'x'.repeat(90) }));

  it('keeps everything that fits', () => {
    expect(fitToSize(records, { instance: 'dev' }, 100_000)).toEqual({ records, truncated: false });
    expect(fitToSize([], {}, 10)).toEqual({ records: [], truncated: false });
  });

  it('drops records from the end to fit', () => {
    const fitted = fitToSize(records, { instance: 'dev' }, 450);
    expect(fitted.truncated).toBe(true);
    expect(fitted.records.length).toBeGreaterThan(0);
    expect(fitted.records.length).toBeLessThan(10);
    expect(fitted.records[0]).toEqual(records[0]);
    expect(
      Buffer.byteLength(JSON.stringify({ instance: 'dev', records: fitted.records })),
    ).toBeLessThanOrEqual(450);
  });

  it('throws RESULT_TOO_LARGE when not even one record fits', () => {
    try {
      fitToSize(records, {}, 50);
      throw new Error('expected a throw');
    } catch (err) {
      expect((err as SnError).code).toBe('RESULT_TOO_LARGE');
    }
  });
});

describe('paging helpers', () => {
  it('builds validated list parameters', () => {
    expect(
      tableListParams({
        query: 'active=true',
        fields: ['number', 'caller_id.name', 'number'],
        limit: 5,
        offset: 10,
        displayValue: 'both',
      }),
    ).toEqual({
      sysparm_query: 'active=true',
      sysparm_fields: 'number,caller_id.name',
      sysparm_limit: 5,
      sysparm_offset: 10,
      sysparm_display_value: 'all',
      sysparm_exclude_reference_link: true,
    });
    expect(tableListParams({ query: '', fields: [], limit: 1 })).toEqual({
      sysparm_query: undefined,
      sysparm_fields: undefined,
      sysparm_limit: 1,
      sysparm_offset: undefined,
      sysparm_display_value: 'false',
      sysparm_exclude_reference_link: true,
    });
    expect(tableListParams({ limit: 1, displayValue: 'display' }).sysparm_display_value).toBe(
      'true',
    );
  });

  it('rejects bad queries, fields, limits and offsets', () => {
    expect(() => tableListParams({ query: 'name=javascript:evil()', limit: 1 })).toThrow(
      ValidationError,
    );
    expect(() => tableListParams({ fields: ['Bad'], limit: 1 })).toThrow(ValidationError);
    expect(() => tableListParams({ limit: 0 })).toThrow(/limit/);
    expect(() => tableListParams({ limit: 1.5 })).toThrow(/limit/);
    expect(() => tableListParams({ limit: 1, offset: -1 })).toThrow(/offset/);
  });

  it('clamps limits', () => {
    expect(clampLimit(undefined, 20, 1000)).toBe(20);
    expect(clampLimit(5000, 20, 1000)).toBe(1000);
    expect(clampLimit(0, 20, 1000)).toBe(1);
    expect(clampLimit(7.9, 20, 1000)).toBe(7);
  });

  it('reads X-Total-Count', () => {
    expect(parseTotalCount({ 'x-total-count': ' 42 ' })).toBe(42);
    expect(parseTotalCount({ 'x-total-count': 'many' })).toBeUndefined();
    expect(parseTotalCount({})).toBeUndefined();
  });

  it('computes the next offset', () => {
    expect(nextOffset(0, 20, 20, 45)).toBe(20);
    expect(nextOffset(40, 5, 20, 45)).toBeUndefined();
    expect(nextOffset(0, 20, 20, undefined)).toBe(20);
    expect(nextOffset(0, 7, 20, undefined)).toBeUndefined();
    expect(nextOffset(0, 0, 20, undefined)).toBeUndefined();
  });
});

describe('listRecords', () => {
  let sn: MockSn;
  beforeEach(() => {
    sn = createMockSn();
  });
  afterEach(async () => {
    await sn.close();
  });

  it('returns records, total and nextOffset', async () => {
    let path = '';
    sn.pool
      .intercept({ path: (p) => p.startsWith('/api/now/table/incident'), method: 'GET' })
      .reply((opts) => {
        path = opts.path;
        return {
          statusCode: 200,
          data: { result: [{ number: 'INC0000001' }, { number: 'INC0000002' }] },
          responseOptions: { headers: { ...JSON_HEADERS.headers, 'x-total-count': '5' } },
        };
      });
    const res = await listRecords(sn.client(), 'incident', { query: 'active=true', limit: 2 });
    expect(res).toEqual({
      records: [{ number: 'INC0000001' }, { number: 'INC0000002' }],
      total: 5,
      nextOffset: 2,
    });
    expect(path).toContain('sysparm_query=active%3Dtrue');
    expect(path).toContain('sysparm_exclude_reference_link=true');
  });

  it('rejects an unexpected body shape', async () => {
    sn.pool
      .intercept({ path: (p) => p.startsWith('/api/now/table/incident'), method: 'GET' })
      .reply(200, { result: {} }, JSON_HEADERS);
    await expect(listRecords(sn.client(), 'incident', { limit: 1 })).rejects.toMatchObject({
      code: 'SN_UNAVAILABLE',
    });
    sn.pool
      .intercept({ path: (p) => p.startsWith('/api/now/table/incident'), method: 'GET' })
      .reply(204, '');
    await expect(listRecords(sn.client(), 'incident', { limit: 1 })).rejects.toMatchObject({
      code: 'SN_UNAVAILABLE',
    });
  });

  it('validates the table name before sending', async () => {
    await expect(listRecords(sn.client(), 'Incident', { limit: 1 })).rejects.toThrow(
      ValidationError,
    );
  });
});
