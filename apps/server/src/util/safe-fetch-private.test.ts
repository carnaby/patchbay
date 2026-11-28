/**
 * ALLOW_PRIVATE_HOSTS through the layer: the messages patchbay shows and the outcomes guide/deployment.md documents.
 * Names resolve through `fakeResolver` (never real DNS), and nothing connects beyond 127.0.0.1: a DNS answer the list
 * does not allow is refused inside the lookup, before any connection.
 */
import { type FakeServer, fakeResolver, startFakeServer } from '@carnaby/vault/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { HttpError } from './errors.ts';
import { parsePrivateHosts } from './private-hosts.ts';
import { checkUrl, safeFetchJson, safeFetchText, URL_MESSAGES } from './safe-fetch.ts';

const hosts = parsePrivateHosts('homeassistant.lan, 192.168.1.0/24')!;

const thrown = (f: () => unknown) => {
  try {
    f();
  } catch (e) {
    return e as HttpError;
  }
  throw new Error('did not throw');
};

describe('URL checks', () => {
  it('answers like a public instance without a list, with messages that name the setting', () => {
    expect(() => checkUrl('http://example.com/data.json')).toThrow(URL_MESSAGES.httpOff);
    expect(() => checkUrl('https://example.com:8443/x')).toThrow(URL_MESSAGES.portOff);
    expect(() => checkUrl('https://192.168.1.10/x')).toThrow(URL_MESSAGES.privateOff);
    expect(() => checkUrl('https://3232235786/x')).toThrow(URL_MESSAGES.privateOff);
    expect(checkUrl('https://example.com/x').href).toBe('https://example.com/x');
  });

  it('keeps the https-only text for plain http with credentials on a public instance', () => {
    expect(() => checkUrl('http://user:pw@example.com/x')).toThrow(URL_MESSAGES.httpOff);
    expect(() => checkUrl('https://user:pw@example.com/x')).toThrow(/credentials/);
  });

  it('passes what the list may open, and leaves a name to its DNS answer', () => {
    for (const url of [
      'http://homeassistant.lan:8123/api/states',
      'https://proxmox.home.arpa:8006/',
      'https://api.example.com/',
      'http://192.168.1.10:9090/',
      'https://8.8.8.8/',
    ]) {
      expect(() => checkUrl(url, hosts), url).not.toThrow();
    }
    expect(checkUrl('http://3232235786:9090/', hosts).hostname).toBe('192.168.1.10');
  });

  it('refuses literals the list does not cover, in every spelling', () => {
    for (const [url, host] of [
      ['http://192.168.2.1/', '192.168.2.1'],
      ['http://3232236033/', '192.168.2.1'],
      ['http://0300.0250.2.1/', '192.168.2.1'],
      ['http://[::ffff:c0a8:201]/', '::ffff:c0a8:201'],
      ['https://127.0.0.1/', '127.0.0.1'],
      ['http://0x7f.1/', '127.0.0.1'],
      ['https://169.254.169.254/', '169.254.169.254'],
      ['http://8.8.8.8/', '8.8.8.8'],
    ] as const) {
      expect(() => checkUrl(url, hosts), url).toThrow(URL_MESSAGES.notListed(host));
    }
  });

  it('opens a metadata address only for an entry naming it exactly', () => {
    expect(() => checkUrl('http://169.254.169.254/', parsePrivateHosts('169.254.0.0/16'))).toThrow(
      /not covered/,
    );
    expect(() => checkUrl('http://169.254.169.254/', parsePrivateHosts('169.254.169.254'))).not.toThrow();
  });

  it('marks a refusal of the URL as written as lasting', () => {
    for (const url of [
      'http://example.com/x',
      'https://10.0.0.1/x',
      'https://example.com:8443/x',
      'ftp://x/',
    ]) {
      expect(thrown(() => checkUrl(url)).lasting, url).toBe(true);
    }
    expect(thrown(() => checkUrl('http://192.168.2.1/', hosts)).lasting).toBe(true);
  });
});

