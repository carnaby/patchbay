import { describe, expect, it } from 'vitest';
import { redactSentEchoes } from './echo-redaction.ts';

const R = '[REDACTED]';

describe('redactSentEchoes', () => {
  it('returns the parsed value itself, not a copy, when nothing spells a sent value', () => {
    const parsed = { items: [{ id: 1, name: 'a', nested: { n: 12345678, s: `{"x":"y\\/z"}` } }] };
    expect(redactSentEchoes(parsed, ['sk_live_ab/c+d=Zz09', '91234567891'])).toBe(parsed);
    expect(redactSentEchoes(parsed, [])).toBe(parsed);
  });

  it('copies only when a value is found, and leaves the parsed value unchanged', () => {
    const parsed = { items: [{ id: 1, token: 'x sk_live_ab/c+d=Zz09 y' }] };
    const before = JSON.stringify(parsed);
    expect(redactSentEchoes(parsed, ['sk_live_ab/c+d=Zz09'])).toEqual({
      items: [{ id: 1, token: `x ${R} y` }],
    });
    expect(JSON.stringify(parsed)).toBe(before);
  });

  it('undoes escapes level by level, so a value nested several documents deep is found', () => {
    const value = 'sk"live\\ab/c d=Zz09';
    let doc = value;
    for (let level = 0; level < 4; level += 1) doc = JSON.stringify({ inner: doc });
    expect(redactSentEchoes({ log: doc }, [value])).toEqual({ log: R });
  });

  it('finds a digits-only value past 2^53 in the number JSON.parse rounded it to', () => {
    for (const value of ['9007199254740993', '123456789012345678901']) {
      expect(redactSentEchoes({ n: Number(value), m: -Number(value) }, [value]), value).toEqual({
        n: R,
        m: R,
      });
      // Other numbers of the same size stay.
      expect(redactSentEchoes({ n: Number(value) * 3 }, [value]), value).toEqual({ n: Number(value) * 3 });
    }
  });

  it('finds a digits-only value written in exponent notation inside a string', () => {
    expect(redactSentEchoes({ s: 'n=1.23456789012345678901e20' }, ['123456789012345678901'])).toEqual({
      s: R,
    });
  });

  it('redacts keys and a top-level string or number', () => {
    expect(redactSentEchoes({ 'sk_live_key-123456': 1 }, ['sk_live_key-123456'])).toEqual({ [R]: 1 });
    expect(redactSentEchoes('sk_live_key-123456', ['sk_live_key-123456'])).toBe(R);
    expect(redactSentEchoes(9007199254740992, ['9007199254740993'])).toBe(R);
  });
});
