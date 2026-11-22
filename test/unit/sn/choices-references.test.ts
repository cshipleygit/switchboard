import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ChoiceCache } from '../../../src/sn/choices.js';
import { SnError } from '../../../src/sn/errors.js';
import { resolveReference } from '../../../src/sn/references.js';
import { ValidationError } from '../../../src/validation/errors.js';
import { JSON_HEADERS, createMockSn, type MockSn } from '../../helpers/mock-sn.js';

const A = '0123456789abcdef0123456789abcdef';
const B = 'fedcba9876543210fedcba9876543210';

let sn: MockSn;
beforeEach(() => {
  sn = createMockSn();
});
afterEach(async () => {
  await sn.close();
});

function decodedQuery(path: string): string {
  return new URL(`https://x${path}`).searchParams.get('sysparm_query') ?? '';
}

describe('ChoiceCache', () => {
  const CHOICES = [
    { label: 'New', value: '1' },
    { label: 'In Progress', value: '2' },
    { label: 'Resolved', value: '6' },
    { label: 'Resolved (dup)', value: '6' },
    { label: 7, value: '9' },
  ];

  function interceptChoices(times = 1, status = 200) {
    const queries: string[] = [];
    sn.pool
      .intercept({ path: (p) => p.startsWith('/api/now/table/sys_choice'), method: 'GET' })
      .reply((opts) => {
        queries.push(decodedQuery(opts.path));
        const data: object = status === 200 ? { result: CHOICES } : {};
        return { statusCode: status, data, responseOptions: JSON_HEADERS };
      })
      .times(times);
    return queries;
  }

  it('reads active choices in sequence order and drops duplicates and bad rows', async () => {
    const queries = interceptChoices();
    const cache = new ChoiceCache(sn.client());
    expect(await cache.choices('incident', 'state')).toEqual([
      { label: 'New', value: '1' },
      { label: 'In Progress', value: '2' },
      { label: 'Resolved', value: '6' },
    ]);
    expect(queries).toEqual(['name=incident^element=state^inactive=false^ORDERBYsequence']);
  });

  it('resolves labels case-insensitively and exact values', async () => {
    interceptChoices();
    const cache = new ChoiceCache(sn.client());
    expect(await cache.resolve('incident', 'state', ' resolved ')).toBe('6');
    expect(await cache.resolve('incident', 'state', '2')).toBe('2');
  });

  it('reports CHOICE_UNKNOWN with the valid labels', async () => {
    interceptChoices();
    const cache = new ChoiceCache(sn.client());
    try {
      await cache.resolve('incident', 'state', 'Closed');
      throw new Error('expected a throw');
    } catch (err) {
      const e = err as SnError;
      expect(e.code).toBe('CHOICE_UNKNOWN');
      expect(e.hint).toBe('Valid labels: New, In Progress, Resolved');
      expect(e.toPayload()['validLabels']).toEqual(['New', 'In Progress', 'Resolved']);
    }
  });

  it('caches for the TTL, shares concurrent fetches, and refetches after expiry', async () => {
    const queries = interceptChoices(2);
    let now = 1000;
    const cache = new ChoiceCache(sn.client(), { ttlMs: 100, now: () => now });
    await Promise.all([cache.choices('incident', 'state'), cache.choices('incident', 'state')]);
    await cache.choices('incident', 'state');
    expect(queries).toHaveLength(1);
    now = 1200;
    await cache.choices('incident', 'state');
    expect(queries).toHaveLength(2);
  });

  it('does not cache failures', async () => {
    interceptChoices(1, 403);
    interceptChoices(1);
    const cache = new ChoiceCache(sn.client());
    await expect(cache.choices('incident', 'state')).rejects.toMatchObject({
      code: 'SN_FORBIDDEN',
    });
    await expect(cache.choices('incident', 'state')).resolves.toHaveLength(3);
  });

  it('validates table and field names', () => {
    const cache = new ChoiceCache(sn.client());
    expect(() => cache.choices('Incident', 'state')).toThrow(ValidationError);
    expect(() => cache.choices('incident', 'state^ORx')).toThrow(ValidationError);
  });
});

describe('resolveReference', () => {
  const target = { table: 'sys_user', matchFields: ['user_name', 'email'], displayField: 'name' };

  function interceptUsers(result: unknown[]) {
    const queries: string[] = [];
    sn.pool
      .intercept({ path: (p) => p.startsWith('/api/now/table/sys_user'), method: 'GET' })
      .reply((opts) => {
        queries.push(decodedQuery(opts.path));
        return { statusCode: 200, data: { result }, responseOptions: JSON_HEADERS };
      });
    return queries;
  }

  it('passes a sys_id through without a lookup', async () => {
    await expect(resolveReference(sn.client(), target, A, 'caller')).resolves.toEqual({ sysId: A });
  });

  it('looks up a human value by exact match on each field', async () => {
    const queries = interceptUsers([{ sys_id: A, name: 'Synthetic User' }]);
    await expect(resolveReference(sn.client(), target, ' syn.user ', 'caller')).resolves.toEqual({
      sysId: A,
      display: 'Synthetic User',
    });
    expect(queries).toEqual(['user_name=syn.user^ORemail=syn.user']);
  });

  it('defaults the display field to the first match field', async () => {
    interceptUsers([{ sys_id: A, user_name: 'syn.user' }]);
    await expect(
      resolveReference(
        sn.client(),
        { table: 'sys_user', matchFields: ['user_name'] },
        'syn.user',
        'caller',
      ),
    ).resolves.toEqual({
      sysId: A,
      display: 'syn.user',
    });
  });

  it('reports REFERENCE_NOT_FOUND', async () => {
    interceptUsers([{ sys_id: 'not-a-sys-id' }]);
    await expect(resolveReference(sn.client(), target, 'nobody', 'caller')).rejects.toMatchObject({
      code: 'REFERENCE_NOT_FOUND',
    });
  });

  it('reports REFERENCE_AMBIGUOUS with up to five candidates', async () => {
    const many = Array.from({ length: 6 }, (_, i) => ({
      sys_id: i % 2 === 0 ? A : B,
      name: `User ${i}`,
    }));
    interceptUsers(many);
    try {
      await resolveReference(sn.client(), target, 'smith', 'caller');
      throw new Error('expected a throw');
    } catch (err) {
      const e = err as SnError;
      expect(e.code).toBe('REFERENCE_AMBIGUOUS');
      expect(e.toPayload()['candidates']).toHaveLength(5);
    }
  });

  it('refuses values that would change the query, and empty values', async () => {
    await expect(
      resolveReference(sn.client(), target, 'a^ORactive=true', 'caller'),
    ).rejects.toThrow(ValidationError);
    await expect(resolveReference(sn.client(), target, '   ', 'caller')).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });
    await expect(
      resolveReference(sn.client(), { table: 'sys_user', matchFields: [] }, 'x', 'caller'),
    ).rejects.toThrow(/matchFields/);
  });
});
