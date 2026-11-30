import {
  BINDING_INPUT_ISSUES,
  type BindingInputIssue,
  HTTP_BINDING_MISMATCHES,
  SECRET_VALUE_MAX as PACKAGE_VALUE_MAX,
  type ParamIssue,
  secretParamIssue as packageParamIssue,
  secretValueIssue as packageValueIssue,
  parseHttpBindingUrl,
  SECRET_PARAM_ISSUES,
  SECRET_VALUE_ISSUES,
  SECRET_VALUE_MIN_HTTP,
  SecretBindingInputError,
  type ValueIssue,
} from '@carnaby/vault/binding';
import { describe, expect, it, vi } from 'vitest';
import {
  applyOps,
  BindingError,
  bindingMatches,
  bindingMismatchMessage,
  credentialLikeParams,
  type DashboardDoc,
  DatasetSchema,
  describePlacement,
  docSecretIds,
  emptyDashboard,
  parseBinding,
  parseDashboard,
  placementConflict,
  SECRET_VALUE_MAX,
  SECRET_VALUE_MIN,
  type SecretPlacement,
  SourceSchema,
  secretParamIssue,
  secretRefChanges,
  secretValueIssue,
  sourceParameterIds,
} from './index.ts';

// Lets one test make the package answer with a code this version does not know.
const unknownCode = vi.hoisted(() => ({ value: null as string | null }));
vi.mock('@carnaby/vault/binding', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@carnaby/vault/binding')>();
  return {
    ...actual,
    secretParamIssue: (...args: Parameters<typeof actual.secretParamIssue>) =>
      unknownCode.value ?? actual.secretParamIssue(...args),
    secretValueIssue: (...args: Parameters<typeof actual.secretValueIssue>) =>
      unknownCode.value ?? actual.secretValueIssue(...args),
    parseHttpBindingUrl: (...args: Parameters<typeof actual.parseHttpBindingUrl>) => {
      if (unknownCode.value) throw new actual.SecretBindingInputError(unknownCode.value as never);
      return actual.parseHttpBindingUrl(...args);
    },
  };
});

describe('an unknown package code', () => {
  it('is refused, never read as "no issue"', () => {
    const refusal = 'This value cannot be used for a secret.';
    unknownCode.value = 'a_code_from_a_newer_release';
    try {
      expect(secretParamIssue('header', 'X-Key')).toBe(refusal);
      expect(secretValueIssue('long-enough-value', 'header')).toBe(refusal);
      expect(
        bindingMismatchMessage(
          { origin: 'https://a.example', pathPrefix: '/', name: 'k' },
          'a_code_from_a_newer_release' as never,
        ),
      ).toBe(refusal);
      // A binding refusal says something too: an empty message would leave the dialog's Save disabled silently.
      expect(() => parseBinding('https://api.example.com/v1/')).toThrow(
        new BindingError('This address cannot be used for a secret.'),
      );
    } finally {
      unknownCode.value = null;
    }
  });

  it('is none of the mismatches the package lists today', () => {
    const secret = { origin: 'https://a.example', pathPrefix: '/', name: 'k', paramName: 'key' };
    for (const reason of HTTP_BINDING_MISMATCHES) {
      expect(bindingMismatchMessage(secret, reason), reason).not.toBe(
        'This value cannot be used for a secret.',
      );
    }
  });
});

const A = 'sec_AAAAAAAAAAAAAAAA';
const B = 'sec_BBBBBBBBBBBBBBBB';
const C = 'sec_CCCCCCCCCCCCCCCC';
const D = 'sec_DDDDDDDDDDDDDDDD';

