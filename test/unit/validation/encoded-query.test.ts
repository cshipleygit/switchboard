import { describe, expect, it } from 'vitest';
import {
  MAX_QUERY_CHARS,
  OPERATORS,
  condition,
  containsScript,
  freeTextQueryValue,
  isAllowedScriptValue,
  joinAnd,
  normaliseForScriptCheck,
  validateEncodedQuery,
} from '../../../src/validation/encoded-query.js';
import { ValidationError } from '../../../src/validation/errors.js';

const ch = (code: number) => String.fromCharCode(code);
const SYS_ID = '0123456789abcdef0123456789abcdef';

function rejects(query: unknown, pattern?: RegExp): ValidationError {
  try {
    validateEncodedQuery(query);
  } catch (err) {
    expect(err).toBeInstanceOf(ValidationError);
    const e = err as ValidationError;
    expect(e.code).toBe('VALIDATION_ERROR');
    expect(e.argument).toBe('query');
    if (pattern !== undefined) expect(e.message).toMatch(pattern);
    return e;
  }
  throw new Error(`expected ${JSON.stringify(query)} to be rejected`);
}

describe('validateEncodedQuery: accepted queries', () => {
  it('accepts the empty query', () => {
    expect(validateEncodedQuery('')).toEqual({ query: '', tokens: [] });
  });

  it('tokenises conditions, OR, NQ, ORDERBY, ORDERBYDESC, GROUPBY and EQ', () => {
    const q =
      'active=true^priority<=2^ORpriority=3^NQstateIN1,2^caller_id.nameSTARTSWITHAbel^GROUPBYstate^ORDERBYnumber^ORDERBYDESCsys_created_on^EQ';
    expect(validateEncodedQuery(q).tokens).toEqual([
      { kind: 'condition', join: 'and', field: 'active', operator: '=', value: 'true' },
      { kind: 'condition', join: 'and', field: 'priority', operator: '<=', value: '2' },
      { kind: 'condition', join: 'or', field: 'priority', operator: '=', value: '3' },
      { kind: 'condition', join: 'nq', field: 'state', operator: 'IN', value: '1,2' },
      {
        kind: 'condition',
        join: 'and',
        field: 'caller_id.name',
        operator: 'STARTSWITH',
        value: 'Abel',
      },
      { kind: 'groupby', field: 'state' },
      { kind: 'orderby', field: 'number', descending: false },
      { kind: 'orderby', field: 'sys_created_on', descending: true },
      { kind: 'eq' },
    ]);
  });

  it('matches operators longest first', () => {
    const op = (q: string) => (validateEncodedQuery(q).tokens[0] as { operator: string }).operator;
    expect(op('a>=1')).toBe('>=');
    expect(op('a>1')).toBe('>');
    expect(op('a!=1')).toBe('!=');
    expect(op('a<1')).toBe('<');
    expect(op('aNOT LIKEx')).toBe('NOT LIKE');
    expect(op('aNOT INx')).toBe('NOT IN');
    expect(op('aNOTONToday@javascript:gs.beginningOfToday()@javascript:gs.endOfToday()')).toBe(
      'NOTON',
    );
    expect(op('aINSTANCEOFcmdb_ci')).toBe('INSTANCEOF');
    expect(op('aGT_OR_EQUALS_FIELDb')).toBe('GT_OR_EQUALS_FIELD');
    expect(op('aRELATIVEGE@hour@ago@3')).toBe('RELATIVEGE');
  });

  it('accepts every operator in the allow-list', () => {
    const value = (o: string): string => {
      if (['ISEMPTY', 'ISNOTEMPTY', 'ANYTHING', 'EMPTYSTRING', 'VALCHANGES'].includes(o)) return '';
      if (
        [
          'SAMEAS',
          'NSAMEAS',
          'GT_FIELD',
          'LT_FIELD',
          'GT_OR_EQUALS_FIELD',
          'LT_OR_EQUALS_FIELD',
        ].includes(o)
      ) {
        return 'other_field';
      }
      if (o === 'DYNAMIC') return SYS_ID;
      return 'x';
    };
    for (const o of OPERATORS) {
      const t = validateEncodedQuery(`field${o}${value(o)}`).tokens[0];
      expect(t).toMatchObject({ kind: 'condition', field: 'field', operator: o });
    }
  });

  it('accepts values with spaces, @, commas and empty values', () => {
    expect(validateEncodedQuery('short_descriptionLIKEemail is down').tokens).toHaveLength(1);
    expect(validateEncodedQuery('emailLIKEuser@example.com').tokens).toHaveLength(1);
    expect(validateEncodedQuery('assigned_to=').tokens[0]).toMatchObject({ value: '' });
  });

  it.each([
    'sys_created_on>=javascript:gs.beginningOfToday()',
    'sys_created_on<javascript:gs.endOfLastQuarter()',
    'sys_created_on>javascript:gs.daysAgo(7)',
    'sys_created_on>javascript:gs.daysAgoStart(-30)',
    'sys_updated_on<javascript:gs.hoursAgoEnd(9999)',
    'sys_created_on>javascript:gs.yearsAgo(1)',
    'assigned_to=javascript:gs.getUserID()',
    'opened_by=javascript:gs.getUserID()^ORassigned_to=javascript:gs.getUserID()',
    'sys_created_onONToday@javascript:gs.beginningOfToday()@javascript:gs.endOfToday()',
    'sys_created_onBETWEENjavascript:gs.daysAgoStart(3)@javascript:gs.daysAgoEnd(0)',
  ])('accepts the allow-listed helper in %s', (q) => {
    expect(validateEncodedQuery(q).query).toBe(q);
  });
});

