import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { hostAllowed, plan, STEPS } from '../../../scripts/pdi-verify.js';

describe('pdi-verify plan', () => {
  it('runs the login check first', () => {
    expect(plan(false)[0]?.step.script).toBe('pdi-smoke');
    expect(plan(true)[0]?.step.script).toBe('pdi-smoke');
  });

  it('read-only mode passes no --writes and skips scripts that always write', () => {
    const steps = plan(false);
    expect(steps.every((s) => s.args.length === 0)).toBe(true);
    expect(steps.some((s) => s.step.writes === 'always')).toBe(false);
  });

  it('--writes passes the flag only to scripts that take it, and adds the always-write ones', () => {
    const steps = plan(true);
    expect(steps).toHaveLength(STEPS.length);
    for (const { step, args } of steps) {
      expect(args).toEqual(step.writes === 'flag' ? ['--writes'] : []);
    }
  });

  it('names only scripts that exist', () => {
    for (const step of STEPS) {
      expect(existsSync(new URL(`../../../scripts/${step.script}.ts`, import.meta.url))).toBe(true);
    }
  });
});

describe('pdi-verify host check', () => {
  it('accepts only the owner PDI', () => {
    expect(hostAllowed('https://dev437542.service-now.com')).toBe(true);
    expect(hostAllowed('https://dev437542.service-now.com/')).toBe(true);
    expect(hostAllowed(undefined)).toBe(false);
    expect(hostAllowed('')).toBe(false);
    expect(hostAllowed('http://dev437542.service-now.com')).toBe(false);
    expect(hostAllowed('https://dev437542.service-now.com.example.com')).toBe(false);
    expect(hostAllowed('https://other.service-now.com')).toBe(false);
    expect(hostAllowed('https://dev437542.service-now.com/api')).toBe(false);
  });
});