describe('fetching from a listed address for real', () => {
  // One policy object for the whole block: the package keeps one set of agents per policy object.
  const local = parsePrivateHosts('127.0.0.1')!;
  let api: FakeServer;

  beforeAll(async () => {
    api = await startFakeServer((req, res) => {
      const redirect = (to: string) => {
        res.writeHead(302, { location: to });
        res.end();
      };
      if (req.url === '/data') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('[{"a":1}]');
      } else if (req.url === '/feed') {
        res.writeHead(200, { 'content-type': 'application/rss+xml' });
        res.end('<rss/>');
      } else if (req.url === '/to-data') redirect('/data');
      else if (req.url === '/to-other') redirect(`http://127.0.0.2:${api.port}/data`);
      else if (req.url === '/to-metadata') redirect('http://169.254.169.254/latest/meta-data/');
      else if (req.url === '/to-unlisted-lan') redirect('http://192.168.2.1/data');
      else if (req.url === '/to-malformed') redirect('http://[');
      else {
        res.writeHead(404);
        res.end();
      }
    });
  });

  afterAll(() => api.close());

  it('loads JSON and text over http:// from a listed address, following redirects on it', async () => {
    expect(await safeFetchJson(`${api.origin}/data`, { privateHosts: local })).toEqual([{ a: 1 }]);
    expect(await safeFetchJson(`${api.origin}/to-data`, { privateHosts: local })).toEqual([{ a: 1 }]);
    expect((await safeFetchText(`${api.origin}/feed`, { accept: '*/*', privateHosts: local })).text).toBe(
      '<rss/>',
    );
  });

  it('stops a redirect to an address the list does not cover, as a transient refusal', async () => {
    for (const [path, host] of [
      ['/to-other', '127.0.0.2'],
      ['/to-metadata', '169.254.169.254'],
      ['/to-unlisted-lan', '192.168.2.1'],
    ] as const) {
      // The upstream chose that address and may choose another.
      await expect(
        safeFetchJson(`${api.origin}${path}`, { privateHosts: local }),
        path,
      ).rejects.toMatchObject({
        status: 400,
        message: URL_MESSAGES.notListed(host),
        lasting: false,
      });
    }
  });

  it('refuses a malformed redirect location with a 502', async () => {
    await expect(safeFetchJson(`${api.origin}/to-malformed`, { privateHosts: local })).rejects.toMatchObject({
      status: 502,
      message:
        'The address redirected to an address Patchbay does not follow (an invalid address, or from https:// to http://), so the request was stopped.',
      lasting: false,
    });
  });

  it('posts to a listed address and never follows its redirects, wherever they point', async () => {
    const post = { privateHosts: local, method: 'POST' as const, body: { q: 1 } };
    expect(await safeFetchJson(`${api.origin}/data`, post)).toEqual([{ a: 1 }]);
    for (const path of ['/to-data', '/to-other', '/to-metadata']) {
      await expect(safeFetchJson(`${api.origin}${path}`, post), path).rejects.toThrow(
        URL_MESSAGES.postRedirect,
      );
    }
    await expect(safeFetchJson(`${api.origin}/data`, { method: 'POST', body: { q: 1 } })).rejects.toThrow(
      URL_MESSAGES.httpOff,
    );
  });

  it('lets an address entry open its address to any name that resolves to it', async () => {
    const dns = fakeResolver(['127.0.0.1']);
    expect(
      await safeFetchJson(`http://proxmox.home.arpa:${api.port}/data`, {
        privateHosts: local,
        dnsResolver: dns,
      }),
    ).toEqual([{ a: 1 }]);
    const loopback = parsePrivateHosts('127.0.0.1, ::1')!;
    expect(
      await safeFetchJson(`http://localhost:${api.port}/data`, { privateHosts: loopback, dnsResolver: dns }),
    ).toEqual([{ a: 1 }]);
  });

  it('checks the addresses of a name inside the lookup: refused there, transient, nothing sent', async () => {
    const mark = api.requests.length;
    const cases: [string, ReturnType<typeof parsePrivateHosts>, string[]][] = [
      // An address entry that does not cover the answer.
      [`http://localhost:${api.port}/data`, parsePrivateHosts('10.0.0.1'), ['127.0.0.1']],
      // A name entry never opens loopback, link-local or metadata addresses.
      [`http://homeassistant.lan:${api.port}/data`, parsePrivateHosts('homeassistant.lan'), ['127.0.0.1']],
      ['http://homeassistant.lan/data', hosts, ['169.254.169.254']],
      ['http://nas.lan/data', parsePrivateHosts('nas.lan, 169.254.169.254'), ['169.254.169.254']],
      // One disallowed address blocks the whole answer.
      [`http://api.test:${api.port}/data`, local, ['127.0.0.1', '10.9.9.9']],
      // Plain http never reaches a public address the list does not cover.
      ['http://unlisted.example/data', local, ['8.8.8.8']],
    ];
    for (const [url, list, answer] of cases) {
      const host = new URL(url).hostname;
      await expect(
        safeFetchJson(url, { privateHosts: list, dnsResolver: fakeResolver(answer) }),
        `${url} -> ${answer.join(', ')}`,
      ).rejects.toMatchObject({ status: 400, message: URL_MESSAGES.notListed(host), lasting: false });
    }
    expect(api.requests.slice(mark)).toEqual([]);
  });

  it('refuses a private DNS answer on a public instance as a transient refusal', async () => {
    const blocked = await safeFetchJson('https://localhost/x', {
      dnsResolver: fakeResolver(['127.0.0.1']),
    }).catch((e: HttpError) => e);
    expect(blocked).toBeInstanceOf(HttpError);
    expect(blocked).toMatchObject({ status: 400, message: URL_MESSAGES.privateOff, lasting: false });
  });

  it('stays strict for every caller that does not pass the list (OAuth client documents)', async () => {
    await expect(safeFetchJson(`${api.origin}/data`)).rejects.toThrow(URL_MESSAGES.httpOff);
    await expect(safeFetchJson(`${api.origin}/data`, { privateHosts: null })).rejects.toThrow(
      URL_MESSAGES.httpOff,
    );
    await expect(safeFetchText(`${api.origin}/feed`, { accept: '*/*' })).rejects.toThrow(
      URL_MESSAGES.httpOff,
    );
  });
});
