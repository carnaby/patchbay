/**
 * The layer over @carnaby/safe-fetch: how its errors become patchbay's HttpError (status, English text, lasting), what
 * the layer sends, and the limits it passes on. The guard itself (address ranges, DNS modes, redirect mechanics) is
 * tested in kit. Every upstream is a fake server on 127.0.0.1, reached with `127.0.0.1` listed; names resolve through
 * `fakeResolver`, never through real DNS.
 */
import { randomBytes } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import {
  type CredentialProvider,
  parsePrivateHosts,
  SAFE_FETCH_ERROR_CODES,
  SAFE_FETCH_ERROR_REASONS,
  SafeFetchError,
  type SafeFetchErrorCode,
} from '@carnaby/safe-fetch';
import {
  SecretBindingError,
  SecretNotFoundError,
  SecretsDisabledError,
  SecretUnreadableError,
  staticHttpCredential,
} from '@carnaby/vault';
import { createCanary, type FakeServer, fakeResolver, startFakeServer } from '@carnaby/vault/testing';
import { CREDENTIAL_ERRORS, MAX_SECRETS_PER_SOURCE, SECRET_VALUE_MAX } from '@patchbay/core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { HttpError } from './errors.ts';

// A secret error code a later vault release could add: the installed `isSecretError` must accept it, as that
// release's own would.
const NEWER_SECRET_CODE = 'SECRET_FROM_A_NEWER_RELEASE';
vi.mock('@carnaby/vault', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@carnaby/vault')>();
  return {
    ...actual,
    isSecretError: (e: unknown) =>
      actual.isSecretError(e) || (e instanceof Error && 'code' in e && e.code === NEWER_SECRET_CODE),
  };
});

import {
  type Credential,
  checkUrl,
  type FailureContext,
  safeFetchJson,
  safeFetchText,
  toHttpError,
  URL_MESSAGES,
} from './safe-fetch.ts';
import { APP_VERSION, USER_AGENT } from './version.ts';

const provider: CredentialProvider = async () => {
  throw new Error('not called by toHttpError');
};

const ctx: FailureContext = {
  privateHosts: false,
  maxBytes: 5 * 1024 * 1024,
  hop: 0,
  credentials: [],
};

const BS = String.fromCharCode(92);
const phpSlash = (s: string) => s.split('/').join(`${BS}/`);
const unicode = (v: string) =>
  [...v].map((c) => `${BS}u${c.charCodeAt(0).toString(16).padStart(4, '0')}`).join('');

/**
 * Spellings of an echoed value in a response, as an API's request dump might hold it, each inside the bound
 * @carnaby/safe-fetch documents ("What is redacted" in its README). The fake upstream puts each in a string of a JSON
 * body, which the package decodes first, so a JSON document kept in that string is one level it covers. Spellings past
 * the bound (encoded twice or more, digits in exponent notation inside a string) are the package's contract to list,
 * not this layer's: patchbay adds no search of its own.
 */
const SPELLINGS: Record<string, (value: string) => string> = {
  // The value as it is, under an upper-case content type: the package reads the body as JSON whatever the type.
  upperTypeRaw: (v) => v,
  // In another letter case, as a log that upper-cases a header line holds it.
  upperCase: (v) => `AUTHORIZATION: BEARER ${v.toUpperCase()}`,
  // URL-encoded once, in a logged request line.
  urlEncoded: (v) => `GET /v1/items?key=${encodeURIComponent(v)}`,
  // Form-encoded: a space becomes "+".
  formEncoded: (v) => new URLSearchParams({ key: v }).toString(),
  // A JSON document kept in a string by an encoder that escapes "/" (PHP).
  jsonInString: (v) => phpSlash(JSON.stringify({ token: v })),
  // Every character as \u00XX.
  unicodeEscaped: (v) => `{"token":"${unicode(v)}"}`,
  // A URL with the value URL-encoded, in such a document.
  urlInJson: (v) => phpSlash(JSON.stringify({ url: `https://api.example/v1?key=${encodeURIComponent(v)}` })),
  // Basic auth as a request dump shows it: the value inside a longer base64 string.
  basicAuth: (v) => `Basic ${Buffer.from(`user:${v}`).toString('base64')}`,
  // A whole body whose only number is a digits-only value in exponent notation.
  exponent: (v) => `{"items":[{"echo":${Number(v).toExponential()}}]}`,
};

const fail = (code: SafeFetchErrorCode, hop = 0, phase: 'url' | 'dns' | 'connect' | 'response' = 'url') =>
  new SafeFetchError(code, 'a package message', { hop, phase, host: 'a.lan' });

