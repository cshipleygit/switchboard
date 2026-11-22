import { afterEach, describe, expect, it } from 'vitest';
import { REDACTED, clearKnownSecrets, registerSecret } from '../../../src/logging/redact.js';
import {
  SnError,
  extractSnError,
  mapHttpError,
  type EndpointKind,
} from '../../../src/sn/errors.js';

afterEach(() => clearKnownSecrets());

const ctx = (
  status: number,
  body: unknown = undefined,
  kind: EndpointKind = 'collection',
  perUser = false,
) => mapHttpError({ status, body, kind, perUser, alias: 'dev' });

describe('extractSnError', () => {
  it('reads and redacts error.message and error.detail', () => {
    registerSecret('synthetic-secret-Kp21');
    expect(
      extractSnError({
        error: { message: 'Bad thing', detail: 'value synthetic-secret-Kp21 rejected' },
        status: 'failure',
      }),
    ).toEqual({ message: 'Bad thing', detail: `value ${REDACTED} rejected` });
  });

  it('caps long text', () => {
    expect(extractSnError({ error: { message: 'x'.repeat(2000) } })?.message).toHaveLength(1001);
  });

  it.each([
    null,
    'text',
    {},
    { error: null },
    { error: 'x' },
    { error: {} },
    { error: { message: '', detail: 5 } },
  ])('returns undefined for %j', (body) => {
    expect(extractSnError(body)).toBeUndefined();
  });

  it('keeps only the fields that are present', () => {
    expect(extractSnError({ error: { detail: 'd' } })).toEqual({ detail: 'd' });
  });
});

describe('mapHttpError', () => {
  it.each([
    [400, 'collection', 'SN_BAD_REQUEST'],
    [403, 'collection', 'SN_FORBIDDEN'],
    [404, 'record', 'NOT_FOUND'],
    [404, 'collection', 'SN_BAD_REQUEST'],
    [404, 'plugin', 'SN_API_UNAVAILABLE'],
    [409, 'collection', 'SN_CONFLICT'],
    [429, 'collection', 'SN_RATE_LIMITED'],
    [500, 'collection', 'SN_SERVER_ERROR'],
    [503, 'collection', 'SN_SERVER_ERROR'],
    [418, 'collection', 'SN_BAD_REQUEST'],
  ] as const)('maps %i on a %s endpoint to %s', (status, kind, code) => {
    const e = ctx(status, undefined, kind);
    expect(e.code).toBe(code);
    expect(e.httpStatus).toBe(status);
  });

  it('recognises an inactive plugin API from the 400 message', () => {
    const e = ctx(400, { error: { message: 'Requested URI does not represent any resource' } });
    expect(e.code).toBe('SN_API_UNAVAILABLE');
    expect(e.hint).toMatch(/plugin/);
  });

  it('maps 401 by identity mode', () => {
    expect(ctx(401).code).toBe('AUTH_FAILED');
    expect(ctx(401).hint).toMatch(/does not retry/);
    const perUser = ctx(401, undefined, 'collection', true);
    expect(perUser.code).toBe('AUTH_REQUIRED');
    expect(perUser.hint).toBe('Run: switchboard login dev');
  });

  it('carries the ServiceNow error detail', () => {
    expect(ctx(400, { error: { message: 'Invalid table' } }).snError).toEqual({
      message: 'Invalid table',
    });
  });
});

describe('SnError', () => {
  it('redacts the message and hint, and builds the tool payload', () => {
    registerSecret('synthetic-secret-Zt88');
    const e = new SnError('REFERENCE_AMBIGUOUS', 'saw synthetic-secret-Zt88', {
      httpStatus: 200,
      snError: { message: 'm' },
      hint: 'try synthetic-secret-Zt88',
      data: { candidates: [] },
      cause: new Error('inner'),
    });
    expect(e.toPayload()).toEqual({
      code: 'REFERENCE_AMBIGUOUS',
      message: `saw ${REDACTED}`,
      httpStatus: 200,
      snError: { message: 'm' },
      hint: `try ${REDACTED}`,
      candidates: [],
    });
    expect(e.cause).toBeInstanceOf(Error);
    expect(new SnError('NOT_FOUND', 'x').toPayload()).toEqual({ code: 'NOT_FOUND', message: 'x' });
  });
});
