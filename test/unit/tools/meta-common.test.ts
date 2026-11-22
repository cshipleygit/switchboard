import { describe, expect, it } from 'vitest';
import { createRuntime } from '../../../src/server/runtime.js';
import { identityWarning, selectedInstances } from '../../../src/tools/meta/common.js';
import { captureLogger, loadedFrom } from '../../helpers/mcp.js';

const runtime = createRuntime({
  loaded: loadedFrom({
    defaultInstance: 'shared',
    instances: {
      shared: {
        url: 'https://example1.service-now.com',
        environment: 'development',
        auth: { mode: 'basic', username: 'u', password: 'env:SYNTH_PW' },
      },
      person: {
        url: 'https://example2.service-now.com',
        environment: 'development',
        auth: { mode: 'oauth_user', clientId: 'synthetic-client' },
      },
    },
  }),
  logger: captureLogger().logger,
});

describe('meta tool helpers', () => {
  it('warns about shared identities only (SPEC §4.4)', () => {
    expect(identityWarning(runtime.instance('shared'))).toMatch(/Shared identity/);
    expect(identityWarning(runtime.instance('person'))).toBeUndefined();
  });

  it('selects all instances or the requested one', () => {
    const resolve = (a: string) => runtime.instance(a);
    expect(selectedInstances(runtime.instances, undefined, resolve)).toHaveLength(2);
    expect(selectedInstances(runtime.instances, 'person', resolve).map((i) => i.alias)).toEqual([
      'person',
    ]);
  });
});