describe('toHttpError', () => {
  it('invalid_url on the address as written: 400 with patchbay text by reason, lasting', () => {
    for (const [reason, message] of [
      ['malformed', 'Invalid URL'],
      ['scheme', 'Only https:// URLs are allowed'],
      ['credentials', 'URLs with credentials are not allowed'],
      ['request_object', 'Invalid URL'],
    ] as const) {
      expect(
        toHttpError(
          new SafeFetchError('invalid_url', 'a package message', { hop: 0, phase: 'url', reason }),
          ctx,
        ),
        reason,
      ).toMatchObject({ status: 400, message, lasting: true });
    }
  });

  it('invalid_url on a redirect target: the redirect sentence, transient', () => {
    expect(
      toHttpError(
        new SafeFetchError('invalid_url', 'a package message', { hop: 1, phase: 'url', reason: 'scheme' }),
        { ...ctx, hop: 1 },
      ),
    ).toMatchObject({ status: 502, message: URL_MESSAGES.redirectRefused, lasting: false });
  });

  it('has its own text for every code and every reason the package can report', () => {
    // The tables are exhaustive by type; this keeps a code that falls through to the generic text visible.
    const generic = new Set(['aborted', 'connection_lost', 'failed']);
    for (const code of SAFE_FETCH_ERROR_CODES) {
      const e = toHttpError(fail(code), ctx);
      expect(e, code).toBeInstanceOf(HttpError);
      expect(e.message === 'Request failed', code).toBe(generic.has(code));
    }
    const texts = new Set<string>();
    for (const reason of SAFE_FETCH_ERROR_REASONS) {
      const code = ['bad_location', 'downgrade', 'method'].includes(reason)
        ? 'redirect_rejected'
        : 'invalid_url';
      // On the address as written: after a redirect every refused address reads the same.
      const hop = code === 'invalid_url' ? 0 : 1;
      const e = toHttpError(new SafeFetchError(code, 'x', { hop, phase: 'url', reason }), ctx);
      expect(e.message, reason).not.toBe('Request failed');
      texts.add(e.message);
    }
    // request_object shares the malformed text: patchbay always passes a URL string.
    expect(texts.size).toBe(SAFE_FETCH_ERROR_REASONS.length - 1);
  });

  it('plain_http_not_allowed without a list: the https-only text that names the setting', () => {
    expect(toHttpError(fail('plain_http_not_allowed'), ctx)).toMatchObject({
      status: 400,
      message: URL_MESSAGES.httpOff,
      lasting: true,
    });
    expect(toHttpError(fail('plain_http_not_allowed', 1), ctx)).toMatchObject({ lasting: false });
  });

  it('plain_http_not_allowed and port_not_allowed with a list: the host is not covered', () => {
    for (const code of ['plain_http_not_allowed', 'port_not_allowed'] as const) {
      expect(toHttpError(fail(code), { ...ctx, privateHosts: true }), code).toMatchObject({
        status: 400,
        message: URL_MESSAGES.notListed('a.lan'),
        lasting: true,
      });
      expect(toHttpError(fail(code, 2), { ...ctx, privateHosts: true }), code).toMatchObject({
        lasting: false,
      });
    }
  });

  it('port_not_allowed without a list: the default-port text', () => {
    expect(toHttpError(fail('port_not_allowed'), ctx)).toMatchObject({
      status: 400,
      message: URL_MESSAGES.portOff,
      lasting: true,
    });
  });

  it('blocked_address without a list: private networks are refused; a DNS answer is transient', () => {
    expect(toHttpError(fail('blocked_address'), ctx)).toMatchObject({
      status: 400,
      message: URL_MESSAGES.privateOff,
      lasting: true,
    });
    expect(toHttpError(fail('blocked_address', 0, 'dns'), ctx)).toMatchObject({
      status: 400,
      message: URL_MESSAGES.privateOff,
      lasting: false,
    });
  });

  it('blocked_address with a list: the host is not covered, lasting only for the URL as written', () => {
    expect(
      toHttpError(new SafeFetchError('blocked_address', 'x', { hop: 0, phase: 'dns', host: 'a.lan' }), {
        ...ctx,
        privateHosts: true,
      }),
    ).toMatchObject({ status: 400, message: URL_MESSAGES.notListed('a.lan'), lasting: false });
    expect(toHttpError(fail('blocked_address'), { ...ctx, privateHosts: true })).toMatchObject({
      message: URL_MESSAGES.notListed('a.lan'),
      lasting: true,
    });
  });

  it('plain_http_not_allowed and port_not_allowed from the DNS answer: the host is not covered, transient', () => {
    // With a list, a name over plain http or on another port that resolves to a public address.
    for (const code of ['plain_http_not_allowed', 'port_not_allowed'] as const) {
      expect(toHttpError(fail(code, 0, 'dns'), { ...ctx, privateHosts: true }), code).toMatchObject({
        status: 400,
        message: URL_MESSAGES.notListed('a.lan'),
        lasting: false,
      });
    }
  });

  it('redirect_rejected of a POST: the body is not resent', () => {
    // The package reports a POST's redirect on the hop that answered it, in phase response.
    const e = toHttpError(
      new SafeFetchError('redirect_rejected', 'x', { hop: 0, phase: 'response', reason: 'method' }),
      ctx,
    );
    expect(e).toMatchObject({ status: 502, message: URL_MESSAGES.postRedirect, lasting: false });
  });

  it('redirect_rejected of a GET: its own text for a bad Location and for a downgrade', () => {
    expect(
      toHttpError(
        new SafeFetchError('redirect_rejected', 'x', { hop: 1, phase: 'url', reason: 'bad_location' }),
        ctx,
      ),
    ).toMatchObject({ status: 502, message: URL_MESSAGES.badRedirect, lasting: false });
    expect(
      toHttpError(
        new SafeFetchError('redirect_rejected', 'x', { hop: 1, phase: 'url', reason: 'downgrade' }),
        ctx,
      ),
    ).toMatchObject({ status: 502, message: URL_MESSAGES.downgrade, lasting: false });
  });

  it('too_many_redirects, too_large and timeout: 502 with their texts, transient', () => {
    expect(toHttpError(fail('too_many_redirects', 0, 'response'), ctx)).toMatchObject({
      status: 502,
      message: 'Too many redirects',
      lasting: false,
    });
    expect(toHttpError(fail('too_large', 0, 'response'), ctx)).toMatchObject({
      status: 502,
      message: 'Response larger than 5 MB',
      lasting: false,
    });
    expect(toHttpError(fail('too_large', 0, 'response'), { ...ctx, maxBytes: 64 * 1024 }).message).toBe(
      'Response larger than 64 KB',
    );
    expect(toHttpError(fail('timeout', 1, 'connect'), ctx)).toMatchObject({
      status: 502,
      message: 'Request timed out',
      lasting: false,
    });
  });

  it('aborted, connect_failed, connection_lost and failed: the request failed', () => {
    for (const code of ['aborted', 'connection_lost', 'failed'] as const) {
      expect(toHttpError(fail(code, 0, 'response'), ctx), code).toMatchObject({
        status: 502,
        message: 'Request failed',
        lasting: false,
      });
    }
    expect(toHttpError(fail('connect_failed', 0, 'connect'), ctx)).toMatchObject({
      status: 502,
      message: 'Request failed: could not connect',
      lasting: false,
    });
    // A failure before any connection is still the upstream's: never lasting, whatever the phase.
    expect(toHttpError(fail('failed', 0, 'url'), ctx)).toMatchObject({ status: 502, lasting: false });
  });

  it('SecretBindingError on the first hop: the address the user wrote, lasting', () => {
    expect(
      toHttpError(new SecretBindingError('sec_1', 'http://127.0.0.1:1/v2/x', 'http · …'), ctx),
    ).toMatchObject({ status: 400, message: CREDENTIAL_ERRORS.bound, lasting: true });
  });

  it('SecretBindingError after a redirect: names the binding, never the target', () => {
    const e = toHttpError(new SecretBindingError('sec_1', 'http://127.0.0.1:1/x', 'http · …'), {
      ...ctx,
      hop: 2,
      credentials: [{ id: 'sec_1', revision: 1, label: 'http://127.0.0.1:9/v1/', provider }],
    });
    expect(e).toMatchObject({
      status: 502,
      message:
        'The API redirected to another address. Credentials are only sent to http://127.0.0.1:9/v1/, so the request was stopped.',
      lasting: false,
    });
    // A ref the layer did not send (cannot happen today) still never shows the package's message.
    const unknown = toHttpError(new SecretBindingError('sec_9', 'http://127.0.0.1:1/x', 'http · …'), {
      ...ctx,
      hop: 1,
    });
    expect(unknown).toMatchObject({ status: 502, lasting: false });
    expect(unknown.message).not.toContain('127.0.0.1');
  });

  it('SecretUnreadableError, SecretNotFoundError and SecretsDisabledError: lasting 403s', () => {
    expect(toHttpError(new SecretUnreadableError('sec_1'), ctx)).toMatchObject({
      status: 403,
      message: CREDENTIAL_ERRORS.undecryptable,
      lasting: true,
    });
    expect(toHttpError(new SecretNotFoundError('sec_1'), { ...ctx, hop: 1 })).toMatchObject({
      status: 403,
      message: CREDENTIAL_ERRORS.unavailable,
      lasting: true,
    });
    expect(toHttpError(new SecretsDisabledError(), ctx)).toMatchObject({
      status: 403,
      message: CREDENTIAL_ERRORS.off,
      lasting: true,
    });
  });

  it('a reason or code from a newer package release still gets a sentence', () => {
    // Exhaustive by type only against the installed version; a ^0.1.x update can add one without a typecheck.
    const reason = 'a_reason_from_a_newer_release' as never;
    expect(
      toHttpError(new SafeFetchError('invalid_url', 'x', { hop: 0, phase: 'url', reason }), ctx),
    ).toMatchObject({ status: 400, message: 'Invalid URL', lasting: true });
    expect(
      toHttpError(new SafeFetchError('redirect_rejected', 'x', { hop: 1, phase: 'url', reason }), ctx),
    ).toMatchObject({ status: 502, message: URL_MESSAGES.badRedirect, lasting: false });
    expect(toHttpError(fail('a_code_from_a_newer_release' as never), ctx)).toMatchObject({
      status: 502,
      message: 'Request failed',
      lasting: false,
    });
  });

  it('a secret error code from a newer vault release: never sent without its credential, lasting', () => {
    const e = Object.assign(new Error('a vault message'), { code: NEWER_SECRET_CODE, ref: 'sec_1' });
    for (const hop of [0, 1]) {
      expect(toHttpError(e, { ...ctx, hop }), String(hop)).toMatchObject({
        status: 403,
        message: CREDENTIAL_ERRORS.unavailable,
        lasting: true,
      });
    }
  });

  it('answers every refusal of an address after a redirect with one sentence, which tells the list nothing', () => {
    const answers = new Set<string>();
    for (const privateHosts of [false, true]) {
      for (const code of [
        'invalid_url',
        'plain_http_not_allowed',
        'port_not_allowed',
        'blocked_address',
        'connect_failed',
        'failed',
      ] as const) {
        for (const phase of ['url', 'dns', 'connect'] as const) {
          const e = toHttpError(
            new SafeFetchError(code, 'x', { hop: 1, phase, host: 'nas.lan', reason: 'scheme' }),
            { ...ctx, privateHosts, hop: 1 },
          );
          answers.add(JSON.stringify([e.status, e.message, e.lasting]));
        }
      }
    }
    expect([...answers]).toEqual([JSON.stringify([502, URL_MESSAGES.redirectRefused, false])]);
    // On the address as written nothing changes: the editor needs to know what to fix.
    expect(toHttpError(fail('port_not_allowed'), ctx).message).toBe(URL_MESSAGES.portOff);
  });

  it('names the ports a host is listed with only to an editor, and only for a URL on another port', () => {
    const list = parsePrivateHosts('*.wild.lan, x.wild.lan:3000, media.lan:3000')!;
    const refusal = (code: SafeFetchErrorCode, phase: 'url' | 'dns', host: string) =>
      new SafeFetchError(code, 'x', { hop: 0, phase, host });
    const editor: FailureContext = { ...ctx, privateHosts: true, editorList: list };
    expect(toHttpError(refusal('port_not_allowed', 'url', 'media.lan'), editor).message).toBe(
      URL_MESSAGES.otherPorts('media.lan', [3000]),
    );
    // Without the list in the context, as at every fetch, the reader may be a viewer: no entries, no ports.
    expect(
      toHttpError(refusal('port_not_allowed', 'url', 'media.lan'), { ...ctx, privateHosts: true }).message,
    ).toBe(URL_MESSAGES.notListed('media.lan'));
    // On the listed port and refused by its DNS answer: the port is not the reason.
    for (const code of ['blocked_address', 'plain_http_not_allowed', 'port_not_allowed'] as const) {
      expect(toHttpError(refusal(code, 'dns', 'media.lan'), editor).message, code).toBe(
        URL_MESSAGES.notListed('media.lan'),
      );
    }
    // A wildcard covers the name on every port, whatever its own entry says.
    for (const code of ['port_not_allowed', 'plain_http_not_allowed'] as const) {
      expect(toHttpError(refusal(code, 'url', 'x.wild.lan'), editor).message, code).toBe(
        URL_MESSAGES.notListed('x.wild.lan'),
      );
    }
  });

  it('anything else: the request failed, without its text', () => {
    for (const e of [new Error('ECONNRESET for http://u:secret@x/'), 'a string', null]) {
      expect(toHttpError(e, ctx)).toMatchObject({ status: 502, message: 'Request failed', lasting: false });
    }
  });
});