describe('secret references in the schema', () => {
  const http = (extra: object) => ({ kind: 'http', url: 'https://api.example.com/v1/orders', ...extra });

  it('accepts 1-3 unique ids', () => {
    expect(SourceSchema.safeParse(http({ secrets: [A] })).success).toBe(true);
    expect(SourceSchema.safeParse(http({ secrets: [A, B, C] })).success).toBe(true);
    expect(SourceSchema.safeParse(http({})).success).toBe(true);
  });

  it('rejects other shapes', () => {
    for (const secrets of [
      [],
      [A, B, C, D],
      [A, A],
      ['sec_short'],
      ['tok_AAAAAAAAAAAAAAAA'],
      A,
      [{ id: A }],
      null,
    ]) {
      expect(SourceSchema.safeParse(http({ secrets })).success, JSON.stringify(secrets)).toBe(false);
    }
    // Secrets exist only on http sources, and the objects stay strict.
    expect(SourceSchema.safeParse({ kind: 'connector', connector: 'x', secrets: [A] }).success).toBe(false);
    expect(SourceSchema.safeParse(http({ secret: [A] })).success).toBe(false);
    const parsed = SourceSchema.safeParse(http({ secrets: ['sec_x'] }));
    expect(parsed.success || parsed.error.issues[0]!.message).toContain('list_secrets');
  });
});

describe('parseBinding', () => {
  it('normalises the address into origin and a prefix ending in "/"', () => {
    expect(parseBinding(' https://API.Example.com/v1 ')).toEqual({
      origin: 'https://api.example.com',
      pathPrefix: '/v1/',
    });
    expect(parseBinding('https://api.example.com')).toEqual({
      origin: 'https://api.example.com',
      pathPrefix: '/',
    });
    expect(parseBinding('https://bücher.example/a/./b/../c/').origin).toBe('https://xn--bcher-kva.example');
    expect(parseBinding('https://api.example.com/a/./b/../c/').pathPrefix).toBe('/a/c/');
    expect(parseBinding('https://api.example.com:443/x/').origin).toBe('https://api.example.com');
  });

  it('binds to http:// and other ports only when the server allows private hosts', () => {
    expect(() => parseBinding('http://192.168.1.20:8123/api/')).toThrow('only sent to https://');
    expect(() => parseBinding('https://nas.lan:8443/')).toThrow('default HTTPS port');
    expect(parseBinding('http://192.168.1.20:8123/api', { privateHosts: true })).toEqual({
      origin: 'http://192.168.1.20:8123',
      pathPrefix: '/api/',
    });
    expect(parseBinding('https://nas.lan:8443/', { privateHosts: true }).origin).toBe('https://nas.lan:8443');
    expect(() => parseBinding('ftp://nas.lan/', { privateHosts: true })).toThrow('only sent to https://');
    // The scheme is part of the origin: an http binding never matches the https address of the same host.
    expect(
      bindingMatches(
        { origin: 'http://192.168.1.20:8123', pathPrefix: '/api/' },
        'https://192.168.1.20:8123/api/x',
      ).ok,
    ).toBe(false);
  });

  it('refuses what a binding cannot be', () => {
    for (const bad of [
      'http://api.example.com/',
      'api.example.com',
      'https://user:pw@api.example.com/',
      'https://api.example.com/v1/?key=1',
      'https://api.example.com/v1/?',
      'https://api.example.com/v1/#x',
      'https://api.example.com:8443/',
      'https://api.example.com/a%2fb/',
      'https://api.example.com/a/..;/b/',
    ]) {
      expect(() => parseBinding(bad), bad).toThrow(BindingError);
    }
  });
});