describe('validateEncodedQuery: structural rejections', () => {
  it.each([
    [42, /must be a string/],
    ['x'.repeat(MAX_QUERY_CHARS + 1), /at most 4000/],
    [`active=true${ch(10)}`, /control characters/],
    [`active=true${ch(13)}`, /control characters/],
    [`active=true${ch(0)}`, /control characters/],
    [`active=true${ch(9)}`, /control characters/],
    [`active=true${ch(0x2028)}`, /line breaks/],
    [`active=true${ch(0x2029)}`, /line breaks/],
    ['active=true^', /empty/],
    ['^active=true', /empty/],
    ['active=true^^priority=1', /empty/],
    ['EQ^active=true', /EQ must be the last/],
    ['ORactive=true', /cannot start/],
    ['NQactive=true', /cannot start/],
    ['ORDERBYnumber^ORactive=true', /must follow a condition/],
    ['Active=true', /must start with a field name/],
    ['=true', /must start with a field name/],
    ['active', /no allowed operator/],
    ['activeCONTAINStrue', /no allowed operator/],
    ['activeRLQUERYsys_user', /no allowed operator/],
    ['active =true', /no allowed operator/],
    ['caller_id.=x', /no allowed operator/],
    ['a.b.c.d.e=x', /at most 4 segments/],
    ['__proto__=x', /reserved/],
    ['ORDERBYNumber', /field name/],
    ['ORDERBYDESC', /field name/],
    ['GROUPBYa b', /field name/],
    ['activeISEMPTYx', /takes no value/],
    ['activeANYTHINGx', /takes no value/],
    ['aSAMEASB', /field name/],
    ['aDYNAMICnot-a-sys-id', /DYNAMIC needs/],
  ])('rejects %j', (q, pattern) => {
    rejects(q, pattern);
  });

  it('names and quotes the offending segment (truncated)', () => {
    const e = rejects(`active=true^${'x'.repeat(200)}`);
    expect(e.message).toMatch(/^query: segment 2 "x{80}…": /);
  });

  it('names a custom argument', () => {
    expect(() => validateEncodedQuery('bad', 'filter')).toThrow(/^filter: /);
  });
});

