import { describe, expect, it } from 'vitest';
import {
  configDir,
  credentialsPath,
  defaultConfigPath,
  defaultPathContext,
} from '../../../src/config/paths.js';

describe('config paths', () => {
  it('uses %APPDATA% on Windows', () => {
    const ctx = {
      platform: 'win32' as const,
      env: { APPDATA: 'C:\\Users\\syn\\AppData\\Roaming' },
      homedir: 'C:\\Users\\syn',
    };
    expect(configDir(ctx)).toBe('C:\\Users\\syn\\AppData\\Roaming\\switchboard');
    expect(defaultConfigPath(ctx)).toBe(
      'C:\\Users\\syn\\AppData\\Roaming\\switchboard\\config.json',
    );
    expect(credentialsPath(ctx)).toBe(
      'C:\\Users\\syn\\AppData\\Roaming\\switchboard\\credentials.json',
    );
  });

  it('falls back to the profile on Windows when APPDATA is missing or relative', () => {
    const base = { platform: 'win32' as const, homedir: 'C:\\Users\\syn' };
    expect(configDir({ ...base, env: {} })).toBe('C:\\Users\\syn\\AppData\\Roaming\\switchboard');
    expect(configDir({ ...base, env: { APPDATA: 'rel' } })).toBe(
      'C:\\Users\\syn\\AppData\\Roaming\\switchboard',
    );
  });

  it('uses Application Support on macOS', () => {
    expect(defaultConfigPath({ platform: 'darwin', env: {}, homedir: '/Users/syn' })).toBe(
      '/Users/syn/Library/Application Support/switchboard/config.json',
    );
  });

  it('uses XDG_CONFIG_HOME on Linux when absolute, else ~/.config', () => {
    const base = { platform: 'linux' as const, homedir: '/home/syn' };
    expect(configDir({ ...base, env: { XDG_CONFIG_HOME: '/xdg' } })).toBe('/xdg/switchboard');
    expect(configDir({ ...base, env: { XDG_CONFIG_HOME: 'relative' } })).toBe(
      '/home/syn/.config/switchboard',
    );
    expect(configDir({ ...base, env: {} })).toBe('/home/syn/.config/switchboard');
  });

  it('detects the current OS by default', () => {
    expect(defaultPathContext().platform).toBe(process.platform);
    expect(defaultConfigPath()).toMatch(/switchboard[\\/]config\.json$/);
    expect(configDir()).toMatch(/switchboard$/);
    expect(credentialsPath()).toMatch(/credentials\.json$/);
  });
});
