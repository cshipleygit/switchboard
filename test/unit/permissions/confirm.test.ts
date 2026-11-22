import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { registerSecret, unregisterSecret } from '../../../src/logging/redact.js';
import {
  ALWAYS_CONFIRM_TOOLS,
  CONFIRMATION_DESCRIPTION_NOTE,
  CONFIRM_TTL_MS,
  ConfirmationService,
  canonicalJson,
  confirmationRequired,
  formElicitation,
  formatSummary,
  isAcceptingResponse,
  type CallBinding,
} from '../../../src/permissions/confirm.js';
import { SnError } from '../../../src/sn/errors.js';

const KEY = Buffer.alloc(32, 7);
const BINDING: CallBinding = {
  tool: 'table_delete',
  instance: 'dev',
  args: { table: 'incident', sysId: '0123456789abcdef0123456789abcdef' },
};

function service(start = 1_000_000) {
  let now = start;
  const svc = new ConfirmationService({ processKey: KEY, now: () => now });
  return {
    svc,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

function invalidReason(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(SnError);
    expect((err as SnError).code).toBe('CONFIRMATION_INVALID');
    return String((err as SnError).data?.['reason']);
  }
  throw new Error('expected CONFIRMATION_INVALID');
}

describe('confirmationRequired', () => {
  it('always for deletes and the listed tools', () => {
    expect(
      confirmationRequired({ tier: 'write', environment: 'development', alwaysConfirm: true }),
    ).toBe(true);
    expect(ALWAYS_CONFIRM_TOOLS).toEqual([
      'property_set',
      'role_grant',
      'role_revoke',
      'update_set_back_out',
      'update_set_commit',
    ]);
  });

  it('for every non-read call on production only', () => {
    expect(
      confirmationRequired({ tier: 'write', environment: 'production', alwaysConfirm: false }),
    ).toBe(true);
    expect(
      confirmationRequired({ tier: 'read', environment: 'production', alwaysConfirm: false }),
    ).toBe(false);
    expect(
      confirmationRequired({ tier: 'elevated', environment: 'test', alwaysConfirm: false }),
    ).toBe(false);
  });

  it('has a short description note', () => {
    expect(CONFIRMATION_DESCRIPTION_NOTE.length).toBeLessThan(200);
  });
});

describe('canonicalJson', () => {
  it('sorts keys at every level and drops undefined members', () => {
    expect(canonicalJson({ b: 1, a: { d: [true, null, 'x'], c: undefined, b: -2.5 } })).toBe(
      '{"a":{"b":-2.5,"d":[true,null,"x"]},"b":1}',
    );
  });

  it('rejects values that are not JSON', () => {
    expect(() => canonicalJson(Number.NaN)).toThrow('non-finite');
    expect(() => canonicalJson([undefined])).toThrow('unsupported undefined');
    expect(() => canonicalJson(() => 1)).toThrow('unsupported function');
  });
});

describe('formatSummary', () => {
  const base = {
    tool: 'table_update',
    alias: 'dev',
    environment: 'development' as const,
    action: 'Update record',
    target: 'incident INC0010001',
    irreversible: false,
  };

  it('names the instance and environment', () => {
    expect(formatSummary(base)).toBe(
      [
        'Confirm table_update on instance dev (development).',
        'Action: Update record',
        'Target: incident INC0010001',
        'This can be changed back later.',
      ].join('\n'),
    );
  });

  it('says PRODUCTION, lists changes (capped, one line each) and irreversibility', () => {
    const changes = Array.from({ length: 22 }, (_, i) => `field_${i} → value\n${i}`);
    changes[0] = 'x'.repeat(300);
    const text = formatSummary({ ...base, environment: 'production', changes, irreversible: true });
    const lines = text.split('\n');
    expect(lines[0]).toBe('Confirm table_update on PRODUCTION instance dev.');
    expect(lines[3]).toBe('Changes:');
    expect(lines[4]).toBe(`- ${'x'.repeat(200)}…`);
    expect(lines[5]).toBe('- field_1 → value 1');
    expect(lines).toContain('- … and 2 more');
    expect(lines.at(-1)).toBe('This cannot be undone.');
  });

  it('is redacted', () => {
    registerSecret('hunter2-synthetic-secret');
    try {
      expect(
        formatSummary({ ...base, changes: ['note → hunter2-synthetic-secret'] }),
      ).not.toContain('hunter2-synthetic-secret');
    } finally {
      unregisterSecret('hunter2-synthetic-secret');
    }
  });
});

describe('tokens', () => {
  it('match the SPEC layout: base64url(exp || HMAC(processKey, canonicalJSON))', () => {
    const { svc } = service();
    const { token, expiresAt } = svc.issueToken(BINDING);
    expect(expiresAt).toBe(1_000_000 + CONFIRM_TTL_MS);
    const buf = Buffer.from(token, 'base64url');
    expect(buf).toHaveLength(40);
    expect(Number(buf.readBigUInt64BE(0))).toBe(expiresAt);
    const mac = createHmac('sha256', KEY)
      .update(
        canonicalJson({
          tool: 'table_delete',
          instance: 'dev',
          args: BINDING.args,
          exp: expiresAt,
        }),
      )
      .digest();
    expect(buf.subarray(8).equals(mac)).toBe(true);
  });

  it('redeem once, then never again', () => {
    const { svc } = service();
    const { token } = svc.issueToken(BINDING);
    expect(() => svc.redeemToken(token, BINDING)).not.toThrow();
    expect(svc.spentCount).toBe(1);
    expect(invalidReason(() => svc.redeemToken(token, BINDING))).toBe('used');
  });

  it('ignore confirmToken and instance inside args, and key order', () => {
    const { svc } = service();
    const { token } = svc.issueToken(BINDING);
    const retried: CallBinding = {
      ...BINDING,
      args: {
        sysId: BINDING.args['sysId'],
        instance: 'dev',
        table: 'incident',
        confirmToken: token,
      },
    };
    expect(() => svc.redeemToken(token, retried)).not.toThrow();
  });

  it('are bound to the tool, the instance and every argument', () => {
    const { svc } = service();
    const { token } = svc.issueToken(BINDING);
    expect(invalidReason(() => svc.redeemToken(token, { ...BINDING, tool: 'table_update' }))).toBe(
      'mismatch',
    );
    expect(invalidReason(() => svc.redeemToken(token, { ...BINDING, instance: 'prod' }))).toBe(
      'mismatch',
    );
    expect(
      invalidReason(() =>
        svc.redeemToken(token, { ...BINDING, args: { ...BINDING.args, table: 'problem' } }),
      ),
    ).toBe('mismatch');
    // Still unused: the right call works.
    expect(() => svc.redeemToken(token, BINDING)).not.toThrow();
  });

  it('expire after 5 minutes', () => {
    const { svc, advance } = service();
    const { token } = svc.issueToken(BINDING);
    advance(CONFIRM_TTL_MS);
    expect(invalidReason(() => svc.redeemToken(token, BINDING))).toBe('expired');
  });

  it('reject malformed and tampered tokens', () => {
    const { svc } = service();
    expect(invalidReason(() => svc.redeemToken('not base64!', BINDING))).toBe('malformed');
    expect(invalidReason(() => svc.redeemToken('AAAA', BINDING))).toBe('malformed');
    const { token } = svc.issueToken(BINDING);
    const buf = Buffer.from(token, 'base64url');
    buf.writeBigUInt64BE(BigInt(9_999_999_999_999), 0); // push the expiry out
    expect(invalidReason(() => svc.redeemToken(buf.toString('base64url'), BINDING))).toBe(
      'mismatch',
    );
  });

  it('differ for the same call in the same millisecond', () => {
    const { svc } = service();
    const a = svc.issueToken(BINDING);
    const b = svc.issueToken(BINDING);
    expect(b.token).not.toBe(a.token);
    expect(b.expiresAt).toBe(a.expiresAt + 1);
    svc.redeemToken(a.token, BINDING);
    expect(() => svc.redeemToken(b.token, BINDING)).not.toThrow();
  });

  it('do not verify under another process key', () => {
    const { token } = service().svc.issueToken(BINDING);
    const other = new ConfirmationService({
      processKey: Buffer.alloc(32, 8),
      now: () => 1_000_000,
    });
    expect(invalidReason(() => other.redeemToken(token, BINDING))).toBe('mismatch');
  });

  it('forget spent tokens once they expire', () => {
    const { svc, advance } = service();
    const { token } = svc.issueToken(BINDING);
    svc.redeemToken(token, BINDING);
    advance(CONFIRM_TTL_MS);
    svc.issueToken(BINDING);
    expect(svc.spentCount).toBe(0);
  });

  it('need a 32-byte key; a random one by default', () => {
    expect(() => new ConfirmationService({ processKey: Buffer.alloc(16) })).toThrow('32 bytes');
    const a = new ConfirmationService().issueToken(BINDING).token;
    const b = new ConfirmationService().issueToken(BINDING).token;
    expect(a).not.toBe(b);
  });

  it('carry a hint to start over', () => {
    const { svc } = service();
    try {
      svc.redeemToken('AAAA', BINDING);
    } catch (err) {
      expect((err as SnError).hint).toBe(
        'Call the tool again without confirmToken to get a new confirmation.',
      );
      expect((err as SnError).message).toBe('The confirmToken is not a valid confirmation.');
    }
  });
});

describe('check()', () => {
  const SUMMARY = 'Confirm table_delete on instance dev (development).';

  it('without elicitation: returns confirmation_required, then proceeds with the token', () => {
    const { svc } = service();
    const first = svc.check({ ...BINDING, summary: SUMMARY, clientSupportsElicitation: false });
    expect(first.kind).toBe('token_required');
    if (first.kind !== 'token_required') return;
    expect(first.result).toMatchObject({ status: 'confirmation_required', summary: SUMMARY });
    expect(first.result.expiresAt).toBe(new Date(1_000_000 + CONFIRM_TTL_MS).toISOString());
    const second = svc.check({
      ...BINDING,
      args: { ...BINDING.args, confirmToken: first.result.confirmToken },
      summary: SUMMARY,
      clientSupportsElicitation: false,
    });
    expect(second).toEqual({ kind: 'proceed', via: 'token' });
  });

  it('a non-string confirmToken is malformed', () => {
    const { svc } = service();
    expect(
      invalidReason(() =>
        svc.check({
          ...BINDING,
          args: { ...BINDING.args, confirmToken: 5 },
          summary: SUMMARY,
          clientSupportsElicitation: true,
        }),
      ),
    ).toBe('malformed');
  });

  it('with elicitation: asks with a form, proceeds only on accept + confirm=true', () => {
    const { svc } = service();
    const ask = svc.check({ ...BINDING, summary: SUMMARY, clientSupportsElicitation: true });
    expect(ask.kind).toBe('elicit');
    if (ask.kind !== 'elicit') return;
    expect(ask.inputKey).toBe('confirm');
    expect(ask.request).toEqual(formElicitation(SUMMARY));
    expect(ask.request.requestedSchema.required).toEqual(['confirm']);

    const yes = svc.check({
      ...BINDING,
      summary: SUMMARY,
      clientSupportsElicitation: true,
      retry: {
        requestState: ask.requestState,
        response: { action: 'accept', content: { confirm: true } },
      },
    });
    expect(yes).toEqual({ kind: 'proceed', via: 'elicitation' });

    // The state is single use.
    expect(
      invalidReason(() =>
        svc.check({
          ...BINDING,
          summary: SUMMARY,
          clientSupportsElicitation: true,
          retry: {
            requestState: ask.requestState,
            response: { action: 'accept', content: { confirm: true } },
          },
        }),
      ),
    ).toBe('used');
  });

  it('with elicitation: anything but an accepting response is declined', () => {
    const { svc } = service();
    for (const response of [
      { action: 'decline' },
      { action: 'cancel' },
      { action: 'accept', content: { confirm: false } },
      { action: 'accept' },
      null,
    ]) {
      const ask = svc.check({ ...BINDING, summary: SUMMARY, clientSupportsElicitation: true });
      if (ask.kind !== 'elicit') throw new Error('expected elicit');
      expect(
        svc.check({
          ...BINDING,
          summary: SUMMARY,
          clientSupportsElicitation: true,
          retry: { requestState: ask.requestState, response },
        }),
      ).toEqual({ kind: 'declined', result: { status: 'declined', summary: SUMMARY } });
    }
  });

  it('a request state is never accepted as a confirmToken, nor the reverse', () => {
    const { svc } = service();
    const ask = svc.check({ ...BINDING, summary: SUMMARY, clientSupportsElicitation: true });
    if (ask.kind !== 'elicit') throw new Error('expected elicit');
    expect(invalidReason(() => svc.redeemToken(ask.requestState, BINDING))).toBe('mismatch');

    const { token } = svc.issueToken(BINDING);
    expect(
      invalidReason(() =>
        svc.check({
          ...BINDING,
          summary: SUMMARY,
          clientSupportsElicitation: true,
          retry: {
            requestState: token,
            response: { action: 'accept', content: { confirm: true } },
          },
        }),
      ),
    ).toBe('mismatch');
  });

  it('a request state is bound to the arguments', () => {
    const { svc } = service();
    const ask = svc.check({ ...BINDING, summary: SUMMARY, clientSupportsElicitation: true });
    if (ask.kind !== 'elicit') throw new Error('expected elicit');
    const reason = invalidReason(() =>
      svc.check({
        ...BINDING,
        args: { ...BINDING.args, table: 'problem' },
        summary: SUMMARY,
        clientSupportsElicitation: true,
        retry: {
          requestState: ask.requestState,
          response: { action: 'accept', content: { confirm: true } },
        },
      }),
    );
    expect(reason).toBe('mismatch');
  });

  it('isAcceptingResponse is strict', () => {
    expect(isAcceptingResponse({ action: 'accept', content: { confirm: true } })).toBe(true);
    expect(isAcceptingResponse({ action: 'accept', content: { confirm: 'true' } })).toBe(false);
    expect(isAcceptingResponse({ action: 'accept', content: null })).toBe(false);
    expect(isAcceptingResponse('accept')).toBe(false);
  });
});
