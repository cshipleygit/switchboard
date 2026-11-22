import { describe, expect, it } from 'vitest';
import * as z from 'zod/v4';
import { ConfigError } from '../../../src/config/errors.js';
import { SnError } from '../../../src/sn/errors.js';
import { ValidationError } from '../../../src/validation/errors.js';
import {
  buildRegistry,
  callEnvironment,
  clientSupportsFormElicitation,
  declaredCapabilities,
} from '../../../src/server/create-server.js';
import { defineTool, instanceInput } from '../../../src/server/define-tool.js';
import { executeTool, type CallEnvironment } from '../../../src/server/execute.js';
import { confirmationResult, errorResult, toSnError } from '../../../src/server/results.js';
import { createRuntime } from '../../../src/server/runtime.js';
import { ALL_TOOLS } from '../../../src/tools/index.js';
import { captureLogger, loadedFrom } from '../../helpers/mcp.js';

const CONFIG = {
  instances: {
    dev: {
      url: 'https://example1.service-now.com',
      environment: 'development',
      auth: { mode: 'basic', username: 'u', password: 'env:SYNTH_PW' },
      tiers: ['write'],
    },
  },
};

function runtime() {
  return createRuntime({
    loaded: loadedFrom(CONFIG),
    logger: captureLogger().logger,
    clientFactory: () => Promise.reject(new Error('unused')),
  });
}

const ENV: CallEnvironment = {
  signal: new AbortController().signal,
  clientSupportsElicitation: false,
};

const echo = defineTool({
  name: 'thing_get',
  title: 'Get',
  description: 'Echoes.',
  group: 'generic_read',
  tier: 'read',
  inputSchema: z.object({ instance: instanceInput, n: z.number().describe('A number.') }),
  handler: (args) => Promise.resolve({ n: args.n }),
});

describe('executeTool', () => {
  it('re-parses arguments and names the bad one (defence in depth)', async () => {
    const out = await executeTool(echo, { n: 'seven' }, runtime(), ENV);
    expect(out.kind).toBe('result');
    if (out.kind !== 'result') return;
    expect(out.result.isError).toBe(true);
    expect(out.result.structuredContent['error']).toMatchObject({
      code: 'VALIDATION_ERROR',
      argument: 'n',
    });
  });

  it('treats a write tool gate without a summary as an internal error', async () => {
    const broken = defineTool({
      name: 'table_update',
      title: 'Update',
      description: 'Updates.',
      group: 'generic_write',
      tier: 'by_table',
      inputSchema: z.object({ instance: instanceInput }),
      handler: (_args, ctx) =>
        Promise.resolve(ctx.gate({ tiers: ['write'], alwaysConfirm: true }) ?? { ok: true }),
    });
    const out = await executeTool(broken, {}, runtime(), ENV);
    expect(out.kind === 'result' && out.result.structuredContent['error']).toMatchObject({
      code: 'INTERNAL_ERROR',
    });
  });

  it('turns an accepted MRTR retry into a normal run', async () => {
    const rt = runtime();
    const commit = defineTool({
      name: 'thing_commit',
      title: 'Commit',
      description: 'Commits.',
      group: 'updateset',
      tier: 'write',
      alwaysConfirm: true,
      inputSchema: z.object({ instance: instanceInput }),
      summary: () => ({ action: 'Commit', target: 'x', irreversible: true }),
      handler: () => Promise.resolve({ done: true }),
    });
    const first = await executeTool(commit, {}, rt, { ...ENV, clientSupportsElicitation: true });
    expect(first.kind).toBe('elicit');
    if (first.kind !== 'elicit') return;
    expect(first.inputKey).toBe('confirm');
    const second = await executeTool(commit, {}, rt, {
      ...ENV,
      retry: {
        requestState: first.requestState,
        response: { action: 'accept', content: { confirm: true } },
      },
    });
    expect(second.kind === 'result' && second.result.structuredContent).toEqual({ done: true });
  });
});

describe('results', () => {
  it('maps validation and config errors to SnError', () => {
    expect(toSnError(new ValidationError('query', 'bad operator'))?.toPayload()).toMatchObject({
      code: 'VALIDATION_ERROR',
      argument: 'query',
    });
    const config = toSnError(
      new ConfigError('CONFIG_SECRET_UNRESOLVED', 'env:SYNTH_PW is not set'),
    );
    expect(config?.code).toBe('CREDENTIALS_UNRESOLVED');
    expect(config?.toPayload()).toMatchObject({ reason: 'CONFIG_SECRET_UNRESOLVED' });
    const sn = new SnError('NOT_FOUND', 'gone');
    expect(toSnError(sn)).toBe(sn);
    expect(toSnError(new Error('x'))).toBeUndefined();
  });

  it('renders errors without a hint as one line', () => {
    expect(errorResult(new SnError('NOT_FOUND', 'gone')).content[0]?.text).toBe(
      'Error NOT_FOUND: gone',
    );
  });

  it('renders confirmation results as normal results', () => {
    const r = confirmationResult({ status: 'declined', summary: 's' });
    expect(r.isError).toBeUndefined();
    expect(r.structuredContent).toEqual({ status: 'declined', summary: 's' });
  });
});

describe('client capability detection (SPEC §6.5)', () => {
  it.each([
    [undefined, false],
    [null, false],
    [{}, false],
    [{ elicitation: true }, false],
    [{ elicitation: {} }, true],
    [{ elicitation: { form: {} } }, true],
    [{ elicitation: { form: {}, url: {} } }, true],
    [{ elicitation: { url: {} } }, false],
  ])('%o → %s', (caps, expected) => {
    expect(clientSupportsFormElicitation(caps)).toBe(expected);
  });

  it('prefers the per-request envelope and falls back to initialize', () => {
    const server = { server: { getClientCapabilities: () => ({ elicitation: {} }) } };
    const ctx = (envelope?: Record<string, unknown>) =>
      ({
        mcpReq: {
          envelope,
          signal: new AbortController().signal,
          requestState: () => undefined,
        },
      }) as never;
    const envelope = { 'io.modelcontextprotocol/clientCapabilities': { roots: {} } };
    expect(declaredCapabilities(ctx(envelope), server as never)).toEqual({ roots: {} });
    expect(declaredCapabilities(ctx(), server as never)).toEqual({ elicitation: {} });
    expect(callEnvironment(ctx(), server as never)).toMatchObject({
      clientSupportsElicitation: true,
    });
    expect(callEnvironment(ctx(envelope), server as never).retry).toBeUndefined();
  });

  it('carries the request state and the confirm response on a retry', () => {
    const ctx = {
      mcpReq: {
        signal: new AbortController().signal,
        requestState: () => 'state-1',
        inputResponses: { confirm: { action: 'accept' } },
      },
    } as never;
    const server = { server: { getClientCapabilities: () => undefined } };
    expect(callEnvironment(ctx, server as never).retry).toEqual({
      requestState: 'state-1',
      response: { action: 'accept' },
    });
  });
});

describe('buildRegistry', () => {
  it('rejects duplicate names', () => {
    expect(() => buildRegistry([...ALL_TOOLS, ...ALL_TOOLS], runtime())).toThrow(/duplicate/);
  });
});