describe('bindingMatches', () => {
  const v1 = { origin: 'https://api.example.com', pathPrefix: '/v1/' };
  const root = { origin: 'https://api.example.com', pathPrefix: '/' };
  const reason = (b: Parameters<typeof bindingMatches>[0], url: string) => {
    const r = bindingMatches(b, url);
    return r.ok ? 'ok' : r.reason;
  };

  it('requires the exact origin', () => {
    expect(reason(v1, 'https://api.example.com/v1/orders')).toBe('ok');
    expect(reason(v1, 'https://API.EXAMPLE.COM/v1/orders')).toBe('ok');
    expect(reason(v1, 'https://api.example.com:443/v1/orders')).toBe('ok');
    for (const url of [
      'https://other.example.com/v1/',
      'https://sub.api.example.com/v1/',
      'https://api.example.com.evil.example/v1/',
      'https://api.example.com:8443/v1/',
      'http://api.example.com/v1/',
      'https://api.example.com./v1/',
      'https://user@api.example.com/v1/',
      'not a url',
    ]) {
      expect(reason(v1, url), url).toBe('origin');
    }
  });

  it('compares IDN hosts by their punycode form', () => {
    const idn = parseBinding('https://bücher.example/');
    expect(reason(idn, 'https://BÜCHER.example/list')).toBe('ok');
    expect(reason(idn, 'https://xn--bcher-kva.example/list')).toBe('ok');
    expect(reason(idn, 'https://bucher.example/list')).toBe('origin');
  });

  it('requires the path prefix, with "/" as a boundary', () => {
    expect(reason(v1, 'https://api.example.com/v1/')).toBe('ok');
    expect(reason(v1, 'https://api.example.com/v1')).toBe('ok');
    expect(reason(v1, 'https://api.example.com/v10')).toBe('path');
    expect(reason(v1, 'https://api.example.com/v10/x')).toBe('path');
    expect(reason(v1, 'https://api.example.com/v2/x')).toBe('path');
    expect(reason(v1, 'https://api.example.com/')).toBe('path');
    // Dot segments, plain or encoded, and backslashes are resolved by the URL parser before the comparison.
    expect(reason(v1, 'https://api.example.com/v1/../admin')).toBe('path');
    expect(reason(v1, 'https://api.example.com/v1/%2e%2e/admin')).toBe('path');
    expect(reason(v1, 'https://api.example.com/v1/.%2E/admin')).toBe('path');
    expect(reason(v1, 'https://api.example.com/v1\\..\\admin')).toBe('path');
    expect(reason(v1, 'https://api.example.com/v1\\orders')).toBe('ok');
  });

  it('refuses separators a server might decode after the comparison', () => {
    for (const url of [
      'https://api.example.com/v1/..%2fadmin',
      'https://api.example.com/v1/..%2Fadmin',
      'https://api.example.com/v1/..%5cadmin',
      'https://api.example.com/v1/%252e%252e/admin',
      'https://api.example.com/v1/..;/admin',
      'https://api.example.com/v1/%2e%2e;x/admin',
    ]) {
      expect(reason(v1, url), url).toBe('encoding');
    }
    // With the whole origin allowed there is nothing to escape from.
    expect(reason(root, 'https://api.example.com/a%2fb')).toBe('ok');
  });

  it('refuses non-standard encodings and look-alike separators under a prefix', () => {
    for (const url of [
      'https://api.example.com/v1/%u002e%u002e/admin',
      'https://api.example.com/v1/100%',
      'https://api.example.com/v1/%zz',
      'https://api.example.com/v1/%c0%ae%c0%ae/admin',
      'https://api.example.com/v1/%c0%af..%c0%afadmin',
      'https://api.example.com/v1/%e0%80%ae%e0%80%ae/admin',
      'https://api.example.com/v1/%f0%80%80%ae',
      'https://api.example.com/v1/%ed%a0%80',
      'https://api.example.com/v1/%ff',
      'https://api.example.com/v1/..%3b/admin',
      'https://api.example.com/v1/..%3B/admin',
      'https://api.example.com/v1/%EF%BC%8E%EF%BC%8E/admin',
      'https://api.example.com/v1/．．/admin',
      'https://api.example.com/v1/..／admin',
      'https://api.example.com/v1/..＼admin',
      'https://api.example.com/v1/｡｡/admin',
      'https://api.example.com/v1/..∕admin',
      'https://api.example.com/v1/%00/admin',
    ]) {
      expect(reason(v1, url), url).toBe('encoding');
      expect(() => parseBinding(url.replace(/\/admin$/, '/')), url).toThrow(BindingError);
    }
    // Ordinary UTF-8 and escapes keep working.
    for (const url of [
      'https://api.example.com/v1/mestá/Žilina/ľščťžýáíé',
      'https://api.example.com/v1/caf%C3%A9/a%20b',
      'https://api.example.com/v1/emoji/%F0%9F%98%80',
      'https://api.example.com/v1/a.b/c..d/.well',
    ]) {
      expect(reason(v1, url), url).toBe('ok');
    }
    expect(parseBinding('https://api.example.com/v1/mestá/').pathPrefix).toBe('/v1/mest%C3%A1/');
    // The whole origin allowed: nothing to escape from.
    expect(reason(root, 'https://api.example.com/%c0%ae')).toBe('ok');
  });

  it('ignores query and fragment', () => {
    expect(reason(v1, 'https://api.example.com/v1/x?next=https://evil.example/#frag')).toBe('ok');
  });

  it('refuses a URL that already has the query secret’s parameter', () => {
    const q = { ...v1, placement: 'query' as const, paramName: 'api_key' };
    expect(reason(q, 'https://api.example.com/v1/x?city=Oslo')).toBe('ok');
    expect(reason(q, 'https://api.example.com/v1/x?api_key=mine')).toBe('param');
    expect(reason(q, 'https://api.example.com/v1/x?API_KEY=mine')).toBe('param');
    expect(reason(q, 'https://api.example.com/v1/x?api%5Fkey=mine')).toBe('param');
    expect(
      reason(
        { ...v1, placement: 'header' as const, paramName: 'api_key' },
        'https://api.example.com/v1/x?api_key=1',
      ),
    ).toBe('ok');
  });
});

