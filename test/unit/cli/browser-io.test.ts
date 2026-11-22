import { afterEach, describe, expect, it, vi } from 'vitest';
import { openSystemBrowser } from '../../../src/cli/browser.js';
import { processIo } from '../../../src/cli/io.js';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('openSystemBrowser', () => {
  it.each([
    'https://example1.service-now.com/oauth_auth.do?x=$(calc)',
    'file:///etc/passwd',
    'https://example1.service-now.com/a b',
  ])('refuses %s without starting a process', async (url) => {
    await expect(openSystemBrowser(url)).rejects.toThrow(/unexpected URL/);
  });
});

describe('processIo', () => {
  it('writes results to stdout and messages to stderr', () => {
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    processIo.out('result\n');
    processIo.err('note\n');
    expect(out).toHaveBeenCalledWith('result\n');
    expect(err).toHaveBeenCalledWith('note\n');
  });
});