describe('validateEncodedQuery: javascript: bypass attempts', () => {
  const blocked = [
    'assigned_to=javascript:gs.getUser()',
    'sys_id=javascript:new GlideRecord("sys_user").query()',
    'nameLIKEjavascript:gs.log(1)',
    'name=JavaScript:gs.getUserID()',
    'name=JAVASCRIPT:gs.getUserID()',
    'name=javascript:gs.getUserID() ',
    'name= javascript:gs.getUserID()',
    'name=java script:alert(1)',
    'name=javascript :alert(1)',
    'name=javascript%3Aalert(1)',
    'name=%6Aavascript:alert(1)',
    'name=%256Aavascript:alert(1)',
    'name=%25256Aavascript:alert(1)',
    `name=java${ch(0x200b)}script:alert(1)`,
    `name=java${ch(0xfeff)}script:alert(1)`,
    `name=java${ch(0x00ad)}script:alert(1)`,
    `name=ｊａｖａｓｃｒｉｐｔ：alert(1)`,
    'name=java%00script:alert(1)',
    'name=java%09script:alert(1)',
    'name=java%0Ascript:alert(1)',
    'sys_created_onON@javascript:gs.getUserID()@javascript:gs.eval(1)',
    'sys_created_onONToday@javascript:gs.beginningOfToday()@javascript:evil()',
    'sys_created_onBETWEENjavascript:gs.daysAgo(1)@javascript:gs.daysAgo(1);x()',
    'sys_idINjavascript:gs.getUserID(),abc',
    'name=javascript:gs.daysAgo(12345)',
    'name=javascript:gs.daysAgo(1.5)',
    'name=javascript:gs.daysAgo()',
    'name=javascript:gs.beginningOfToday(1)',
    'name=javascript:gs.getUserID();gs.log(1)',
    'name=javascript:gs.getUserID()//',
    'name=javascript:gs.getuserid()',
    'name=javascript:gs.getUserID()javascript:gs.getUserID()',
    'name=xjavascript:gs.getUserID()',
    'active=true^ORDERBYnumber^name=javascript:x',
  ];

  it.each(blocked)('rejects %j', (q) => {
    rejects(q, /javascript: is not allowed/);
  });

  it('rejects javascript: in a field-name position', () => {
    rejects('javascript:x=1');
    rejects('ORDERBYjavascript:x');
  });

  it('treats @ as a separator, so a marker split by it is not a script', () => {
    expect(validateEncodedQuery('name=java@script:alert(1)').tokens).toHaveLength(1);
  });
});

describe('script helpers', () => {
  it('normalises encodings, width, invisible characters and case', () => {
    expect(normaliseForScriptCheck('JaVa%2573cript%3A')).toBe('javascript:');
    expect(normaliseForScriptCheck('%zz%4')).toBe('%zz%4');
    expect(normaliseForScriptCheck(`a${ch(0x200b)} b${ch(0)}`)).toBe('ab');
  });

  it('detects and allow-lists exactly', () => {
    expect(containsScript('plain text')).toBe(false);
    expect(containsScript('javascript:')).toBe(true);
    expect(isAllowedScriptValue('javascript:gs.getUserID()')).toBe(true);
    expect(isAllowedScriptValue('javascript:gs.monthsAgoEnd(-12)')).toBe(true);
    expect(isAllowedScriptValue('javascript:gs.endOfNextYear()')).toBe(false);
  });
});

describe('free text in queries', () => {
  it('accepts ordinary text', () => {
    expect(freeTextQueryValue('email is down @ 9am, again')).toBe('email is down @ 9am, again');
  });

  it.each([
    ['a caret', 'a^ORactive=false', /must not contain \^/],
    ['a newline', `a${ch(10)}b`, /line breaks/],
    ['a tab', `a${ch(9)}b`, /line breaks/],
    ['a line separator', `a${ch(0x2028)}b`, /line breaks/],
    ['javascript:', 'see javascript:gs.getUserID()', /javascript:/],
    ['encoded javascript:', 'javascript%3Ax', /javascript:/],
    ['control characters', `a${ch(0)}`, /control characters/],
    ['too much text', 'x'.repeat(1001), /at most 1000/],
    ['a non-string', 7, /must be a string/],
  ])('rejects %s', (_n, value, pattern) => {
    expect(() => freeTextQueryValue(value, 'q')).toThrow(pattern);
  });

  it('builds conditions', () => {
    expect(condition('short_description', 'LIKE', 'printer jam')).toBe(
      'short_descriptionLIKEprinter jam',
    );
    expect(condition('assigned_to', 'ISEMPTY', 'ignored')).toBe('assigned_toISEMPTY');
    expect(() => condition('short_description', 'LIKE', 'a^ORb')).toThrow(ValidationError);
    expect(() => condition('Bad', 'LIKE', 'x', 'search')).toThrow(/^search: /);
  });

  it('joins with ^ and skips empty parts', () => {
    expect(joinAnd('active=true', '', 'priority=1')).toBe('active=true^priority=1');
    expect(joinAnd()).toBe('');
  });
});
