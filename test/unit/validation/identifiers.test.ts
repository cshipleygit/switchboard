import { describe, expect, it } from 'vitest';
import { ValidationError, quote } from '../../../src/validation/errors.js';
import {
  fieldList,
  fieldName,
  freeText,
  instanceAlias,
  recordNumber,
  sysId,
  tableName,
  userName,
} from '../../../src/validation/identifiers.js';

const ch = (code: number) => String.fromCharCode(code);

function rejects(fn: () => unknown, argument: string): ValidationError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(ValidationError);
    const e = err as ValidationError;
    expect(e.code).toBe('VALIDATION_ERROR');
    expect(e.argument).toBe(argument);
    expect(e.message.startsWith(`${argument}: `)).toBe(true);
    return e;
  }
  throw new Error('expected a ValidationError');
}

describe('ValidationError / quote', () => {
  it('defaults to VALIDATION_ERROR and can carry FIELD_FORBIDDEN', () => {
    expect(new ValidationError('a', 'b').code).toBe('VALIDATION_ERROR');
    expect(new ValidationError('a', 'b', 'FIELD_FORBIDDEN').code).toBe('FIELD_FORBIDDEN');
    expect(new ValidationError('a', 'b').name).toBe('ValidationError');
  });

  it('truncates long quotes', () => {
    expect(quote('abc')).toBe('"abc"');
    expect(quote('x'.repeat(100))).toBe(`"${'x'.repeat(80)}…"`);
  });
});

describe('tableName', () => {
  it.each([
    'incident',
    'u_custom',
    'x_acme_app_thing',
    'cmdb_ci_linux_server',
    'a',
    `a${'b'.repeat(79)}`,
  ])('accepts %s', (t) => expect(tableName(t)).toBe(t));

  it.each([
    '',
    'Incident',
    '_incident',
    '1table',
    'inc-ident',
    'inc ident',
    'incident;drop',
    'incident.caller_id',
    '../incident',
    `a${'b'.repeat(80)}`,
    'incident' + ch(0),
  ])('rejects %j', (t) => {
    rejects(() => tableName(t), 'table');
  });

  it('rejects non-strings and names the argument', () => {
    rejects(() => tableName(42, 'target'), 'target');
    rejects(() => tableName(undefined), 'table');
  });
});

describe('fieldName', () => {
  it.each(['short_description', '_private', 'u_field', 'sys_id', `a${'b'.repeat(79)}`])(
    'accepts %s',
    (f) => expect(fieldName(f)).toBe(f),
  );

  it('accepts dot-walk only when allowed, up to 4 segments', () => {
    expect(fieldName('caller_id.manager.department.name', 'f', { dotWalk: true })).toBe(
      'caller_id.manager.department.name',
    );
    rejects(() => fieldName('caller_id.name'), 'field');
    rejects(() => fieldName('a.b.c.d.e', 'f', { dotWalk: true }), 'f');
    rejects(() => fieldName('a..b', 'f', { dotWalk: true }), 'f');
    rejects(() => fieldName('a.', 'f', { dotWalk: true }), 'f');
    rejects(() => fieldName('.a', 'f', { dotWalk: true }), 'f');
  });

  it.each([
    '',
    'Field',
    '1field',
    'field-name',
    'field name',
    'field=1',
    `a${'b'.repeat(80)}`,
    '__proto__',
    'constructor',
    'prototype',
  ])('rejects %j', (f) => {
    rejects(() => fieldName(f), 'field');
  });

  it('rejects reserved names inside dot-walks too', () => {
    rejects(() => fieldName('caller_id.__proto__', 'f', { dotWalk: true }), 'f');
  });
});

describe('fieldList', () => {
  it('validates, allows dot-walk and de-duplicates', () => {
    expect(fieldList(['number', 'caller_id.name', 'number'])).toEqual(['number', 'caller_id.name']);
  });

  it('rejects non-arrays, long lists and bad entries with an indexed argument', () => {
    rejects(() => fieldList('number'), 'fields');
    rejects(() => fieldList(['a', 'b', 'c'], 'fields', 2), 'fields');
    rejects(() => fieldList(['ok', 'Bad']), 'fields[1]');
  });
});

describe('sysId', () => {
  it('accepts 32 lowercase hex characters', () => {
    expect(sysId('0123456789abcdef0123456789abcdef')).toBe('0123456789abcdef0123456789abcdef');
  });

  it.each([
    '',
    '0123456789ABCDEF0123456789ABCDEF',
    '0123456789abcdef0123456789abcde',
    '0123456789abcdef0123456789abcdef0',
    'g123456789abcdef0123456789abcdef',
    'javascript:gs.getUserID()',
  ])('rejects %j', (v) => {
    rejects(() => sysId(v), 'sys_id');
  });
});

describe('recordNumber', () => {
  it.each(['INC0010001', 'CHG0000001', 'RITM0012345', 'PRB1234', 'KB0000001234'])(
    'accepts %s',
    (n) => expect(recordNumber(n)).toBe(n),
  );

  it.each([
    'inc0010001',
    'I0010001',
    'INCIDENTS0010001',
    'INC123',
    'INC0010001^ORactive=true',
    'INC0010001 ',
  ])('rejects %j', (n) => {
    rejects(() => recordNumber(n), 'number');
  });
});

describe('instanceAlias', () => {
  it.each(['dev', 'pdi-2', 'a_b', `a${'b'.repeat(31)}`])('accepts %s', (a) =>
    expect(instanceAlias(a)).toBe(a),
  );
  it.each(['', 'Dev', '1dev', `a${'b'.repeat(32)}`, 'dev.prod'])('rejects %j', (a) => {
    rejects(() => instanceAlias(a), 'instance');
  });
});

describe('userName', () => {
  it.each(['abel.tuter', 'a', 'user@example.com', 'x'.repeat(100), 'Zoë Ünïcode'])(
    'accepts %j',
    (u) => expect(userName(u)).toBe(u),
  );
  it.each([
    '',
    'x'.repeat(101),
    `a${ch(10)}b`,
    `a${ch(9)}b`,
    `a${ch(0)}`,
    `a${ch(0x7f)}`,
    `a${ch(0x85)}`,
  ])('rejects %j', (u) => {
    rejects(() => userName(u), 'user_name');
  });
});

describe('freeText', () => {
  it('allows newlines and tabs, up to 1000 characters', () => {
    expect(freeText(`line 1${ch(10)}line${ch(9)}2`)).toBe(`line 1${ch(10)}line${ch(9)}2`);
    expect(freeText('x'.repeat(1000))).toHaveLength(1000);
    expect(freeText('x'.repeat(5000), 'note', 5000)).toHaveLength(5000);
  });

  it.each(['x'.repeat(1001), `a${ch(13)}b`, `a${ch(0)}b`, `a${ch(27)}[31m`, `a${ch(0x9b)}`])(
    'rejects %j',
    (t) => {
      rejects(() => freeText(t), 'text');
    },
  );
});
