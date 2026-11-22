import { describe, expect, it } from 'vitest';
import { ValidationError } from '../../../src/validation/errors.js';
import {
  MAX_SCRIPT_VALUE_CHARS,
  MAX_TEXT_VALUE_CHARS,
  assertWritableFields,
  validateFieldMap,
} from '../../../src/validation/fields.js';

function error(fn: () => unknown): ValidationError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(ValidationError);
    return err as ValidationError;
  }
  throw new Error('expected a ValidationError');
}

describe('validateFieldMap', () => {
  it('returns a copy of a valid map', () => {
    const input = { short_description: 'Synthetic', priority: 2, active: true, assigned_to: null };
    const out = validateFieldMap(input);
    expect(out).toEqual(input);
    expect(out).not.toBe(input);
  });

  it('accepts null-prototype objects', () => {
    const input = Object.assign(Object.create(null) as Record<string, unknown>, { a: 'x' });
    expect(validateFieldMap(input)).toEqual({ a: 'x' });
  });

  it.each([
    ['null', null],
    ['an array', [['a', 1]]],
    ['a string', 'a=1'],
    ['a class instance', new Date()],
    ['a Map', new Map([['a', 1]])],
  ])('rejects %s', (_n, input) => {
    expect(error(() => validateFieldMap(input)).argument).toBe('fields');
  });

  it('rejects an empty map and too many keys', () => {
    expect(error(() => validateFieldMap({})).message).toContain('at least one');
    const many = Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`f${i}`, i]));
    expect(error(() => validateFieldMap(many)).message).toContain('at most 100');
    expect(
      error(() => validateFieldMap({ a: 1, b: 2 }, 'fields', { maxKeys: 1 })).message,
    ).toContain('at most 1');
  });

  it.each(['Bad', 'caller_id.name', 'a b', '__proto__', ''])('rejects the key %j', (key) => {
    const input = JSON.parse(`{${JSON.stringify(key)}: 1}`) as unknown;
    expect(error(() => validateFieldMap(input)).argument).toBe(`fields.${key}`);
  });

  it('caps string lengths, with a larger cap for script fields', () => {
    const long = 'x'.repeat(MAX_TEXT_VALUE_CHARS + 1);
    expect(error(() => validateFieldMap({ description: long })).argument).toBe(
      'fields.description',
    );
    expect(
      validateFieldMap({ script: long }, 'fields', { scriptFields: new Set(['script']) }),
    ).toEqual({ script: long });
    const tooLong = 'x'.repeat(MAX_SCRIPT_VALUE_CHARS + 1);
    expect(
      error(() =>
        validateFieldMap({ script: tooLong }, 'fields', { scriptFields: new Set(['script']) }),
      ).argument,
    ).toBe('fields.script');
  });

  it.each([
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['an object', { value: 1 }],
    ['an array', [1]],
    ['undefined', undefined],
    ['a bigint', 1n],
  ])('rejects %s as a value', (_n, v) => {
    expect(error(() => validateFieldMap({ a: v })).argument).toBe('fields.a');
  });
});

describe('assertWritableFields', () => {
  it('allows ordinary fields', () => {
    expect(() => assertWritableFields({ short_description: 'x', u_custom: 1 })).not.toThrow();
  });

  it.each([
    'sys_id',
    'sys_created_on',
    'sys_created_by',
    'sys_updated_on',
    'sys_updated_by',
    'sys_mod_count',
    'sys_class_name',
    'sys_domain',
    'sys_domain_path',
    'sys_scope',
    'sys_package',
    'sys_anything_else',
  ])('refuses %s with FIELD_FORBIDDEN', (key) => {
    const e = error(() => assertWritableFields({ [key]: 'x' }));
    expect(e.code).toBe('FIELD_FORBIDDEN');
    expect(e.argument).toBe(`fields.${key}`);
  });

  it('allows sys_scope and sys_package only when asked, and never sys_class_name', () => {
    expect(() =>
      assertWritableFields({ sys_scope: 'x', sys_package: 'y' }, 'fields', {
        allowScopeFields: true,
      }),
    ).not.toThrow();
    expect(
      error(() =>
        assertWritableFields({ sys_class_name: 'x' }, 'fields', { allowScopeFields: true }),
      ).code,
    ).toBe('FIELD_FORBIDDEN');
  });

  it('refuses password fields', () => {
    const e = error(() =>
      assertWritableFields({ user_password: 'x' }, 'fields', { passwordFields: ['user_password'] }),
    );
    expect(e.code).toBe('FIELD_FORBIDDEN');
    expect(e.message).toContain('password');
  });
});