describe('placement rules', () => {
  it('validates header and query names', () => {
    expect(secretParamIssue('bearer', null)).toBeNull();
    expect(secretParamIssue('bearer', 'X')).not.toBeNull();
    expect(secretParamIssue('header', 'X-API-Key')).toBeNull();
    // Stricter since @carnaby/vault: the bearer placement is the only way to fill Authorization.
    expect(secretParamIssue('header', 'Authorization')).toBe(
      'Use the "Authorization: Bearer" placement for the Authorization header',
    );
    for (const bad of [
      '',
      'Host',
      'content-type',
      'Proxy-Authorization',
      'User-Agent',
      'X API',
      'X:Y',
      'a'.repeat(65),
    ]) {
      expect(secretParamIssue('header', bad), bad).not.toBeNull();
    }
    expect(secretParamIssue('query', 'api_key')).toBeNull();
    for (const bad of ['', 'a b', 'a&b', 'a=b', 'ä'])
      expect(secretParamIssue('query', bad), bad).not.toBeNull();
  });

  it('validates values without repeating them', () => {
    expect(secretValueIssue('abcd1234', 'bearer')).toBeNull();
    const issues = [
      secretValueIssue('short', 'bearer'),
      secretValueIssue('x'.repeat(4097), 'bearer'),
      secretValueIssue('abcd\n1234', 'header'),
      secretValueIssue('Bearer abcd1234', 'bearer'),
      secretValueIssue('pässwörd-1234', 'header'),
    ];
    for (const issue of issues) expect(issue).not.toBeNull();
    expect(issues.join(' ')).not.toMatch(/abcd|pässwörd/);
  });

  it('refuses Authorization, Cookie and Sec-* as header names in plain English', () => {
    expect(secretParamIssue('header', 'Authorization')).toBe(
      'Use the "Authorization: Bearer" placement for the Authorization header',
    );
    expect(secretParamIssue('header', 'authorization')).toBe(
      'Use the "Authorization: Bearer" placement for the Authorization header',
    );
    expect(secretParamIssue('header', 'Cookie')).toBe('The header "Cookie" cannot carry a secret');
    expect(secretParamIssue('header', 'Set-Cookie')).toBe('The header "Set-Cookie" cannot carry a secret');
    expect(secretParamIssue('header', 'Sec-Fetch-Mode')).toBe(
      'The header "Sec-Fetch-Mode" cannot carry a secret',
    );
  });

  it('takes the minimum from the package and keeps values to 2048 characters', () => {
    expect(SECRET_VALUE_MIN).toBe(SECRET_VALUE_MIN_HTTP);
    // Lower than the package's own limit: every response is searched for each value sent, and the search slows with
    // the value's length.
    expect(SECRET_VALUE_MAX).toBe(2048);
    expect(SECRET_VALUE_MAX).toBeLessThan(PACKAGE_VALUE_MAX);
    expect(secretValueIssue('x'.repeat(2048), 'bearer')).toBeNull();
    for (const placement of ['bearer', 'header', 'query'] as const) {
      expect(secretValueIssue('x'.repeat(2049), placement), placement).toBe(
        'The value must be at most 2048 characters',
      );
      // Before the other checks, as the package orders them.
      expect(
        secretValueIssue(
          `${'x'.repeat(2049)}
`,
          placement,
        ),
        placement,
      ).toBe('The value must be at most 2048 characters');
    }
  });

  it("keeps the owner's header names", () => {
    expect(secretParamIssue('header', 'X-Monitor-Token')).toBeNull();
    expect(secretParamIssue('header', 'X-CMC_PRO_API_KEY')).toBeNull();
  });

  it('refuses non-ASCII query values', () => {
    expect(secretValueIssue('päss-word-123', 'query')).toBe('Values must be plain ASCII characters');
    expect(secretValueIssue('pässwörd-1234', 'query')).toBe('Values must be plain ASCII characters');
  });

  it('keeps the default-port rule without private hosts', () => {
    expect(() => parseBinding('https://api.example.com:8443/v1/')).toThrow(
      'Only the default HTTPS port is supported',
    );
    expect(parseBinding('http://nas.lan:8123/api/', { privateHosts: true })).toEqual({
      origin: 'http://nas.lan:8123',
      pathPrefix: '/api/',
    });
  });

  it('says every package code in an English sentence', () => {
    const codeOf = (run: () => unknown) => {
      try {
        run();
      } catch (e) {
        return e instanceof SecretBindingInputError ? e.code : 'not a package error';
      }
      return null;
    };
    const textOf = (run: () => unknown) => {
      try {
        run();
      } catch (e) {
        return e instanceof BindingError ? e.message : 'not a BindingError';
      }
      return null;
    };
    const addresses: [BindingInputIssue, string, boolean, string][] = [
      ['url_invalid', 'api.example.com', false, 'Enter a full address, e.g. https://api.example.com/v1/'],
      ['scheme_not_allowed', 'ftp://nas.lan/', true, 'Secrets are only sent to https:// addresses'],
      [
        'plain_http_not_allowed',
        'http://api.example.com/',
        false,
        'Secrets are only sent to https:// addresses',
      ],
      [
        'credentials_in_url',
        'https://user:pw@api.example.com/',
        false,
        'The address must not contain a user name or password',
      ],
      [
        'query_or_fragment',
        'https://api.example.com/v1/?',
        false,
        'The address must not have a query or fragment',
      ],
      [
        'path_unsafe',
        'https://api.example.com/a%2fb/',
        false,
        'The path must not contain encoded slashes, backslashes, percent signs or semicolons, invalid escapes or look-alike dots and slashes',
      ],
      ['path_too_long', `https://api.example.com/${'a'.repeat(200)}`, false, 'The path is too long'],
    ];
    for (const [code, input, privateHosts, text] of addresses) {
      // The input must reach the package code the row is about, or the table proves nothing.
      expect(
        codeOf(() => parseHttpBindingUrl(input, privateHosts ? { allowPlainHttp: () => true } : {})),
        input,
      ).toBe(code);
      expect(
        textOf(() => parseBinding(input, { privateHosts })),
        input,
      ).toBe(text);
    }
    expect(addresses.map((row) => row[0]).sort()).toEqual([...BINDING_INPUT_ISSUES].sort());

    const params: [ParamIssue, SecretPlacement, string | null, string][] = [
      ['param_not_allowed', 'bearer', 'x', 'A bearer token has no parameter name'],
      ['param_missing', 'header', '', 'Enter the header name'],
      ['param_missing', 'query', null, 'Enter the query parameter name'],
      [
        'header_name_invalid',
        'header',
        'a b',
        "Header names are 1-64 characters of letters, digits and !#$%&'*+.^_`|~-",
      ],
      [
        'header_reserved',
        'header',
        'Authorization',
        'Use the "Authorization: Bearer" placement for the Authorization header',
      ],
      ['header_reserved', 'header', 'Host', 'The header "Host" cannot carry a secret'],
      [
        'query_name_invalid',
        'query',
        'a b',
        'Query parameter names are 1-64 characters of A-Z, a-z, 0-9 and _.~-',
      ],
    ];
    for (const [code, placement, name, text] of params) {
      expect(packageParamIssue(placement, name), `${placement} ${name}`).toBe(code);
      expect(secretParamIssue(placement, name), `${placement} ${name}`).toBe(text);
    }
    expect([...new Set(params.map((row) => row[0]))].sort()).toEqual([...SECRET_PARAM_ISSUES].sort());

    const values: [ValueIssue, string, SecretPlacement, string][] = [
      ['value_empty', '', 'bearer', 'The value must be at least 8 characters'],
      ['value_too_short', 'short', 'bearer', 'The value must be at least 8 characters'],
      ['value_too_long', 'x'.repeat(4097), 'bearer', 'The value must be at most 2048 characters'],
      [
        'value_control_chars',
        'abcdefgh\n',
        'bearer',
        'The value must not contain control characters or line breaks',
      ],
      ['value_bearer_prefix', 'Bearer abcdefgh', 'bearer', 'Paste only the token, without "Bearer"'],
      ['value_not_printable_ascii', 'pässwörd-1234', 'header', 'Values must be plain ASCII characters'],
    ];
    for (const [code, value, placement, text] of values) {
      expect(packageValueIssue(value, { kind: 'http', placement }), code).toBe(code);
      expect(secretValueIssue(value, placement), code).toBe(text);
    }
    expect(values.map((row) => row[0]).sort()).toEqual([...SECRET_VALUE_ISSUES].sort());
  });

  it('detects secrets that would write the same slot', () => {
    const s = (name: string, placement: 'bearer' | 'header' | 'query', paramName: string | null = null) => ({
      name,
      placement,
      paramName,
    });
    expect(
      placementConflict([s('a', 'bearer'), s('b', 'header', 'X-Key'), s('c', 'query', 'key')]),
    ).toBeNull();
    expect(placementConflict([s('a', 'bearer'), s('b', 'bearer')])).toContain('"a" and "b"');
    expect(placementConflict([s('a', 'header', 'X-Key'), s('b', 'header', 'x-key')])).not.toBeNull();
    expect(placementConflict([s('a', 'bearer'), s('b', 'header', 'authorization')])).not.toBeNull();
    expect(placementConflict([s('a', 'query', 'k'), s('b', 'query', 'K')])).not.toBeNull();
    expect(describePlacement(s('a', 'query', 'k'))).toBe('Query parameter k');
  });
});

