/**
 * The layer over @carnaby/safe-fetch: how its errors become patchbay's HttpError (status, English text, lasting), what
 * the layer sends, and the limits it passes on. The guard itself (address ranges, DNS modes, redirect mechanics) is
 * tested in kit. Every upstream is a fake server on 127.0.0.1, reached with `127.0.0.1` listed; names resolve through
 * `fakeResolver`, never through real DNS.
 */
import { createServer } from 'node:http';
import { type CredentialProvider, SafeFetchError, type SafeFetchErrorCode } from '@carnaby/safe-fetch';
import {
  SecretBindingError,
  SecretNotFoundError,
  SecretsDisabledError,
  SecretUnreadableError,
  staticHttpCredential,
} from '@carnaby/vault';
import { createCanary, type FakeServer, fakeResolver, startFakeServer } from '@carnaby/vault/testing';
import { CREDENTIAL_ERRORS } from '@patchbay/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { HttpError } from './errors.ts';
import { parsePrivateHosts } from './private-hosts.ts';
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

const REDIRECT_REFUSED =
  'The address redirected to an address Patchbay does not follow (an invalid address, or from https:// to http://), so the request was stopped.';

const provider: CredentialProvider = async () => {
  throw new Error('not called by toHttpError');
};

const ctx: FailureContext = {
  privateHosts: false,
  method: 'GET',
  maxBytes: 5 * 1024 * 1024,
  hop: 0,
  credentials: [],
};

const fail = (code: SafeFetchErrorCode, hop = 0, phase: 'url' | 'dns' | 'connect' | 'response' = 'url') =>
  new SafeFetchError(code, 'a package message', { hop, phase, host: 'a.lan' });

describe('toHttpError', () => {
  it('invalid_url on the address as written: 400 with the package text, lasting', () => {
    for (const message of [
      'Invalid URL',
      'Only https:// URLs are allowed',
      'URLs with credentials are not allowed',
    ]) {
      expect(
        toHttpError(new SafeFetchError('invalid_url', message, { hop: 0, phase: 'url' }), ctx),
      ).toMatchObject({ status: 400, message, lasting: true });
    }
  });

  it('invalid_url on a redirect target: 400 with the package text, transient', () => {
    expect(
      toHttpError(new SafeFetchError('invalid_url', 'Invalid URL', { hop: 1, phase: 'url' }), {
        ...ctx,
        hop: 1,
      }),
    ).toMatchObject({ status: 400, message: 'Invalid URL', lasting: false });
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

  it('redirect_rejected on a POST: the body is not resent', () => {
    const e = toHttpError(new SafeFetchError('redirect_rejected', 'x', { hop: 1, phase: 'url' }), {
      ...ctx,
      method: 'POST',
    });
    expect(e.message).toBe(URL_MESSAGES.postRedirect);
    expect(e).toMatchObject({ status: 502, lasting: false });
    // The package reports a POST's redirect on the hop that answered it, in phase response.
    expect(
      toHttpError(new SafeFetchError('redirect_rejected', 'x', { hop: 0, phase: 'response' }), {
        ...ctx,
        method: 'POST',
      }).message,
    ).toBe(URL_MESSAGES.postRedirect);
  });

  it('redirect_rejected on a GET: one text for a bad Location and for a downgrade', () => {
    expect(
      toHttpError(new SafeFetchError('redirect_rejected', 'x', { hop: 1, phase: 'url' }), ctx),
    ).toMatchObject({
      status: 502,
      message: REDIRECT_REFUSED,
      lasting: false,
    });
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

  it('sanitizes every message: a value sent earlier in this process never comes back in an error', async () => {
    // Sending the value once puts it in the process redaction set.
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
    const e = await safeFetchJson(`${api.origin}/to-echo-host`, {
      privateHosts: local,
      dnsResolver: fakeResolver(['10.9.9.9']),
    }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(HttpError);
    expect(e).toMatchObject({ status: 400, lasting: false });
    expect((e as HttpError).message).toContain('[REDACTED]');
    expect((e as HttpError).message).toContain('is not covered by this server');
    echoHost.assertAbsent(e);
  });
});

describe('checkUrl drift', () => {
  let free = 0;
  const loopbackDns = fakeResolver(['127.0.0.1']);

  beforeAll(async () => {
    // A port nothing listens on: a request that passes the URL check meets a refused connection, on any OS.
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
    free = (probe.address() as { port: number }).port;
    await new Promise((resolve) => probe.close(resolve));
  });

  const urls = () => [
    'http://x/',
    `http://x:${free}/`,
    'https://x:8443/',
    `https://x:${free}/`,
    'https://10.0.0.1/',
    'https://[::1]/',
    `http://[::1]:${free}/`,
    'ftp://x/',
    'https://u:p@x/',
    'http://u:p@x/',
    'not a url',
    `http://127.0.0.1:${free}/`,
    `http://127.0.0.1:${free + 1}/`,
    'https://169.254.169.254/',
    'http://3232235786/',
    `http://api.test:${free}/`,
    `http://api.test:${free + 1}/`,
  ];

  const lists = () => [
    null,
    parsePrivateHosts('127.0.0.1'),
    parsePrivateHosts(`127.0.0.1:${free}, [::1]:${free}, api.test:${free}`),
  ];

  /** "refused" with the HttpError when the URL check refuses it, else "passed". */
  const viaCheck = (url: string, hosts: ReturnType<typeof parsePrivateHosts>) => {
    try {
      checkUrl(url, hosts);
      return 'passed';
    } catch (e) {
      expect(e, url).toBeInstanceOf(HttpError);
      expect((e as HttpError).lasting, url).toBe(true);
      return `refused: ${(e as HttpError).status} ${(e as HttpError).message}`;
    }
  };

  /** The same through the fetch: only a lasting 400 is a refusal before connecting. */
  const viaFetch = async (url: string, hosts: ReturnType<typeof parsePrivateHosts>) => {
    try {
      await safeFetchJson(url, { privateHosts: hosts, dnsResolver: loopbackDns, timeoutMs: 2000 });
      return 'passed';
    } catch (e) {
      if (e instanceof HttpError && e.status === 400 && e.lasting) return `refused: ${e.status} ${e.message}`;
      return 'passed';
    }
  };

  it('refuses exactly what the fetch refuses before connecting, with the same message', async () => {
    for (const hosts of lists()) {
      for (const url of urls()) {
        const label = `${url} with ${hosts ? hosts.entries.join(', ') : 'no list'}`;
        expect(viaCheck(url, hosts), label).toBe(await viaFetch(url, hosts));
      }
    }
  });

  it('limits an address entry with a port to that port, also for a bracketed IPv6 literal', async () => {
    const hosts = parsePrivateHosts(`127.0.0.1:${free}, [::1]:${free}`);
    expect(() => checkUrl(`http://127.0.0.1:${free}/`, hosts)).not.toThrow();
    expect(() => checkUrl(`http://[::1]:${free}/`, hosts)).not.toThrow();
    for (const [url, host] of [
      [`http://127.0.0.1:${free + 1}/`, '127.0.0.1'],
      ['http://127.0.0.1/', '127.0.0.1'],
      [`http://[::1]:${free + 1}/`, '::1'],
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
