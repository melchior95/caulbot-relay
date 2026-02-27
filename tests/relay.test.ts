import { describe, it, expect } from 'vitest';
import { generateToken, RateLimiter } from '../src/index.js';

describe('token generation', () => {
  it('generates a valid UUID-like token', () => {
    const token = generateToken();
    expect(token).toMatch(/^[a-f0-9-]{36}$/);
  });

  it('generates unique tokens', () => {
    const a = generateToken();
    const b = generateToken();
    expect(a).not.toBe(b);
  });
});

describe('RateLimiter', () => {
  it('allows requests under the limit', () => {
    const limiter = new RateLimiter(5, 60000);
    for (let i = 0; i < 5; i++) {
      expect(limiter.check('key1')).toBe(true);
    }
  });

  it('blocks requests over the limit', () => {
    const limiter = new RateLimiter(2, 60000);
    expect(limiter.check('key1')).toBe(true);
    expect(limiter.check('key1')).toBe(true);
    expect(limiter.check('key1')).toBe(false);
  });

  it('tracks keys independently', () => {
    const limiter = new RateLimiter(1, 60000);
    expect(limiter.check('a')).toBe(true);
    expect(limiter.check('b')).toBe(true);
    expect(limiter.check('a')).toBe(false);
  });
});