describe('the layer against a fake upstream', () => {
  // One policy object for the file: the package caches its agents by this object's identity.
  const local = parsePrivateHosts('127.0.0.1')!;
  const loopbackDns = fakeResolver(['127.0.0.1']);
  const ANSWER = { data: { viewer: { login: 'octo' } } };
  const echoHost = createCanary('echo');
  const REPETITIVE_LENGTH = 1024 * 1024;
  const REPETITIVE_BODY = JSON.stringify({ items: [{ s: 'a'.repeat(REPETITIVE_LENGTH) }] });
  let api: FakeServer;

  const json = (res: import('node:http').ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  const redirect = (res: import('node:http').ServerResponse, status: number, location: string) => {
    res.writeHead(status, { location });
    res.end();
  };

  beforeAll(async () => {
    api = await startFakeServer((req, res) => {
      // Answered once the body is in, so the recorded body is complete when a test reads it.
      req.on('end', () => {
        if (req.url?.startsWith('/spelling/')) {
          // Echoes the bearer value it received in the spelling the path names, as an API's request dump might.
          const sent = (req.headers.authorization ?? '').replace(/^Bearer /, '');
          const name = req.url.slice('/spelling/'.length);
          const echo = SPELLINGS[name]?.(sent);
          res.writeHead(200, {
            'content-type': name === 'upperTypeRaw' ? 'application/JSON' : 'application/json',
          });
          return res.end(name === 'exponent' ? echo : JSON.stringify({ items: [{ echo }] }));
        }
        if (req.url === '/repetitive') {
          // About 1 MB of one letter: the text over which a search that backs up on a repetitive value slows down.
          res.writeHead(200, { 'content-type': 'application/json' });
          return res.end(REPETITIVE_BODY);
        }
        if (req.url === '/two-spellings') {
          // Each credential echoed in its own spelling: the bearer in escaped JSON, the key as an exponent.
          const bearer = (req.headers.authorization ?? '').replace(/^Bearer /, '');
          const key = String(req.headers['x-api-key'] ?? '0');
          res.writeHead(200, { 'content-type': 'application/json' });
          return res.end(
            `{"items":[{"log":${JSON.stringify(SPELLINGS.jsonInString!(bearer))},"n":${Number(key).toExponential()}}]}`,
          );
        }
        switch (req.url) {
          case '/ok':
            return json(res, 200, { ok: true });
          case '/ua':
            return json(res, 200, { ua: req.headers['user-agent'] });
          case '/large':
            return json(res, 200, { pad: 'x'.repeat(20_000) });
          case '/many':
            return json(
              res,
              200,
              Array.from({ length: 1000 }, (_, i) => i),
            );
          case '/missing':
            return json(res, 404, { error: 'not found' });
          case '/failing-large':
            return json(res, 500, { pad: 'x'.repeat(200_000) });
          case '/feed':
            res.writeHead(200, { 'content-type': 'application/rss+xml; charset=utf-8' });
            return res.end('<rss/>');
          case '/to-feed':
            return redirect(res, 302, '/feeds/main');
          case '/feeds/main':
            res.writeHead(200, { 'content-type': 'application/rss+xml' });
            return res.end('<rss>main</rss>');
          case '/v1/moved-307':
            return redirect(res, 307, '/v1/graphql');
          case '/v1/moved-302':
            return redirect(res, 302, '/v1/graphql');
          case '/v1/to-metadata':
            return redirect(res, 307, 'http://169.254.169.254/latest/meta-data/');
          case '/slow-hop':
            setTimeout(() => redirect(res, 302, '/slow-end'), 300);
            return;
          case '/deflate':
            res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'deflate' });
            res.end(deflateSync('{"ok":true}'));
            return;
          case '/slow-end':
            setTimeout(() => json(res, 200, { ok: true }), 300);
            return;
          case '/to-echo-host':
            return redirect(res, 302, `http://${echoHost.value}.example:${api.port}/ok`);
          default:
            return json(res, 200, ANSWER);
        }
      });
    });
  });

  afterAll(() => api.close());

  const since = (mark: number) => api.requests.slice(mark);

  it('holds a response to the byte and value limits the caller sets', async () => {
    const options = { maxBytes: 16 * 1024, maxValues: 256, privateHosts: local };
    await expect(safeFetchJson(`${api.origin}/ok`, options)).resolves.toEqual({ ok: true });
    await expect(safeFetchJson(`${api.origin}/many`, { privateHosts: local })).resolves.toHaveLength(1000);
  });

  it('maxBytes says the limit', async () => {
    await expect(
      safeFetchJson(`${api.origin}/large`, { maxBytes: 1024, privateHosts: local }),
    ).rejects.toMatchObject({ status: 502, message: 'Response larger than 1 KB', lasting: false });
  });

  it('refuses a response compressed with deflate and says why', async () => {
    await expect(safeFetchJson(`${api.origin}/deflate`, { privateHosts: local })).rejects.toMatchObject({
      status: 502,
      message: 'The response is compressed with deflate, which is not supported',
      lasting: false,
    });
  });

  it('maxValues refuses before parsing', async () => {
    await expect(
      safeFetchJson(`${api.origin}/many`, { maxValues: 256, privateHosts: local }),
    ).rejects.toMatchObject({
      status: 502,
      message: 'The response holds more than 256 values',
    });
  });

  it('non-2xx is transient', async () => {
    await expect(safeFetchJson(`${api.origin}/missing`, { privateHosts: local })).rejects.toMatchObject({
      status: 502,
      message: 'Upstream responded 404',
      lasting: false,
    });
  });

  const bearer = (id: string, value: string): Credential => ({
    id,
    revision: 1,
    label: `${api.origin}/`,
    provider: staticHttpCredential({
      ref: id,
      value,
      rememberValues: false,
      binding: { kind: 'http', origin: api.origin, pathPrefix: '/', placement: 'bearer', paramName: null },
    }),
  });

  it('redacts the values this request sent in every spelling the package covers, in place', async () => {
    const R = '[REDACTED]';
    // What each spelling of a value without an escape character becomes: only the echo goes and the rest stays
    // readable. A base64 string has no place to put the marker back, so it goes whole.
    const IN_PLACE: Record<string, unknown> = {
      upperTypeRaw: R,
      upperCase: `AUTHORIZATION: BEARER ${R}`,
      urlEncoded: `GET /v1/items?key=${R}`,
      formEncoded: `key=${R}`,
      jsonInString: `{"token":"${R}"}`,
      unicodeEscaped: `{"token":"${R}"}`,
      urlInJson: phpSlash(JSON.stringify({ url: `https://api.example/v1?key=${R}` })),
      basicAuth: R,
      exponent: R,
    };
    expect(Object.keys(IN_PLACE).sort()).toEqual(Object.keys(SPELLINGS).sort());
    const slashy = 'sk_live_ab/c+d=Zz09';
    // A backslash and a percent sign start escapes, so an echo of a value holding either could take the start of an
    // escape another echo begins with: every echo then replaces its whole string.
    const quoted = `sk"live${BS}ab/c d=Zz09`;
    const percent = 'sk_live_%41bc/d+e=Zz09';
    const cases = Object.keys(SPELLINGS).flatMap((name): [string, string, unknown][] =>
      name === 'exponent'
        ? [[name, '91234567891', R]]
        : [
            [name, slashy, IN_PLACE[name]],
            [name, quoted, R],
            [name, percent, R],
          ],
    );
    for (const [name, value, expected] of cases) {
      const got = (await safeFetchJson(`${api.origin}/spelling/${name}`, {
        credentials: [bearer('sec_CCCCCCCCCCCCCCCC', value)],
        privateHosts: local,
      })) as { items: { echo: unknown }[] };
      expect(got.items[0]!.echo, `${name} ${value}`).toEqual(expected);
      // Without the credential the same body comes back as it is: only a value this request sent is redacted.
      const plain = (await safeFetchJson(`${api.origin}/spelling/${name}`, { privateHosts: local })) as {
        items: { echo: unknown }[];
      };
      expect(plain.items[0]!.echo, name).not.toBe(R);
    }
  });

  it('searches a body for repetitive values of the longest length as fast as for random ones', async () => {
    // One letter with another near its start: 0.1.1's search backed up over every letter of a body of that letter,
    // seconds for 1 MB against milliseconds for random values. 0.1.2 searches in one linear pass whatever the values.
    const shaped = [0, 1, 2].map((i) => `${'a'.repeat(i + 1)}b${'a'.repeat(SECRET_VALUE_MAX - i - 2)}`);
    const random = [0, 1, 2].map(() =>
      randomBytes(SECRET_VALUE_MAX).toString('base64url').slice(0, SECRET_VALUE_MAX),
    );
    // As many as a source may use, each in its own header.
    expect(shaped).toHaveLength(MAX_SECRETS_PER_SOURCE);
    const header = (i: number, value: string): Credential => ({
      id: `sec_GGGGGGGGGGGGGGG${i}`,
      revision: 1,
      label: `${api.origin}/`,
      provider: staticHttpCredential({
        ref: `sec_GGGGGGGGGGGGGGG${i}`,
        value,
        rememberValues: false,
        binding: {
          kind: 'http',
          origin: api.origin,
          pathPrefix: '/',
          placement: 'header',
          paramName: `X-Key-${i}`,
        },
      }),
    });
    const time = async (values: string[]) => {
      const started = performance.now();
      const got = (await safeFetchJson(`${api.origin}/repetitive`, {
        credentials: values.map((value, i) => header(i, value)),
        privateHosts: local,
      })) as { items: { s: string }[] };
      const ms = performance.now() - started;
      expect(got.items[0]!.s).toHaveLength(REPETITIVE_LENGTH);
      return ms;
    };
    // The first request builds what the package keeps per process and opens the connection. The faster of two runs
    // each, interleaved, so one pause of a loaded runner does not land on one side only.
    await time(random);
    const runs = { random: [] as number[], shaped: [] as number[] };
    for (let round = 0; round < 2; round += 1) {
      runs.random.push(await time(random));
      runs.shaped.push(await time(shaped));
    }
    const randomMs = Math.min(...runs.random);
    const shapedMs = Math.min(...runs.shaped);
    // A generous factor and floor keep a loaded runner green; the backing-up search (about 2 s here) is far past both.
    expect(shapedMs, `shaped ${shapedMs.toFixed(0)} ms, random ${randomMs.toFixed(0)} ms`).toBeLessThan(
      20 * randomMs + 250,
    );
  });

  it('redacts the values of every credential of the request, each in its own spelling', async () => {
    const slashy = 'sk_live_ab/c+d=Zz09';
    const key = '91234567891';
    const credentials: Credential[] = [
      {
        id: 'sec_DDDDDDDDDDDDDDDD',
        revision: 1,
        label: `${api.origin}/`,
        provider: staticHttpCredential({
          ref: 'sec_DDDDDDDDDDDDDDDD',
          value: slashy,
          rememberValues: false,
          binding: {
            kind: 'http',
            origin: api.origin,
            pathPrefix: '/',
            placement: 'bearer',
            paramName: null,
          },
        }),
      },
      {
        id: 'sec_EEEEEEEEEEEEEEEE',
        revision: 1,
        label: `${api.origin}/`,
        provider: staticHttpCredential({
          ref: 'sec_EEEEEEEEEEEEEEEE',
          value: key,
          rememberValues: false,
          binding: {
            kind: 'http',
            origin: api.origin,
            pathPrefix: '/',
            placement: 'header',
            paramName: 'X-API-Key',
          },
        }),
      },
    ];
    for (const order of [credentials, [...credentials].reverse()]) {
      await expect(
        safeFetchJson(`${api.origin}/two-spellings`, { credentials: order, privateHosts: local }),
      ).resolves.toEqual({ items: [{ log: '{"token":"[REDACTED]"}', n: '[REDACTED]' }] });
    }
  });

  it('a large error body still says the status, whatever the byte limit', async () => {
    for (const maxBytes of [undefined, 1024]) {
      await expect(
        safeFetchJson(`${api.origin}/failing-large`, {
          privateHosts: local,
          ...(maxBytes ? { maxBytes } : {}),
        }),
        String(maxBytes),
      ).rejects.toMatchObject({ status: 502, message: 'Upstream responded 500', lasting: false });
    }
    await expect(
      safeFetchText(`${api.origin}/failing-large`, { accept: '*/*', privateHosts: local }),
    ).rejects.toMatchObject({ status: 502, message: 'Upstream responded 500' });
  });

  it('with a list, a name over plain http that resolves to a public address is not covered, transient', async () => {
    const mark = api.requests.length;
    await expect(
      safeFetchJson(`http://api.test:${api.port}/ok`, {
        privateHosts: local,
        dnsResolver: fakeResolver(['93.184.216.34']),
      }),
    ).rejects.toMatchObject({ status: 400, message: URL_MESSAGES.notListed('api.test'), lasting: false });
    expect(since(mark)).toEqual([]);
  });

  it('names the running release in its user agent', async () => {
    const [major, minor] = APP_VERSION.split('.');
    expect(USER_AGENT).toBe(`Patchbay/${major}.${minor} (+https://github.com/carnaby/patchbay)`);
    await expect(safeFetchJson(`${api.origin}/ua`, { privateHosts: local })).resolves.toEqual({
      ua: USER_AGENT,
    });
  });

  it('sends the body as JSON with its content type', async () => {
    const mark = api.requests.length;
    const body = { query: '{ viewer { login } }', variables: { n: 1 } };
    await expect(
      safeFetchJson(`${api.origin}/v1/graphql`, { method: 'POST', body, privateHosts: local }),
    ).resolves.toEqual(ANSWER);
    const sent = since(mark);
    expect(sent.map((r) => [r.method, r.url, r.body])).toEqual([
      ['POST', '/v1/graphql', JSON.stringify(body)],
    ]);
    expect(sent[0]!.headers['content-type']).toBe('application/json');
    expect(sent[0]!.headers.accept).toBe('application/json');
  });

  it('sends an empty POST without a content type, and a GET exactly as before', async () => {
    const mark = api.requests.length;
    await safeFetchJson(`${api.origin}/v1/empty`, { method: 'POST', privateHosts: local });
    await safeFetchJson(`${api.origin}/v1/get`, { privateHosts: local });
    const [empty, get] = since(mark);
    expect([empty!.method, empty!.body, empty!.headers['content-type']]).toEqual(['POST', '', undefined]);
    expect([get!.method, get!.body, get!.headers['content-type']]).toEqual(['GET', '', undefined]);
    expect([empty!.headers.accept, get!.headers.accept]).toEqual(['application/json', 'application/json']);
  });

  it('POST is never redirected: one request, then the error', async () => {
    for (const path of ['/v1/moved-307', '/v1/moved-302', '/v1/to-metadata']) {
      const start = api.requests.length;
      await expect(
        safeFetchJson(`${api.origin}${path}`, { method: 'POST', body: { q: 1 }, privateHosts: local }),
        path,
      ).rejects.toMatchObject({ status: 502, message: URL_MESSAGES.postRedirect, lasting: false });
      expect(since(start).map((r) => [r.method, r.url])).toEqual([['POST', path]]);
    }
    // A GET still follows the same answer.
    const mark = api.requests.length;
    await expect(safeFetchJson(`${api.origin}/v1/moved-302`, { privateHosts: local })).resolves.toEqual(
      ANSWER,
    );
    expect(since(mark).map((r) => [r.method, r.url])).toEqual([
      ['GET', '/v1/moved-302'],
      ['GET', '/v1/graphql'],
    ]);
  });

  it('keeps the address rules without a list: nothing private, plain or on another port, and nothing sent', async () => {
    const mark = api.requests.length;
    const refused: [string, string][] = [
      ['https://127.0.0.1/v1/graphql', URL_MESSAGES.privateOff],
      ['https://[::1]/v1/graphql', URL_MESSAGES.privateOff],
      ['https://169.254.169.254/latest/meta-data/', URL_MESSAGES.privateOff],
      ['http://api.example.com/v1/graphql', URL_MESSAGES.httpOff],
      ['https://api.example.com:8443/v1/graphql', URL_MESSAGES.portOff],
      [`${api.origin}/v1/graphql`, URL_MESSAGES.httpOff],
    ];
    for (const [url, message] of refused) {
      await expect(safeFetchJson(url, { method: 'POST', body: { q: 1 } }), url).rejects.toMatchObject({
        status: 400,
        message,
        lasting: true,
      });
    }
    expect(since(mark)).toEqual([]);
  });

  it('sends a secret only to its bound address, and never along a POST redirect', async () => {
    const secret = createCanary('key');
    const credential: Credential = {
      id: 'sec_AAAAAAAAAAAAAAAA',
      revision: 1,
      label: `${api.origin}/v1/`,
      provider: staticHttpCredential({
        ref: 'sec_AAAAAAAAAAAAAAAA',
        value: secret.value,
        rememberValues: false,
        binding: {
          kind: 'http',
          origin: api.origin,
          pathPrefix: '/v1/',
          placement: 'header',
          paramName: 'X-API-Key',
        },
      }),
    };
    const post = { method: 'POST' as const, body: { q: 1 }, credentials: [credential], privateHosts: local };
    const mark = api.requests.length;
    await expect(safeFetchJson(`${api.origin}/v1/graphql`, post)).resolves.toEqual(ANSWER);
    const outside = await safeFetchJson(`${api.origin}/v2/graphql`, post).catch((e: unknown) => e);
    // The address the user wrote: only an edit can change it.
    expect(outside).toMatchObject({ status: 400, message: CREDENTIAL_ERRORS.bound, lasting: true });
    await expect(safeFetchJson(`${api.origin}/v1/moved-307`, post)).rejects.toThrow(
      URL_MESSAGES.postRedirect,
    );
    expect(since(mark).map((r) => [r.method, r.url, r.headers['x-api-key'], r.body])).toEqual([
      ['POST', '/v1/graphql', secret.value, '{"q":1}'],
      ['POST', '/v1/moved-307', secret.value, '{"q":1}'],
    ]);
    secret.assertAbsent(outside);
  });

  it('final URL after a redirect', async () => {
    const fetched = await safeFetchText(`${api.origin}/to-feed`, { accept: '*/*', privateHosts: local });
    expect(fetched).toEqual({
      text: '<rss>main</rss>',
      contentType: 'application/rss+xml',
      url: `${api.origin}/feeds/main`,
    });
    // The media type without its parameters, lowercased.
    expect(
      (await safeFetchText(`${api.origin}/feed`, { accept: '*/*', privateHosts: local })).contentType,
    ).toBe('application/rss+xml');
  });

  it('the timeout spans every hop', async () => {
    // Each hop alone answers within the limit; together they do not. Transient: the next refresh may be faster.
    const started = Date.now();
    await expect(
      safeFetchJson(`${api.origin}/slow-hop`, { timeoutMs: 500, privateHosts: local }),
    ).rejects.toMatchObject({ status: 502, message: 'Request timed out', lasting: false });
    expect(Date.now() - started).toBeLessThan(1500);
    await expect(
      safeFetchText(`${api.origin}/slow-hop`, { accept: '*/*', timeoutMs: 500, privateHosts: local }),
    ).rejects.toMatchObject({ status: 502, message: 'Request timed out', lasting: false });
  });

  it('dnsResolver reaches loopback by name', async () => {
    await expect(
      safeFetchJson(`http://api.test:${api.port}/ok`, { privateHosts: local, dnsResolver: loopbackDns }),
    ).resolves.toEqual({ ok: true });
    await expect(
      safeFetchText(`http://api.test:${api.port}/feed`, {
        accept: '*/*',
        privateHosts: local,
        dnsResolver: loopbackDns,
      }),
    ).resolves.toMatchObject({ text: '<rss/>', url: `http://api.test:${api.port}/feed` });
  });

  it('redacts an error only with the values its own request sent: no confirmation oracle', async () => {
    // Sending the value once puts it in the vault's process-wide set (the default `rememberValues`, kept on purpose
    // here: patchbay's own resolver never feeds the set, but errors must not use it even when it holds a value).
    const credential: Credential = {
      id: 'sec_BBBBBBBBBBBBBBBB',
      revision: 1,
      label: `${api.origin}/`,
      provider: staticHttpCredential({
        ref: 'sec_BBBBBBBBBBBBBBBB',
        value: echoHost.value,
        binding: { kind: 'http', origin: api.origin, pathPrefix: '/', placement: 'bearer', paramName: null },
      }),
    };
    await expect(
      safeFetchJson(`${api.origin}/ok`, { credentials: [credential], privateHosts: local }),
    ).resolves.toEqual({ ok: true });
    // A later request without credentials is redirected to a host that spells the value; its DNS answer is refused.
    // Redacting it would tell whoever chose that host that it guessed a value another request sent.
    const e = await safeFetchJson(`${api.origin}/to-echo-host`, {
      privateHosts: local,
      dnsResolver: fakeResolver(['10.9.9.9']),
    }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(HttpError);
    // After a redirect no refused address is named at all, so nothing can be confirmed by its spelling.
    expect(e).toMatchObject({ status: 502, lasting: false, message: URL_MESSAGES.redirectRefused });
    // The same redirect of a request that sends the value stops at the binding and never names the host.
    const own = await safeFetchJson(`${api.origin}/to-echo-host`, {
      credentials: [credential],
      privateHosts: local,
      dnsResolver: fakeResolver(['10.9.9.9']),
    }).catch((x: unknown) => x);
    expect(own).toMatchObject({
      status: 502,
      lasting: false,
      message: `The API redirected to another address. Credentials are only sent to ${api.origin}/, so the request was stopped.`,
    });
    echoHost.assertAbsent(own);
  });
});

