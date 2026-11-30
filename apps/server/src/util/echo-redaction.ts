/**
 * Echoes of the credentials one request sent, found in its parsed JSON body.
 *
 * @carnaby/safe-fetch redacts a body only when its check of the raw text spells a value, and undoes one level of JSON
 * escapes and four of percent-encoding when it looks. Patchbay parses every 2xx body as JSON, so it looks again here,
 * over the parsed values: escapes are undone level by level (a request dump kept as a string inside another one), a
 * digits-only value past 2^53 is matched in the number JSON.parse rounded it to, and one written in exponent notation
 * inside a string is matched by its digits. The spelling rules for strings stay the package's (`redactEchoJson`).
 *
 * Detect first: the parsed value is only read, and copied only when something matched, so a credentialed response
 * that echoes nothing (the common case) costs one read-only pass and no second tree.
 */
import { redactEchoJson } from '@carnaby/safe-fetch';

const REDACTED = '[REDACTED]';
/** Levels of escapes undone beyond the one the package undoes itself, like its percent decoding. */
const ROUNDS = 4;
/** Significant digits from which a value no longer survives a double unrounded (2^53 has 16). */
const ROUNDED_FROM = 16;
/** Shorter significant digits are too common to match by digits alone (the package's own limit). */
const MIN_DIGITS = 8;

const BACKSLASH = String.fromCharCode(92);
const JSON_ESCAPES: Record<string, string> = {
  '"': '"',
  [BACKSLASH]: BACKSLASH,
  '/': '/',
  b: '\b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t',
};
const ESCAPE = /\\(u[0-9a-fA-F]{4}|["\\/bfnrt])/g;
const PERCENT_RUN = /(?:%[0-9a-fA-F]{2})+/g;
const EXPONENT = /\d+(?:\.\d+)?[eE][+-]?\d+/g;

const unescapeJson = (s: string) =>
  s.replace(ESCAPE, (_, code: string) =>
    code.length === 5
      ? String.fromCharCode(Number.parseInt(code.slice(1), 16))
      : (JSON_ESCAPES[code] ?? code),
  );

const percentDecode = (s: string) =>
  s.replace(PERCENT_RUN, (run) =>
    Buffer.from((run.match(/%[0-9a-fA-F]{2}/g) ?? []).map((h) => Number.parseInt(h.slice(1), 16))).toString(
      'utf8',
    ),
  );

/**
 * A string with escapes undone round by round. Only for one the package's own round cannot finish: an escaped
 * backslash (a second level of JSON escapes) or an encoded percent sign (percent-encoding repeated); empty otherwise.
 */
function deeper(s: string): string[] {
  if (!s.includes(BACKSLASH + BACKSLASH) && !s.includes('%25')) return [];
  const out: string[] = [];
  let current = s;
  for (let round = 0; round < ROUNDS; round += 1) {
    const next = percentDecode(unescapeJson(current));
    if (next === current) break;
    out.push(next);
    current = next;
  }
  return out;
}

/** Digits without leading or trailing zeros: how a value and an exponent's mantissa are compared. */
const significant = (digits: string) => digits.replace(/^0+/, '').replace(/0+$/, '');

interface NumericValue {
  number: number;
  /** Significant digits, trailing zeros dropped, for comparing with a mantissa. */
  digits: string;
  /** The value without leading zeros, as it shows in a number. */
  text: string;
}

function numericValues(sent: readonly string[]): NumericValue[] {
  return sent
    .filter((v) => /^\d+$/.test(v) && v.replace(/^0+/, '').length >= MIN_DIGITS)
    .map((v) => ({ number: Number(v), digits: significant(v), text: v.replace(/^0+/, '') }));
}

/**
 * Whether a parsed number spells a sent value. A number's text holds only digits, a point, an exponent and signs, so
 * only a value of those characters can be in it, or the digits of a digits-only value (the package's rule); a value
 * past 2^53 is also matched by the number JSON.parse rounded it to.
 */
function numberMatcher(sent: readonly string[], numeric: readonly NumericValue[]): (n: number) => boolean {
  const literals = [
    ...sent.filter((v) => /^[0-9.eE+-]+$/.test(v)).map((v) => v.toLowerCase()),
    ...numeric.map((v) => v.text),
  ];
  const rounded = new Set(numeric.filter((v) => v.text.length >= ROUNDED_FROM).map((v) => v.number));
  if (literals.length === 0) return () => false;
  return (n) => {
    if (rounded.has(Math.abs(n))) return true;
    const text = String(n).toLowerCase();
    return literals.some((l) => text.includes(l));
  };
}

/** An exponent-notation number in a string that spells a digits-only value (by value, or by all its digits). */
function exponentEcho(s: string, numeric: readonly NumericValue[]): boolean {
  if (numeric.length === 0 || !/\d[eE]/.test(s)) return false;
  for (const token of s.match(EXPONENT) ?? []) {
    const mantissa = significant(token.split(/[eE]/)[0]!.replace('.', ''));
    const n = Number(token);
    if (numeric.some((v) => v.number === n || (mantissa.length >= MIN_DIGITS && mantissa === v.digits)))
      return true;
  }
  return false;
}

/** Every distinct string (keys too) into `strings`; whether any number spells a value. Reads only. */
function collect(value: unknown, strings: Set<string>, numberEcho: (n: number) => boolean): boolean {
  let found = false;
  const walk = (v: unknown): void => {
    if (typeof v === 'string') strings.add(v);
    else if (typeof v === 'number') found = found || numberEcho(v);
    else if (Array.isArray(v)) for (const item of v) walk(item);
    else if (v !== null && typeof v === 'object') {
      for (const [key, item] of Object.entries(v)) {
        strings.add(key);
        walk(item);
      }
    }
  };
  walk(value);
  return found;
}

function rebuild(value: unknown, strings: Map<string, string>, numberEcho: (n: number) => boolean): unknown {
  if (typeof value === 'string') return strings.get(value) ?? value;
  if (typeof value === 'number') return numberEcho(value) ? REDACTED : value;
  if (Array.isArray(value)) return value.map((item) => rebuild(item, strings, numberEcho));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        strings.get(key) ?? key,
        rebuild(item, strings, numberEcho),
      ]),
    );
  }
  return value;
}

