/**
 * The committed n8n example config templates (M30) must stay valid against the schema and keep
 * their safety settings: PDI only, development, loopback extras on the role's port.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { validateConfig } from '../../../src/config/load.js';

const load = (role: string) =>
  validateConfig(
    JSON.parse(
      readFileSync(`examples/n8n-triage/switchboard.${role}.example.json`, 'utf8'),
    ) as unknown,
    'file',
  );

describe('examples/n8n-triage config templates', () => {
  it.each([
    ['read', 8765, []],
    ['write', 8767, ['write']],
  ])('%s: valid, PDI only, port %i, tiers %j', (role, port, tiers) => {
    const c = load(role);
    expect(Object.keys(c.instances)).toEqual(['pdi']);
    expect(c.instances['pdi']).toMatchObject({
      url: 'https://dev437542.service-now.com',
      environment: 'development',
      tiers,
    });
    expect(c.profiles).toEqual(['service_desk']);
    expect(c.http.tokenHashes).toEqual([]);
    expect(c.http.allowedOrigins).toEqual([]);
    expect(c.http.allowedHosts).toEqual([`host.docker.internal:${String(port)}`]);
  });
});
