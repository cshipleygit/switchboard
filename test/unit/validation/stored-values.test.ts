/** Stored catalog values (SPEC §10.2 item 6). */
import { describe, expect, it } from 'vitest';
import {
  isStoredScript,
  storedDefaultValue,
  storedQualifierScript,
} from '../../../src/validation/stored-values.js';
import { validateEncodedQuery } from '../../../src/validation/encoded-query.js';

describe('storedQualifierScript', () => {
  it('accepts a javascript: qualifier with line breaks, up to 100,000 characters', () => {
    const s = 'javascript:\n  new MyQual().forUser(current.variables.who);';
    expect(storedQualifierScript(s, 'q')).toEqual({ value: s, script: true });
    expect(storedQualifierScript(`javascript:${'x'.repeat(99_000)}`, 'q').script).toBe(true);
  });

  it('refuses a value without the prefix, an oversized one and control characters', () => {
    expect(() => storedQualifierScript('active=true', 'q')).toThrow(/must start with javascript:/);
    expect(() => storedQualifierScript(`javascript:${'x'.repeat(100_000)}`, 'q')).toThrow(
      /at most/,
    );
    expect(() => storedQualifierScript('javascript:a\u0000b', 'q')).toThrow(/control/);
    expect(() => storedQualifierScript(42, 'q')).toThrow(/string/);
  });
});

describe('storedDefaultValue', () => {
  it('takes literals (10,000) and javascript: expressions (100,000)', () => {
    expect(storedDefaultValue('hello', 'd')).toEqual({ value: 'hello', script: false });
    expect(storedDefaultValue('javascript:gs.getUserID()', 'd').script).toBe(true);
    expect(storedDefaultValue(' JavaScript:gs.getUser().getManagerID()', 'd').script).toBe(true);
    expect(() => storedDefaultValue('x'.repeat(10_001), 'd')).toThrow(/at most 10000/);
    expect(storedDefaultValue(`javascript:${'x'.repeat(20_000)}`, 'd').script).toBe(true);
  });

  it('refuses a script whose prefix is disguised', () => {
    for (const v of [
      'java script:x',
      'javascript%3Ax',
      'java​script:x',
      'ｊａｖａｓｃｒｉｐｔ：x',
    ]) {
      expect(() => storedDefaultValue(v, 'd'), v).toThrow(/plainly/);
    }
    expect(isStoredScript('javascript%3Ax')).toBe(true);
  });

  it('refuses control characters and non-strings, but keeps tabs and line breaks', () => {
    expect(() => storedDefaultValue('a\u0000b', 'd')).toThrow(/control/);
    expect(() => storedDefaultValue('javascript:a\u007fb', 'd')).toThrow(/control/);
    expect(() => storedDefaultValue('a\u0085b', 'd')).toThrow(/control/);
    expect(() => storedDefaultValue(42, 'd')).toThrow(/string/);
    expect(storedDefaultValue('line 1\r\n\tline 2', 'd').script).toBe(false);
  });

  it('leaves the query rule unchanged: the same values are refused in a query', () => {
    expect(() => validateEncodedQuery('sys_id=javascript:gs.getUser().getManagerID()')).toThrow(
      /javascript/,
    );
    expect(() => validateEncodedQuery('nameLIKEjavascript:new MyQual()')).toThrow(/javascript/);
  });
});
