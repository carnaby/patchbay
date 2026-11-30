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
 * Strings longer than this are searched only as they are; the package undoes one level of escapes of them itself.
 * Request dumps and log lines that nest a document are far smaller, and each deeper form costs another search of the
 * whole string for every value, which slows with the value's length.
 */
const DEEPER_MAX_LENGTH = 64 * 1024;
/** Characters of strings searched in deeper forms per response, so many strings just under the limit stay bounded. */
const DEEPER_BUDGET = 1024 * 1024;

/**
 * Whether the package's one round cannot finish a string: an escaped backslash (a second level of JSON escapes), an
 * encoded percent sign (percent-encoding repeated) or an encoded backslash (JSON escapes inside percent-encoding).
 */
const nestedEscapes = (s: string) =>
  s.includes(BACKSLASH + BACKSLASH) || s.includes('%25') || s.includes('%5C') || s.includes('%5c');

/** `s` with `step` applied round by round, until it changes nothing or the rounds run out. */
function chain(s: string, step: (s: string) => string): string[] {
  const out: string[] = [];
  let current = s;
  for (let round = 0; round < ROUNDS; round += 1) {
    const next = step(current);
    if (next === current) break;
    out.push(next);
    current = next;
  }
  return out;
}

/**
 * The deeper forms of a string worth a probe, along two chains. The package undoes one level of JSON escapes of every
 * probe, then percent-encoding, never the other way round.
 * - Escapes and percent-encoding undone together: every form, since a form that was percent-decoded may need only its
 *   JSON escapes undone next (URL-encoded JSON around a value that holds a percent escape itself), which the probe of
 *   that form gives and the next form, decoded once more, would spoil.
 * - JSON escapes alone: every second form is enough, as the package undoes the one in between.
 */
function deeperProbes(s: string): string[] {
  if (!nestedEscapes(s)) return [];
  const out = new Set<string>(chain(s, (x) => percentDecode(unescapeJson(x))));
  const unescaped = chain(s, unescapeJson);
  for (let i = 1; i < unescaped.length; i += 2) out.add(unescaped[i]!);
  out.delete(s);
  return [...out];
}

/**
 * Digits without leading or trailing zeros: how a value and an exponent's mantissa are compared. Trimmed by index, not
 * by `/0+$/`, which retries from every zero of a long run.
 */
function significant(digits: string): string {
  let start = 0;
  let end = digits.length;
  while (start < end && digits.charCodeAt(start) === 48) start += 1;
  while (end > start && digits.charCodeAt(end - 1) === 48) end -= 1;
  return digits.slice(start, end);
}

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
  // A value of 309 digits or more is Infinity as a number, which JSON.parse also makes of 1e999: never matched by it.
  const rounded = new Set(
    numeric.filter((v) => v.text.length >= ROUNDED_FROM && Number.isFinite(v.number)).map((v) => v.number),
  );
  if (literals.length === 0) return () => false;
  return (n) => {
    if (rounded.has(Math.abs(n))) return true;
    const text = String(n).toLowerCase();
    return literals.some((l) => text.includes(l));
  };
}

const isDigit = (c: number) => c >= 48 && c <= 57;
/** Exponent digits read after the `e`: a double's exponent has at most three. */
const EXPONENT_DIGITS = 3;

/**
 * An exponent-notation number in a string that spells a digits-only value (by value, or by all its digits). A scan,
 * not a regular expression: the string comes from the upstream, and a pattern that retries from every digit of a
 * long run takes quadratic time. From each `e`, it reads back over digits and at most one point, which stops at the
 * previous `e`, so every character is read back at most once, and forward over a sign and a few digits.
 */
function exponentEcho(s: string, numeric: readonly NumericValue[]): boolean {
  if (numeric.length === 0) return false;
  // A mantissa longer than the longest value (plus a point and a leading zero) cannot spell one.
  const longest = Math.max(...numeric.map((v) => v.text.length)) + 2;
  for (let e = s.search(/[eE]/); e !== -1 && e < s.length; e += 1) {
    const c = s.charCodeAt(e);
    if (c !== 101 && c !== 69) continue;
    let start = e;
    let point = false;
    while (start > 0) {
      const before = s.charCodeAt(start - 1);
      if (isDigit(before)) start -= 1;
      else if (before === 46 && !point) {
        point = true;
        start -= 1;
      } else break;
    }
    if (start === e || e - start > longest) continue;
    let end = e + 1;
    if (s[end] === '+' || s[end] === '-') end += 1;
    const digitsFrom = end;
    while (end < s.length && end - digitsFrom < EXPONENT_DIGITS && isDigit(s.charCodeAt(end))) end += 1;
    if (end === digitsFrom) continue;
    const mantissa = significant(s.slice(start, e).replace('.', ''));
    const n = Number(s.slice(start, end));
    if (
      numeric.some(
        (v) =>
          (Number.isFinite(n) && v.number === n) || (mantissa.length >= MIN_DIGITS && mantissa === v.digits),
      )
    )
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
  let budget = DEEPER_BUDGET;
  for (const s of strings) {
    probes.push(s);
    stands.push(s);
    // Past the limits only as it is: the package undoes one level of it, and its search costs the string's length
    // times the value's for every form.
    if (s.length > DEEPER_MAX_LENGTH || s.length > budget) continue;
    const forms = deeperProbes(s);
    if (forms.length > 0) budget -= s.length;
    for (const form of forms) {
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
