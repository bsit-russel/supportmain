import { EventEmitter } from 'node:events';
import type { Request, Response } from 'express';
import { describe, expect, it } from 'vitest';
import { addressKey, rateLimit } from './rate-limit';

const limits = {
  failures: { max: 3, windowMs: 60_000 },
  signIn: { max: 10, windowMs: 60_000 },
  reset: { max: 2, windowMs: 60_000 },
  all: { max: 20, windowMs: 60_000 },
};

function setUp() {
  let now = 1_000_000;
  const guard = rateLimit(limits, () => now);
  const send = (path: string, answer = 200, ip = '10.0.0.1', method = 'POST') => {
    const res = Object.assign(new EventEmitter(), {
      statusCode: 0,
      setHeader: () => undefined,
      status(code: number) {
        this.statusCode = code;
        return this;
      },
      json: () => undefined,
    });
    guard({ path, method, ip } as Request, res as unknown as Response, () => {
      res.statusCode = answer;
    });
    res.emit('finish');
    return res.statusCode;
  };
  return { send, later: (ms: number) => (now += ms) };
}

describe('rate limits', () => {
  it('refuses an address after too many wrong passwords, then lets it back', () => {
    const { send, later } = setUp();
    for (let i = 0; i < 3; i++) expect(send('/auth/login', 401)).toBe(401);
    expect(send('/auth/login', 200)).toBe(429);
    // However the path is written, and on the other sign-in steps too.
    expect(send('/Auth/Login/', 200)).toBe(429);
    expect(send('/auth/mfa/verify', 200)).toBe(429);
    // Someone else, and the rest of the desk for this address, are untouched.
    expect(send('/auth/login', 200, '10.0.0.2')).toBe(200);
    expect(send('/tickets', 200, '10.0.0.1', 'GET')).toBe(200);
    later(60_001);
    expect(send('/auth/login', 200)).toBe(200);
  });

  it('does not count good sign-ins, so an office behind one address can start its day', () => {
    const { send } = setUp();
    for (let i = 0; i < 9; i++) expect(send('/auth/login', 200)).toBe(200);
  });

  it('limits reset emails and, generously, everything else, but never the health check', () => {
    const { send } = setUp();
    expect(send('/auth/password-reset', 202)).toBe(202);
    expect(send('/auth/password-reset', 202)).toBe(202);
    expect(send('/auth/password-reset', 202)).toBe(429);
    for (let i = 0; i < 18; i++) send('/tickets', 200, '10.0.0.1', 'GET');
    expect(send('/tickets', 200, '10.0.0.1', 'GET')).toBe(429);
    expect(send('/health', 200, '10.0.0.1', 'GET')).toBe(200);
  });

  it('counts an IPv6 network as one visitor', () => {
    expect(addressKey('2001:db8:1:2:aaaa:bbbb:cccc:dddd')).toBe(addressKey('2001:db8:1:2::1'));
    expect(addressKey('2001:db8:1:3::1')).not.toBe(addressKey('2001:db8:1:2::1'));
    expect(addressKey('::ffff:10.0.0.1')).toBe('10.0.0.1');
  });
});
