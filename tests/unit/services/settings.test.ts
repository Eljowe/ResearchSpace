import { describe, expect, it } from 'vitest';
import { API_KEY_MIN_LENGTH, validateApiKey } from '../../../src/services/settings';

describe('validateApiKey', () => {
  it('trims surrounding whitespace before storing', () => {
    const key = 'a'.repeat(API_KEY_MIN_LENGTH);
    expect(validateApiKey(`  ${key}\n`)).toEqual({ ok: true, key });
  });

  it('rejects a key with embedded whitespace', () => {
    const result = validateApiKey('abcdefghij klmnopqrst');

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toMatch(/whitespace/i);
  });

  it('rejects 19 characters', () => {
    const result = validateApiKey('a'.repeat(API_KEY_MIN_LENGTH - 1));

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toMatch(/at least 20/);
  });

  it('accepts 20 characters', () => {
    const key = 'a'.repeat(API_KEY_MIN_LENGTH);

    expect(validateApiKey(key)).toEqual({ ok: true, key });
  });

  it('does not require a provider prefix', () => {
    const key = 'plain-local-gateway-key';

    expect(key.length).toBeGreaterThanOrEqual(API_KEY_MIN_LENGTH);
    expect(validateApiKey(key)).toEqual({ ok: true, key });
  });

  it('rejects blank input', () => {
    expect(validateApiKey('   ')).toEqual({
      ok: false,
      message: 'Enter an API key to save.',
    });
  });
});