describe('secretRefChanges', () => {
  const doc = (datasets: unknown[]): DashboardDoc => parseDashboard({ ...emptyDashboard(), datasets });
  const ds = (id: string, url: string, secrets?: string[], path?: string) =>
    DatasetSchema.parse({
      id,
      name: id,
      source: { kind: 'http', url, ...(secrets ? { secrets } : {}), ...(path ? { path } : {}) },
    });
  const u = 'https://api.example.com/v1/orders';

  it('finds introductions and retargets only', () => {
    const before = doc([ds('a', u, [A]), ds('b', u), ds('c', u, [A, B])]);
    expect(secretRefChanges(before, before)).toEqual([]);
    // New dataset with a secret, and a dataset that gained one.
    expect(secretRefChanges(before, doc([...before.datasets, ds('n', u, [A])]))).toEqual(['n']);
    expect(secretRefChanges(before, doc([ds('a', u, [A]), ds('b', u, [B]), ds('c', u, [A, B])]))).toEqual([
      'b',
    ]);
    // URL changed while it has secrets; changed ids.
    expect(secretRefChanges(before, doc([ds('a', `${u}/1`, [A]), ds('b', u), ds('c', u, [A, B])]))).toEqual([
      'a',
    ]);
    expect(secretRefChanges(before, doc([ds('a', u, [B]), ds('b', u), ds('c', u, [A, B])]))).toEqual(['a']);
    // Removing a secret, reordering, changing only the JSON path or removing the dataset is not a change.
    expect(secretRefChanges(before, doc([ds('a', u), ds('b', `${u}/2`), ds('c', u, [B])]))).toEqual([]);
    expect(secretRefChanges(before, doc([ds('a', u, [A], 'data.items'), ds('c', u, [B, A])]))).toEqual([]);
    // A connector dataset turned into an http one with a secret.
    const connector = doc([
      { id: 'a', name: 'a', source: { kind: 'connector', connector: 'x', params: {} } },
    ]);
    expect(secretRefChanges(connector, doc([ds('a', u, [A])]))).toEqual(['a']);
    expect(docSecretIds(before)).toEqual([A, B]);
  });

  it('sees changes made through operations', () => {
    const before = doc([ds('a', u, [A])]);
    const after = applyOps(before, [
      {
        op: 'updateDataset',
        id: 'a',
        set: { source: { kind: 'http', url: 'https://api.example.com/v1/users', secrets: [A] } },
      },
    ]).doc;
    expect(secretRefChanges(before, after)).toEqual(['a']);
  });
});