describe('checkUrl', () => {
  it('words the package check like the fetch, lasting', () => {
    const hosts = parsePrivateHosts('127.0.0.1')!;
    for (const [url, list, message] of [
      ['not a url', null, 'Invalid URL'],
      ['ftp://x/', null, 'Only https:// URLs are allowed'],
      ['https://u:p@x/', null, 'URLs with credentials are not allowed'],
      ['http://x/', null, URL_MESSAGES.httpOff],
      ['https://x:8443/', null, URL_MESSAGES.portOff],
      ['https://10.0.0.1/', null, URL_MESSAGES.privateOff],
      ['http://10.0.0.1/', hosts, URL_MESSAGES.notListed('10.0.0.1')],
    ] as const) {
      const thrown = (() => {
        try {
          checkUrl(url, list);
        } catch (e) {
          return e;
        }
        return null;
      })();
      expect(thrown, url).toBeInstanceOf(HttpError);
      expect(thrown, url).toMatchObject({ status: 400, message, lasting: true });
    }
  });

  it('limits an address entry with a port to that port, also for a bracketed IPv6 literal', async () => {
    const hosts = parsePrivateHosts('127.0.0.1:9090, [::1]:9090');
    expect(() => checkUrl('http://127.0.0.1:9090/', hosts)).not.toThrow();
    expect(() => checkUrl('http://[::1]:9090/', hosts)).not.toThrow();
    for (const [url, host] of [
      ['http://127.0.0.1:9091/', '127.0.0.1'],
      ['http://127.0.0.1/', '127.0.0.1'],
      ['http://[::1]:9091/', '::1'],
    ] as const) {
      expect(() => checkUrl(url, hosts), url).toThrow(URL_MESSAGES.notListed(host));
      await expect(safeFetchJson(url, { privateHosts: hosts }), url).rejects.toMatchObject({
        status: 400,
        message: URL_MESSAGES.notListed(host),
        lasting: true,
      });
    }
  });

  it('returns the parsed URL', () => {
    expect(checkUrl('http://3232235786:9090/', parsePrivateHosts('192.168.1.0/24')).hostname).toBe(
      '192.168.1.10',
    );
    expect(checkUrl('https://example.com/x')).toBeInstanceOf(URL);
  });
});