/**
 * `parsed` with every echo of a `sent` value redacted, or `parsed` itself when there is none. Only values the same
 * request sent are passed in, never another request's: a redaction must not confirm a guess.
 */
export function redactSentEchoes(parsed: unknown, sent: readonly string[]): unknown {
  if (sent.length === 0) return parsed;
  const numeric = numericValues(sent);
  const numberEcho = numberMatcher(sent, numeric);
  const strings = new Set<string>();
  const numbersHit = collect(parsed, strings, numberEcho);

  // Every distinct string once, plus the deeper forms of those with nested escapes, in one call of the package.
  const probes: string[] = [];
  const stands: string[] = [];
  for (const s of strings) {
    probes.push(s);
    stands.push(s);
    for (const form of deeper(s)) {
      probes.push(form);
      stands.push(s);
    }
  }
  const checked = redactEchoJson(probes, sent) as string[];
  const stringHits = new Map<string, string>();
  checked.forEach((result, i) => {
    if (result === probes[i]) return;
    const stand = stands[i]!;
    // The string itself: the package's own redaction keeps the rest readable. A deeper form: the whole string goes.
    if (probes[i] === stand && !stringHits.has(stand)) stringHits.set(stand, result);
    else stringHits.set(stand, REDACTED);
  });
  for (const s of strings) if (exponentEcho(s, numeric)) stringHits.set(s, REDACTED);

  if (stringHits.size === 0 && !numbersHit) return parsed;
  return rebuild(parsed, stringHits, numberEcho);
}
