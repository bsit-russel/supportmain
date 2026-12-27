import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from './config';

const valid = {
  APP_TIME_ZONE: 'Africa/Johannesburg',
  DATABASE_URL: 'postgres://u:p@db:5432/app',
  DESK_HOST: 'desk.example.com',
  PORTAL_HOST: 'portal.example.com',
  KB_HOST: 'kb.example.com',
  MFA_ENCRYPTION_KEY: 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=',
};

describe('loadConfig', () => {
  it('reads valid settings and applies defaults', () => {
    const config = loadConfig(valid);
    expect(config.port).toBe(3000);
    expect(config.nodeEnv).toBe('production');
    expect(config.hosts.desk).toBe('desk.example.com');
    expect(config.session).toEqual({ idleMinutes: 480, maxHours: 168 });
    expect(config.lockout).toEqual({ maxAttempts: 5, lockoutMinutes: 15 });
  });

  it('sets up Microsoft 365 only when the three app values are given', () => {
    expect(loadConfig(valid).microsoft).toBeNull();
    const ms = {
      MS_TENANT_ID: '11111111-2222-3333-4444-555555555555',
      MS_CLIENT_ID: '66666666-7777-8888-9999-000000000000',
      MS_CLIENT_SECRET: 'secret',
      MAIL_FROM_ADDRESS: 'support@example.com',
    };
    expect(loadConfig({ ...valid, ...ms }).microsoft).toEqual({
      tenantId: ms.MS_TENANT_ID,
      clientId: ms.MS_CLIENT_ID,
      clientSecret: 'secret',
      mailFrom: 'support@example.com',
    });
    expect(() => loadConfig({ ...valid, MS_CLIENT_ID: ms.MS_CLIENT_ID })).toThrow(/all three/);
    expect(() => loadConfig({ ...valid, ...ms, MS_TENANT_ID: 'nope' })).toThrow(/MS_TENANT_ID/);
    expect(() => loadConfig({ ...valid, ...ms, MS_CLIENT_SECRET: '' })).toThrow(/all three/);
    // The mailbox address is optional here: it is set in Admin, Mail.
    const { MAIL_FROM_ADDRESS: _unused, ...appOnly } = ms;
    void _unused;
    expect(loadConfig({ ...valid, ...appOnly }).microsoft).toMatchObject({ mailFrom: null });
    expect(() => loadConfig({ ...valid, MAIL_FROM_ADDRESS: ms.MAIL_FROM_ADDRESS })).toThrow(
      /MAIL_FROM_ADDRESS needs/,
    );
  });

  it('reads session lengths and rejects silly values', () => {
    const config = loadConfig({ ...valid, SESSION_IDLE_MINUTES: '60', SESSION_MAX_HOURS: '12' });
    expect(config.session).toEqual({ idleMinutes: 60, maxHours: 12 });
    expect(() => loadConfig({ ...valid, SESSION_IDLE_MINUTES: '1' })).toThrow(ConfigError);
  });

  it('keeps mail-server sign-in off unless enabled', () => {
    const off = loadConfig(valid);
    expect(off.enableImapsLogin).toBe(false);
    expect(off.enablePop3sLogin).toBe(false);
    const on = loadConfig({ ...valid, ENABLE_IMAPS_LOGIN: 'true' });
    expect(on.enableImapsLogin).toBe(true);
    expect(on.enablePop3sLogin).toBe(false);
  });

  it('lists every missing or wrong setting in one clear error', () => {
    let error: unknown;
    try {
      loadConfig({ APP_TIME_ZONE: 'Mars/Base', DESK_HOST: 'https://desk.example.com/' });
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(ConfigError);
    const message = (error as ConfigError).message;
    expect(message).toContain('DATABASE_URL');
    expect(message).toContain('PORTAL_HOST');
    expect(message).toContain('KB_HOST');
    expect(message).toContain('APP_TIME_ZONE');
    expect(message).toContain('DESK_HOST');
  });

  it('rejects an invalid flag value', () => {
    expect(() => loadConfig({ ...valid, ENABLE_POP3S_LOGIN: 'yes' })).toThrow(/ENABLE_POP3S_LOGIN/);
  });

  it('rejects an out-of-range port', () => {
    expect(() => loadConfig({ ...valid, API_PORT: '70000' })).toThrow(/API_PORT/);
  });
});
