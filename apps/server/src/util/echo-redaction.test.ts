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

  it('finds an exponent by its digits too, whatever its exponent says', () => {
    // Not the value's number (the exponent is wrong), but every one of its digits.
    expect(redactSentEchoes({ s: 'x=1.23456789012345678901e5' }, ['123456789012345678901'])).toEqual({
      s: R,
    });
    expect(redactSentEchoes({ s: 'x=1.2345e5' }, ['123456789012345678901'])).toEqual({ s: 'x=1.2345e5' });
  });

  it('undoes percent-encoding repeated more often than the package does (six times)', () => {
    let s = 'sk_live_ab/c+d=Zz09';
    for (let i = 0; i < 6; i += 1) s = encodeURIComponent(s);
    expect(redactSentEchoes({ t: s }, ['sk_live_ab/c+d=Zz09'])).toEqual({ t: R });
  });

  it('scans adversarial strings in linear time when a digits-only value was sent', () => {
    const run = '1'.repeat(1_000_000);
    for (const [name, s] of [
      ['digits after an exponent', `1e ${run}`],
      ['digits before many exponents', `${run}e1`.repeat(1)],
      ['many exponents', '1e'.repeat(500_000)],
      ['digits and points', `${'1.'.repeat(500_000)}e5`],
      ['exponent signs', '1e+'.repeat(300_000)],
    ] as const) {
      const started = performance.now();
      expect(redactSentEchoes({ s }, ['91234567891']), name).toEqual({ s });
      expect(performance.now() - started, name).toBeLessThan(1000);
    }
  });

  it('searches strings over 64 kB only as they are and once unescaped (the documented limit)', () => {
    const value = 'sk"live\\ab/c d=Zz09';
    const nested2 = JSON.stringify({ inner: JSON.stringify({ token: value }) });
    const pad = (n: number) => 'x'.repeat(n);
    // Under the limit every level is undone.
    expect(redactSentEchoes({ s: `${pad(60_000)}${nested2}` }, [value])).toEqual({ s: R });
    // Over it the deeper forms are skipped; the value as it is, or one level down, is still found.
    const big = `${pad(70_000)}${nested2}`;
    expect(redactSentEchoes({ s: big }, [value])).toEqual({ s: big });
    expect((redactSentEchoes({ s: `${pad(70_000)} ${value}` }, [value]) as { s: string }).s).toContain(R);
    expect(redactSentEchoes({ s: `${pad(70_000)} ${JSON.stringify(value)}` }, [value])).not.toEqual({
      s: `${pad(70_000)} ${JSON.stringify(value)}`,
    });
  });

  it('spends the deeper search on at most about 1 MB of strings per response', () => {
    const value = 'sk"live\\ab/c d=Zz09';
    const nested2 = JSON.stringify({ inner: JSON.stringify({ token: value }) });
    // Twenty strings of 60 kB with nested escapes: the first 1 MB of them is searched deeply, the rest as they are.
    const strings = Array.from({ length: 20 }, (_, i) => `${i}${'x'.repeat(60_000)}${nested2}`);
    const out = redactSentEchoes({ strings }, [value]) as { strings: string[] };
    const searched = out.strings.filter((s) => s === R).length;
    expect(searched).toBe(Math.floor((1024 * 1024) / strings[0]!.length));
  });

  it('redacts keys and a top-level string or number', () => {
    expect(redactSentEchoes({ 'sk_live_key-123456': 1 }, ['sk_live_key-123456'])).toEqual({ [R]: 1 });
    expect(redactSentEchoes('sk_live_key-123456', ['sk_live_key-123456'])).toBe(R);
    expect(redactSentEchoes(9007199254740992, ['9007199254740993'])).toBe(R);
  });
});