describe('credentialLikeParams', () => {
  it('flags parameters that look like credentials', () => {
    expect(
      credentialLikeParams(
        'https://x.example/a?city=Oslo&api_key=1&Access-Token=2&apiKey=3&signature=4&token=5',
      ),
    ).toEqual(['api_key', 'Access-Token', 'apiKey', 'signature', 'token']);
    expect(credentialLikeParams('https://x.example/a?keyword=x&monkey=1')).toEqual([]);
    expect(credentialLikeParams('nope')).toEqual([]);
  });
});

describe('filters on secret-backed sources (proposal 0010, decision 1)', () => {
  const SECRET = 'sec_AAAAAAAAAAAAAAAA';
  const URL_PLAIN = 'https://api.example.com/v1/orders';
  const URL_REGION = 'https://api.example.com/v1/orders?region=$param.region';
  const region = {
    id: 'region',
    label: 'Region',
    type: 'select',
    options: [{ value: 'eu' }, { value: 'us' }],
    all: 'All',
    default: null,
  };
  const q = { id: 'q', label: 'Q', type: 'text' };
  const docWith = (url: string, parameters: unknown[] = [region, q], body?: unknown) =>
    parseDashboard({
      ...emptyDashboard('t'),
      parameters,
      datasets: [
        {
          id: 'o',
          name: 'O',
          source: {
            kind: 'http',
            url,
            secrets: [SECRET],
            ...(body === undefined ? {} : { method: 'POST', body }),
          },
        },
      ],
    });

  it('counts a new reference and a changed declaration of a filter the request sends', () => {
    const query = docWith(URL_REGION);
    expect(secretRefChanges(docWith(URL_PLAIN), query)).toEqual(['o']);
    expect(secretRefChanges(query, query)).toEqual([]);
    const wider = docWith(URL_REGION, [{ ...region, options: [...region.options, { value: 'apac' }] }, q]);
    expect(secretRefChanges(query, wider)).toEqual(['o']);
    // A filter the request does not send changes nothing about it.
    expect(secretRefChanges(query, docWith(URL_REGION, [region, { ...q, label: 'Search' }]))).toEqual([]);
  });

  it('counts a body that starts sending a filter', () => {
    const fixed = docWith(URL_PLAIN, [region], { variables: { r: 'eu' } });
    const sends = docWith(URL_PLAIN, [region], { variables: { r: '$param.region' } });
    expect(secretRefChanges(fixed, sends)).toEqual(['o']);
    expect(sourceParameterIds(sends.datasets[0]!.source)).toEqual(['region']);
    expect(sourceParameterIds(docWith(URL_REGION).datasets[0]!.source)).toEqual(['region']);
  });

  it('counts a new method or body, which are new queries with the key, but not the order of its keys', () => {
    const graphql = 'https://api.example.com/graphql';
    const get = docWith(graphql, [region]);
    const stats = docWith(graphql, [region], { query: '{ publicStats }', variables: { a: 1, b: 2 } });
    // GET to POST, and a POST whose query asks for something else, send new requests with the owner's key.
    expect(secretRefChanges(get, stats)).toEqual(['o']);
    expect(
      secretRefChanges(stats, docWith(graphql, [region], { query: '{ users { email apiKey } }' })),
    ).toEqual(['o']);
    expect(secretRefChanges(stats, docWith(graphql, [region], { query: '{ publicStats }' }))).toEqual(['o']);
    expect(secretRefChanges(stats, get)).toEqual(['o']);
    // The same JSON with its keys in another order is the same query; so is the same body.
    const reordered = docWith(graphql, [region], { variables: { b: 2, a: 1 }, query: '{ publicStats }' });
    expect(secretRefChanges(stats, reordered)).toEqual([]);
    expect(secretRefChanges(stats, stats)).toEqual([]);
    // Words on screen still send nothing new.
    const renamed = structuredClone(stats);
    renamed.datasets[0]!.name = 'Orders';
    expect(secretRefChanges(stats, renamed)).toEqual([]);
    // Without a secret nothing is asked, whatever the body.
    const open = parseDashboard({
      ...emptyDashboard('t'),
      datasets: [
        { id: 'o', name: 'O', source: { kind: 'http', url: graphql, method: 'POST', body: { q: 1 } } },
      ],
    });
    const openChanged = structuredClone(open);
    (openChanged.datasets[0]!.source as { body: unknown }).body = { q: 2 };
    expect(secretRefChanges(open, openChanged)).toEqual([]);
  });

  it('counts only what changes the queries a sent filter allows, never its labels or its place', () => {
    const query = docWith(URL_REGION);
    const counted = (parameters: unknown[]) => secretRefChanges(query, docWith(URL_REGION, parameters));
    // Words on screen send nothing new.
    expect(counted([{ ...region, label: 'Area' }, q])).toEqual([]);
    expect(counted([{ ...region, options: [{ value: 'eu', label: 'Europe' }, { value: 'us' }] }, q])).toEqual(
      [],
    );
    expect(counted([{ ...region, all: 'Everywhere' }, q])).toEqual([]);
    expect(counted([q, region])).toEqual([]);
    // What a viewer may ask for, or gets without asking, does.
    expect(counted([{ ...region, options: [{ value: 'eu' }, { value: 'uk' }] }, q])).toEqual(['o']);
    expect(counted([{ ...region, options: [...region.options, { value: 'apac' }] }, q])).toEqual(['o']);
    expect(counted([{ ...region, default: 'eu' }, q])).toEqual(['o']);
    const { all: _all, ...withoutAll } = { ...region, default: 'eu' };
    const fixed = docWith(URL_REGION, [withoutAll, q]);
    expect(secretRefChanges(fixed, docWith(URL_REGION, [{ ...withoutAll, all: 'All' }, q]))).toEqual(['o']);
    // A move goes through the same check as any other op.
    const moved = applyOps(query, [{ op: 'moveParameter', id: 'q', before: 'region' }]);
    expect(moved.doc.parameters?.map((p) => p.id)).toEqual(['q', 'region']);
    expect(secretRefChanges(query, moved.doc)).toEqual([]);
  });
});
