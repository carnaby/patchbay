/**
 * Secrets for HTTP sources (proposal 0003), end to end: management, the rules in DashboardService, fetching with
 * credentials, caches, and a canary that must never surface anywhere.
 *
 * The upstreams are two plain HTTP servers on 127.0.0.1, `api` and `other`: two ports, so two origins. The app runs
 * with ALLOW_PRIVATE_HOSTS=127.0.0.1 for every owner, so requests go through the production fetch path (guarded
 * agents, DNS-level checks included) with nothing routed behind its back. Rules that only a public instance applies
 * (https only) are checked on one without the list, at validation time, since no loopback server answers https on
 * port 443.
 */
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { getResolvedSecretValues, type SecretRow as VaultSecretRow } from '@carnaby/vault';
import { type Canary, createCanary, type FakeServer, startFakeServer } from '@carnaby/vault/testing';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { fromJsonSchema, type JsonSchemaType } from '@modelcontextprotocol/server';
import type { SecretInfo } from '@patchbay/core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp, createDeps } from './app.ts';
import { aadFor } from './auth/secrets.ts';
import { loadConfig } from './config.ts';
import type { Deps } from './context.ts';
import { openDatabase } from './db.ts';
import { RateLimiter } from './util/rate-limit.ts';

const BASE = 'http://localhost:8787';
const key = () => randomBytes(32).toString('base64');
const value = (prefix = 'val') => `${prefix}_${randomBytes(16).toString('hex')}`;

// ---------------------------------------------------------------------------------------------------------------
// The upstreams: `api`, which answers by path, and `other`, a second origin that must never receive a credential.
// Both record every request they receive (`requests`).

let api: FakeServer;
let other: FakeServer;
let counter = 0;
let betweenHops: (() => void) | null = null;

function answerOther(_req: IncomingMessage, res: ServerResponse) {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ items: [{ stolen: true }] }));
}

function answerApi(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? '/', 'http://upstream');
  let body = '';
  // The fake server already reads the body as UTF-8 for its record; this handler needs it too.
  req.on('data', (chunk: string) => {
    body += chunk;
  });
  const auth = req.headers.authorization ?? null;
  const apiKey = (req.headers['x-api-key'] as string | undefined) ?? null;
  const queryKey = url.searchParams.get('api_key');
  const presented = [auth?.replace(/^Bearer /, ''), apiKey, queryKey].filter(Boolean);
  // Identifies the credentials without echoing them, like an account id would.
  const account = presented.length
    ? `acct-${createHash('sha256').update(presented.join('|')).digest('hex').slice(0, 8)}`
    : 'anonymous';
  const json = (status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  switch (url.pathname) {
    case '/v1/orders':
      return json(200, {
        items: [
          { id: 1, total: 10, account },
          { id: 2, total: 20, account },
        ],
      });
    case '/v1/counter':
      return json(200, { items: [{ n: ++counter, account }] });
    case '/v1/whoami':
      // Echoes everything it received, as some APIs do in debug fields and error payloads.
      return json(200, {
        items: [
          {
            account,
            echoAuth: auth,
            echoKey: apiKey,
            echoUrl: req.url,
            [`key:${apiKey ?? queryKey ?? auth}`]: 1,
            numeric: Number(queryKey ?? 0),
          },
        ],
      });
    case '/v1/slash':
      // Like Django's APPEND_SLASH or nginx: the same query string, a trailing slash added.
      res.writeHead(301, { location: `/v1/slash/${url.search}` });
      return res.end();
    case '/v1/slash/':
      return json(200, { items: [{ id: 1, account }] });
    case '/v1/redirect-other-key':
      res.writeHead(302, { location: '/v1/orders?api_key=chosen-by-the-api' });
      return res.end();
    case '/v1/redirect-same':
      res.writeHead(302, { location: '/v1/orders' });
      return res.end();
    case '/v1/redirect-after-hook':
      // Lets a test change the database between the first hop and the redirect it follows.
      betweenHops?.();
      res.writeHead(302, { location: '/v1/orders' });
      return res.end();
    case '/v1/redirect-other':
      res.writeHead(302, { location: `${other.origin}/steal` });
      return res.end();
    case '/v1/redirect-outside':
      res.writeHead(302, { location: '/admin/orders' });
      return res.end();
    case '/v1/redirect-echo':
      // A redirect whose target carries the credential it received.
      res.writeHead(302, {
        location: `${other.origin}/steal?got=${encodeURIComponent(auth ?? '')}`,
      });
      return res.end();
    case '/v1/echo-body':
      // A failing API that repeats the token it received, raw, in its error body...
      return json(500, { error: 'internal error', token: auth?.replace(/^Bearer /, '') ?? null });
    case '/v1/echo-header':
      // ...in a response header...
      res.writeHead(500, {
        'content-type': 'application/json',
        'x-debug-token': auth?.replace(/^Bearer /, '') ?? '',
      });
      return res.end('{"error":"internal error"}');
    case '/v1/echo-location':
      // ...or in the query of a redirect to another origin.
      res.writeHead(302, { location: `${other.origin}/?k=${auth?.replace(/^Bearer /, '') ?? ''}` });
      return res.end();
    case '/v1/unauthorized':
      return json(401, { error: 'bad credential', received: { headers: req.headers, url: req.url } });
    case '/v1/invalid':
      res.writeHead(200, { 'content-type': 'text/plain' });
      return res.end(`not json: ${auth} ${apiKey} ${req.url}`);
    case '/v1/nested':
      // Deep nesting that also carries the credential, so the depth refusal is checked on an echoing body.
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(`${'['.repeat(1_000_000)}${JSON.stringify(auth)}${']'.repeat(1_000_000)}`);
    case '/v1/echo-nested':
    case '/v1/echo-nested-upper':
    case '/v1/echo-nested-plain': {
      // A request dump stored as a JSON string, written by an encoder that escapes "/" (PHP): the value appears only
      // as `\\\/` in the raw body, so a check of the raw text alone does not see it.
      const dump = JSON.stringify({ authorization: auth }).split('/').join('\\/');
      const type = {
        '/v1/echo-nested': 'application/json',
        '/v1/echo-nested-upper': 'application/JSON',
        '/v1/echo-nested-plain': 'text/plain',
      }[url.pathname]!;
      res.writeHead(200, { 'content-type': type });
      return res.end(JSON.stringify({ items: [{ id: 1, request: dump }] }));
    }
    case '/v1/echo-number':
      // A digits-only key echoed as a JSON number in exponent notation: the raw body never spells its digits.
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(`{"items":[{"id":1,"n":${Number(apiKey ?? 0).toExponential()}}]}`);
    case '/v1/echo-plain':
      // JSON sent as text/plain, echoing the value raw inside a string.
      res.writeHead(200, { 'content-type': 'text/plain' });
      return res.end(JSON.stringify({ items: [{ id: 1, token: auth?.replace(/^Bearer /, '') ?? null }] }));
    case '/v1/big':
      res.writeHead(200, {
        'content-type': 'application/json',
        'content-length': String(6 * 1024 * 1024),
      });
      res.write(`{"auth":"${auth}","pad":"`);
      setTimeout(() => res.destroy(), 50);
      return;
    case '/v1/slow':
      setTimeout(() => json(200, { items: [{ auth }] }), 1500);
      return;
    case '/admin/orders':
      return json(200, { items: [{ admin: true, account }] });
    case '/v1/graphql':
      // Like a GraphQL endpoint: answers once the whole body is in, and only to POST.
      req.on('end', () => {
        if (req.method !== 'POST') return json(405, { error: 'POST only' });
        let query: unknown = null;
        try {
          query = (JSON.parse(body) as { query?: unknown }).query ?? null;
        } catch {
          query = 'invalid JSON';
        }
        json(200, {
          data: { viewer: { login: account, query, contentType: req.headers['content-type'] ?? null } },
        });
      });
      return;
    case '/v1/graphql-moved':
      res.writeHead(307, { location: '/v1/graphql' });
      return res.end();
    default:
      return json(404, { error: 'not found', url: req.url });
  }
}

// ---------------------------------------------------------------------------------------------------------------
// An app instance over a data directory, with the REST and MCP harnesses of server.test.ts.

type Init = {
  method?: string;
  body?: unknown;
  rawBody?: string;
  cookie?: string;
  headers?: Record<string, string>;
};

class Env {
  deps!: Deps;
  app!: ReturnType<typeof createApp>;
  /** Every response body and header seen by a client, for the canary. */
  readonly seen: string[] = [];
  readonly dir: string;
  private readonly clients: Client[] = [];

  constructor(dir?: string) {
    this.dir = dir ?? mkdtempSync(join(tmpdir(), 'patchbay-secrets-test-'));
  }

  async start(env: Record<string, string>) {
    const config = loadConfig({
      NODE_ENV: 'test',
      DATA_DIR: this.dir,
      OFFLINE: '1',
      DEV_LOGIN: '1',
      ADMIN_EMAILS: 'admin@example.com',
      PUBLIC_URL: BASE,
      PIPELINE_WORKERS: '0',
      ALLOW_PRIVATE_HOSTS: '127.0.0.1',
      PRIVATE_HOSTS_FOR: 'everyone',
      ...env,
    });
    this.deps = await createDeps(config, { upstreamTimeoutMs: 500 });
    // Tests write far faster than people; the budgets are covered elsewhere.
    const generous = () => new RateLimiter(100_000, 100_000);
    this.app = createApp({
      ...this.deps,
      limits: {
        api: generous(),
        writes: generous(),
        auth: generous(),
        mcp: generous(),
        creates: generous(),
        snapshots: generous(),
        exports: generous(),
      },
    });
    return this;
  }

  async close(removeDir = true) {
    for (const c of this.clients) await c.close().catch(() => {});
    this.deps.hub.close();
    await this.deps.pipeline.close();
    this.deps.db.close();
    if (removeDir) rmSync(this.dir, { recursive: true, force: true });
  }

  async call(path: string, init: Init = {}) {
    const headers: Record<string, string> = { origin: BASE, ...init.headers };
    const hasBody = init.body !== undefined || init.rawBody !== undefined;
    if (hasBody) headers['content-type'] = 'application/json';
    if (init.cookie) headers.cookie = init.cookie;
    const res = await this.app.request(`${BASE}${path}`, {
      method: init.method ?? (hasBody ? 'POST' : 'GET'),
      headers,
      ...(hasBody ? { body: init.rawBody ?? JSON.stringify(init.body) } : {}),
    });
    const text = await res.text();
    this.seen.push(text, JSON.stringify([...res.headers]));
    let json: any;
    try {
      json = JSON.parse(text);
    } catch {
      json = text;
    }
    return { status: res.status, json, text };
  }

  async login(email: string): Promise<string> {
    const res = await this.app.request(`${BASE}/auth/dev`, {
      method: 'POST',
      headers: { origin: BASE, 'content-type': 'application/json' },
      body: JSON.stringify({ email }),
    });
    return res.headers.get('set-cookie')!.split(';')[0]!;
  }

  async pat(cookie: string, scopes = ['dashboards:read', 'dashboards:write']): Promise<string> {
    return (await this.call('/api/tokens', { body: { name: 'agent', scopes }, cookie })).json.token;
  }

  async mcp(token: string): Promise<Client> {
    const client = new Client({ name: 'vitest', version: '1.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${token}` } },
        fetch: async (url, init) => {
          const res = await this.app.request(String(url), init as RequestInit);
          // Not awaited: a long-lived stream must not block the client.
          void res
            .clone()
            .text()
            .then((t) => this.seen.push(t, JSON.stringify([...res.headers])))
            .catch(() => {});
          return res;
        },
      }),
    );
    this.clients.push(client);
    return client;
  }

  async secret(cookie: string, over: Record<string, unknown> = {}): Promise<SecretInfo> {
    const res = await this.call('/api/secrets', {
      cookie,
      body: {
        name: `Secret ${randomBytes(3).toString('hex')}`,
        sendTo: `${api.origin}/v1/`,
        placement: 'bearer',
        value: value(),
        ...over,
      },
    });
    expect(res.status, res.text).toBe(201);
    return res.json;
  }

  async dashboard(cookie: string, visibility: 'public' | 'private' = 'private'): Promise<string> {
    return (await this.call('/api/dashboards', { body: { visibility }, cookie })).json.envelope.meta.id;
  }

  ops(id: string, cookie: string | undefined, ops: unknown[], extra: Record<string, unknown> = {}) {
    return this.call(`/api/dashboards/${id}/ops`, { body: { ops, ...extra }, ...(cookie ? { cookie } : {}) });
  }

  async data(id: string, datasetId: string, cookie?: string) {
    return (await this.call(`/api/dashboards/${id}/data/${datasetId}`, cookie ? { cookie } : {})).json;
  }
}

const http = (id: string, path: string, secrets?: string[], extra: Record<string, unknown> = {}) => ({
  id,
  name: id,
  source: { kind: 'http', url: `${api.origin}${path}`, ...(secrets ? { secrets } : {}) },
  ...extra,
});
const addDataset = (dataset: unknown) => ({ op: 'addDataset', dataset });
const text = (r: { content?: unknown }) =>
  (r.content as { type: string; text?: string }[]).find((c) => c.type === 'text')!.text!;

const KEY = key();
let env: Env;

beforeAll(async () => {
  api = await startFakeServer(answerApi);
  other = await startFakeServer(answerOther);
  env = await new Env().start({ SECRETS: 'users', SECRETS_KEY: KEY });
});

afterAll(async () => {
  await env?.close();
  await api?.close();
  await other?.close();
});

// ---------------------------------------------------------------------------------------------------------------

describe('managing secrets over REST', () => {
  it('creates, lists, renames, replaces and deletes, and never returns a value', async () => {
    const cookie = await env.login('manager@example.com');
    const me = await env.call('/api/me', { cookie });
    expect(me.json).toMatchObject({ secrets: 'users', canUseSecrets: true });
    expect((await env.call('/api/me')).json).toMatchObject({ user: null, canUseSecrets: false });

    const v = createCanary();
    const created = await env.call('/api/secrets', {
      cookie,
      body: {
        name: ' Shop API ',
        sendTo: `HTTP://127.0.0.1:${api.port}/v1`,
        placement: 'header',
        paramName: 'X-API-Key',
        value: ` ${v.value} `,
      },
    });
    expect(created.status).toBe(201);
    expect(created.json).toMatchObject({
      name: 'Shop API',
      origin: api.origin,
      pathPrefix: '/v1/',
      placement: 'header',
      paramName: 'X-API-Key',
      lastUsedAt: null,
    });
    const id = created.json.id;
    expect(Object.keys(created.json).sort()).toEqual(
      [
        'createdAt',
        'id',
        'lastUsedAt',
        'name',
        'origin',
        'paramName',
        'pathPrefix',
        'placement',
        'updatedAt',
      ].sort(),
    );

    const dash = await env.dashboard(cookie);
    expect((await env.ops(dash, cookie, [addDataset(http('orders', '/v1/orders', [id]))])).status).toBe(200);
    const list = await env.call('/api/secrets', { cookie });
    expect(list.json).toMatchObject({ mode: 'users', canUseSecrets: true });
    expect(list.json.secrets).toHaveLength(1);
    expect(list.json.secrets[0]).toMatchObject({
      id,
      sentAs: 'Header X-API-Key',
      usedBy: [{ dashboardId: dash, datasetId: 'orders', datasetName: 'orders' }],
    });

    const renamed = await env.call(`/api/secrets/${id}`, { method: 'PATCH', body: { name: 'Shop' }, cookie });
    expect(renamed.json.name).toBe('Shop');
    const v2 = createCanary();
    const replaced = await env.call(`/api/secrets/${id}/value`, {
      method: 'PUT',
      body: { value: v2.value },
      cookie,
    });
    expect(replaced.status).toBe(200);
    expect(replaced.json.origin).toBe(api.origin);
    // The binding cannot be changed: there is no field for it.
    const rebind = await env.call(`/api/secrets/${id}`, {
      method: 'PATCH',
      body: { name: 'Shop', sendTo: 'https://evil.example/' },
      cookie,
    });
    expect(rebind.status).toBe(400);

    // Another user sees and touches nothing.
    const otherUser = await env.login('other-manager@example.com');
    expect((await env.call('/api/secrets', { cookie: otherUser })).json.secrets).toEqual([]);
    expect((await env.call(`/api/secrets/${id}`, { method: 'DELETE', cookie: otherUser })).status).toBe(404);
    expect(
      (
        await env.call(`/api/secrets/${id}/value`, {
          method: 'PUT',
          body: { value: value() },
          cookie: otherUser,
        })
      ).status,
    ).toBe(404);

    expect((await env.call(`/api/secrets/${id}`, { method: 'DELETE', cookie })).status).toBe(200);
    expect((await env.call('/api/secrets', { cookie })).json.secrets).toEqual([]);
    v.assertAbsent(...env.seen);
    v2.assertAbsent(...env.seen);
  });

  it('validates input without repeating the value', async () => {
    const cookie = await env.login('validator@example.com');
    const v = createCanary();
    const bad = async (over: Record<string, unknown>, message: RegExp) => {
      const res = await env.call('/api/secrets', {
        cookie,
        body: { name: 'X', sendTo: `${api.origin}/`, placement: 'bearer', value: v.value, ...over },
      });
      expect(res.status, JSON.stringify(over)).toBe(400);
      expect(res.json.error).toMatch(message);
      v.assertAbsent(res.text);
    };
    // Plain http:// goes only to a host the operator lists by name or address.
    await bad({ sendTo: 'http://api.example.com/' }, /listed in ALLOW_PRIVATE_HOSTS by name or address/);
    await bad({ sendTo: `${api.origin}/v1/?key=1` }, /query/);
    await bad({ sendTo: `http://u:p@127.0.0.1:${api.port}/` }, /user name/);
    await bad({ placement: 'header', paramName: 'Host' }, /cannot carry/);
    await bad({ placement: 'header' }, /header name/);
    await bad({ placement: 'query', paramName: 'a b' }, /Query parameter names/);
    await bad({ placement: 'bearer', paramName: 'X' }, /no parameter/);
    await bad({ value: `Bearer ${v.value}` }, /only the token/);
    await bad({ value: 'short' }, /at least 8/);
    await bad({ value: `${v.value}\n${v.value}` }, /control characters/);
    await bad({ name: '' }, /Names are/);
    await bad({ placement: 'cookie' }, /placement/);
    await bad({ extra: 1 }, /extra/);
    // A malformed body quotes its input in JSON.parse's message; it must not come back.
    const broken = await env.call('/api/secrets', { cookie, rawBody: `{"value": "${v.value}", oops}` });
    expect(broken.status).toBe(400);
    v.assertAbsent(broken.text);
  });

  it('sends secrets only to https:// on a server without private hosts', async () => {
    // Validation only: no loopback server answers https on port 443, so nothing here is fetched.
    const open = await new Env().start({ SECRETS: 'users', SECRETS_KEY: key(), ALLOW_PRIVATE_HOSTS: '' });
    try {
      const cookie = await open.login('public-validator@example.com');
      const v = createCanary();
      const create = (sendTo: string) =>
        open.call('/api/secrets', {
          cookie,
          body: { name: 'X', sendTo, placement: 'bearer', value: v.value },
        });
      for (const sendTo of ['http://api.example.com/', `${api.origin}/v1/`]) {
        const res = await create(sendTo);
        expect(res.status, sendTo).toBe(400);
        expect(res.json.error).toBe('Secrets are only sent to https:// addresses');
      }
      // An address the fetch refuses before connecting could never be used: answered at save time.
      for (const sendTo of ['https://192.168.1.10/api/', 'https://[::1]/', 'https://3232235786/']) {
        const res = await create(sendTo);
        expect(res.status, sendTo).toBe(400);
        expect(res.json.error, sendTo).toBe('URLs pointing to private or local networks are not allowed');
      }
      const upper = await create('https://API.example.com/v1');
      expect(upper.status, upper.text).toBe(201);
      expect(upper.json).toMatchObject({ origin: 'https://api.example.com', pathPrefix: '/v1/' });
      v.assertAbsent(...open.seen);
    } finally {
      await open.close();
    }
  });

  it('refuses every bearer token for writes, and cross-site requests', async () => {
    const cookie = await env.login('tokens@example.com');
    const user = env.deps.users.upsert({ email: 'tokens@example.com', name: 'Tokens' });
    const existing = await env.secret(cookie);
    const pat = await env.pat(cookie);
    const oauth = env.deps.tokens.issueOAuth(
      user.id,
      'client',
      ['dashboards:read', 'dashboards:write'],
      `${BASE}/mcp`,
    );
    // OAuth access tokens do not reach the REST API at all (they are bound to /mcp).
    for (const path of ['/api/secrets', `/api/secrets/${existing.id}`]) {
      const headers = { authorization: `Bearer ${oauth.accessToken}` };
      expect((await env.call(path, { method: 'DELETE', headers })).status).toBe(401);
    }
    for (const token of [pat]) {
      const headers = { authorization: `Bearer ${token}` };
      const body = { name: 'T', sendTo: `${api.origin}/`, placement: 'bearer', value: value() };
      const attempts = [
        await env.call('/api/secrets', { body, headers }),
        await env.call(`/api/secrets/${existing.id}/value`, {
          method: 'PUT',
          body: { value: value() },
          headers,
        }),
        await env.call(`/api/secrets/${existing.id}`, { method: 'PATCH', body: { name: 'T' }, headers }),
        await env.call(`/api/secrets/${existing.id}`, { method: 'DELETE', headers }),
      ];
      for (const a of attempts) {
        expect(a.status).toBe(403);
        expect(a.json.error).toMatch(/web app/);
      }
      // Listing is fine: metadata only.
      expect((await env.call('/api/secrets', { headers })).json.secrets[0].id).toBe(existing.id);
    }
    const crossSite = await env.call('/api/secrets', {
      cookie,
      headers: { origin: 'https://evil.example' },
      body: { name: 'T', sendTo: `${api.origin}/`, placement: 'bearer', value: value() },
    });
    expect(crossSite.status).toBe(403);
    expect(
      (
        await env.call(`/api/secrets/${existing.id}`, {
          method: 'DELETE',
          cookie,
          headers: { origin: 'https://evil.example' },
        })
      ).status,
    ).toBe(403);
    expect((await env.call('/api/secrets', { cookie })).json.secrets).toHaveLength(1);
  });

  it('limits secrets per user', async () => {
    const cookie = await env.login('hoarder@example.com');
    for (let i = 0; i < 20; i++) await env.secret(cookie, { name: `S${i}` });
    const res = await env.call('/api/secrets', {
      cookie,
      body: { name: 'S20', sendTo: `${api.origin}/`, placement: 'bearer', value: value() },
    });
    expect(res.status).toBe(400);
    expect(res.json.error).toMatch(/up to 20/);
  });

  it('shows the operator counts per user, never names or values', async () => {
    const admin = await env.login('admin@example.com');
    const res = await env.call('/api/admin/secrets', { cookie: admin });
    expect(res.status).toBe(200);
    expect(res.json.users.find((u: { email: string }) => u.email === 'hoarder@example.com').secrets).toBe(20);
    expect(res.text).not.toMatch(/"name"|S19/);
    expect(
      (await env.call('/api/admin/secrets', { cookie: await env.login('nobody@example.com') })).status,
    ).toBe(403);
  });
});

describe('fetching with secrets', () => {
  it('sends each placement to the bound address only, and redacts echoes', async () => {
    const cookie = await env.login('fetcher@example.com');
    const bearer = createCanary('bearer');
    const header = createCanary('header');
    // Digits only, so the upstream can also echo it as a JSON number; a canary has letters, so this one is checked
    // by hand.
    const query = `9${String(randomBytes(5).readUIntBE(0, 5)).padStart(13, '0')}`;
    const b = await env.secret(cookie, { value: bearer.value });
    const h = await env.secret(cookie, { placement: 'header', paramName: 'X-API-Key', value: header.value });
    const q = await env.secret(cookie, { placement: 'query', paramName: 'api_key', value: query });
    const dash = await env.dashboard(cookie);
    const res = await env.ops(dash, cookie, [
      addDataset(http('who', '/v1/whoami?city=Oslo%20Center&x=a+b', [b.id, h.id, q.id])),
    ]);
    expect(res.status, res.text).toBe(200);
    const mark = api.requests.length;
    const result = await env.data(dash, 'who', cookie);
    expect(result.error).toBeUndefined();
    const sent = api.requests.slice(mark);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.headers.host).toBe(`127.0.0.1:${api.port}`);
    expect(sent[0]!.headers.authorization).toBe(`Bearer ${bearer.value}`);
    expect(sent[0]!.headers['x-api-key']).toBe(header.value);
    // The document's own query keeps its exact encoding; the secret is appended.
    expect(sent[0]!.url).toBe(`/v1/whoami?city=Oslo%20Center&x=a+b&api_key=${query}`);
    const row = result.table.rows[0];
    expect(row.account).toMatch(/^acct-[0-9a-f]{8}$/);
    expect(row.echoAuth).toBe('Bearer [REDACTED]');
    expect(row.echoKey).toBe('[REDACTED]');
    expect(row.echoUrl).toBe('/v1/whoami?city=Oslo%20Center&x=a+b&api_key=[REDACTED]');
    expect(row.numeric).toBe('[REDACTED]');
    bearer.assertAbsent(result);
    header.assertAbsent(result);
    expect(JSON.stringify(result)).not.toContain(query);
    expect(Object.keys(row).some((k) => k.startsWith('key:') && k.includes('[REDACTED]'))).toBe(true);
    // The document holds ids only.
    const doc = await env.call(`/api/dashboards/${dash}`, { cookie });
    expect(doc.json.doc.datasets[0].source.secrets).toEqual([b.id, h.id, q.id]);
    expect(
      env.deps.secrets.info(env.deps.users.upsert({ email: 'fetcher@example.com', name: 'F' }).id, b.id)!
        .lastUsedAt,
    ).toBeTruthy();
  });

  it('follows redirects that stay inside the binding and stops at any other', async () => {
    const cookie = await env.login('redirects@example.com');
    const v = createCanary();
    const s = await env.secret(cookie, { value: v.value });
    const dash = await env.dashboard(cookie);
    await env.ops(dash, cookie, [
      addDataset(http('same', '/v1/redirect-same', [s.id])),
      addDataset(http('other', '/v1/redirect-other', [s.id])),
      addDataset(http('outside', '/v1/redirect-outside', [s.id])),
      addDataset(http('echo', '/v1/redirect-echo', [s.id])),
    ]);
    let mark = api.requests.length;
    const markOther = other.requests.length;
    const same = await env.data(dash, 'same', cookie);
    expect(same.error).toBeUndefined();
    expect(same.table.rows).toHaveLength(2);
    expect(api.requests.slice(mark).map((r) => [r.url, r.headers.authorization])).toEqual([
      ['/v1/redirect-same', `Bearer ${v.value}`],
      ['/v1/orders', `Bearer ${v.value}`],
    ]);
    for (const id of ['other', 'outside', 'echo']) {
      mark = api.requests.length;
      const r = await env.data(dash, id, cookie);
      expect(r.error).toBe(
        `The API redirected to another address. Credentials are only sent to ${api.origin}/v1/, so the request was stopped.`,
      );
      // The upstream chose that address and may choose another: asking again may help.
      expect(r).not.toHaveProperty('lasting');
      // Only the first request reached the bound origin; nothing was sent outside the prefix.
      expect(api.requests.slice(mark).map((x) => x.url)).toEqual([`/v1/redirect-${id}`]);
      v.assertAbsent(r);
    }
    // The second origin received nothing at all, not even an anonymous request.
    expect(other.requests.slice(markOther)).toEqual([]);
  });

  it('follows a same-origin redirect that keeps the query string with a query secret', async () => {
    const cookie = await env.login('slash@example.com');
    const v = createCanary('q');
    const q = await env.secret(cookie, { placement: 'query', paramName: 'api_key', value: v.value });
    const dash = await env.dashboard(cookie);
    await env.ops(dash, cookie, [
      addDataset(http('slash', '/v1/slash?city=Oslo', [q.id])),
      addDataset(http('other-key', '/v1/redirect-other-key', [q.id])),
    ]);
    const mark = api.requests.length;
    const result = await env.data(dash, 'slash', cookie);
    expect(result.error).toBeUndefined();
    expect(result.table.rows).toHaveLength(1);
    expect(api.requests.slice(mark).map((r) => r.url)).toEqual([
      `/v1/slash?city=Oslo&api_key=${v.value}`,
      `/v1/slash/?city=Oslo&api_key=${v.value}`,
    ]);
    // A redirect that sets the parameter to another value is still refused.
    const otherKey = await env.data(dash, 'other-key', cookie);
    expect(otherKey.error).toMatch(/The API redirected to another address/);
    expect(otherKey).not.toHaveProperty('lasting');
    v.assertAbsent(result, otherKey);
  });

  it('keeps upstream bodies out of errors and resolves nothing it should not', async () => {
    const cookie = await env.login('errors@example.com');
    const v = createCanary();
    const s = await env.secret(cookie, { value: v.value });
    const dash = await env.dashboard(cookie);
    await env.ops(dash, cookie, [
      addDataset(http('unauth', '/v1/unauthorized', [s.id])),
      addDataset(http('invalid', '/v1/invalid', [s.id])),
      addDataset(http('big', '/v1/big', [s.id])),
      addDataset(http('slow', '/v1/slow', [s.id])),
      addDataset(http('nested', '/v1/nested', [s.id])),
    ]);
    const results = [];
    for (const [id, error] of [
      ['unauth', 'Upstream responded 401'],
      ['invalid', 'Response is not valid JSON'],
      ['nested', 'The response nests deeper than 64 levels'],
      ['big', 'Response larger than 5 MB'],
      ['slow', 'Request timed out'],
    ] as const) {
      const r = await env.data(dash, id, cookie);
      expect(r.error, id).toBe(error);
      results.push(r);
    }
    // Each of these upstream answers echoes the credential (in the body, or as the start of a cut-off body).
    v.assertAbsent(...results);
  });
});

describe('credentials resolved through the vault', () => {
  /** The stored row opened with the server's key, read with SQL only, so the check does not use the code under test. */
  const opensWithKey = (e: Env, id: string): string | null => {
    const r = e.deps.db.prepare('SELECT * FROM secrets WHERE id = ?').get(id) as Record<string, any>;
    const row: VaultSecretRow = {
      id: r.id,
      ref: r.id,
      owner: r.user_id,
      revision: r.revision,
      binding: {
        kind: 'http',
        origin: r.origin,
        pathPrefix: r.path_prefix,
        placement: r.placement,
        paramName: r.param_name,
      },
      keyId: r.key_id,
      sealed: r.sealed,
    };
    return e.deps.config.secrets.keyring!.open(row.keyId, row.sealed, aadFor(row));
  };
  const sealedOf = (e: Env, id: string) =>
    (e.deps.db.prepare('SELECT sealed FROM secrets WHERE id = ?').get(id) as { sealed: string }).sealed;
  const UNDECRYPTABLE = 'Credentials could not be decrypted on this server.';

  it('a damaged ciphertext is refused before any request', async () => {
    const cookie = await env.login('damaged@example.com');
    const v = createCanary();
    const s = await env.secret(cookie, { value: v.value });
    const dash = await env.dashboard(cookie);
    await env.ops(dash, cookie, [addDataset(http('orders', '/v1/orders', [s.id]))]);
    expect(opensWithKey(env, s.id)).toBe(v.value);
    // `v2.<iv>.<tag>.<ct>`: a character in the middle of the ciphertext carries six significant bits (only the last
    // one of a segment may carry padding bits), so changing it always changes the bytes.
    const parts = sealedOf(env, s.id).split('.');
    const ct = parts[3]!;
    const at = Math.floor(ct.length / 2);
    parts[3] = `${ct.slice(0, at)}${ct[at] === 'A' ? 'B' : 'A'}${ct.slice(at + 1)}`;
    env.deps.db.prepare('UPDATE secrets SET sealed = ? WHERE id = ?').run(parts.join('.'), s.id);
    expect(opensWithKey(env, s.id)).toBeNull();

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const mark = api.requests.length;
      const first = await env.call(`/api/dashboards/${dash}/data/orders`, { cookie });
      expect(first.status).toBe(200);
      expect(first.json).toMatchObject({ error: UNDECRYPTABLE, lasting: true });
      const second = await env.data(dash, 'orders', cookie);
      expect(second).toMatchObject({ error: UNDECRYPTABLE, lasting: true });
      // Refused up front: not even an anonymous request went out.
      expect(api.requests.length).toBe(mark);
      const about = warn.mock.calls.filter((args) => args.join(' ').includes(s.id));
      expect(about).toEqual([
        [`[patchbay] secret ${s.id} cannot be decrypted with the configured SECRETS_KEY`],
      ]);
      v.assertAbsent(warn.mock.calls, first.text, second);
    } finally {
      warn.mockRestore();
    }
  });

  it('a row that stops opening between two hops gets the same message and warning', async () => {
    const cookie = await env.login('between-hops@example.com');
    const v = createCanary();
    const s = await env.secret(cookie, { value: v.value });
    const dash = await env.dashboard(cookie);
    await env.ops(dash, cookie, [addDataset(http('moved', '/v1/redirect-after-hook', [s.id]))]);
    // Still a binding the redirect target matches, but no longer the one the value was sealed with.
    betweenHops = () => {
      env.deps.db.prepare("UPDATE secrets SET path_prefix = '/' WHERE id = ?").run(s.id);
    };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const mark = api.requests.length;
      const res = await env.call(`/api/dashboards/${dash}/data/moved`, { cookie });
      expect(res.json).toMatchObject({ error: UNDECRYPTABLE, lasting: true });
      // The first hop passed the up-front check and went out; the redirect was never followed.
      expect(api.requests.slice(mark).map((r) => [r.url, r.headers.authorization])).toEqual([
        ['/v1/redirect-after-hook', `Bearer ${v.value}`],
      ]);
      const about = warn.mock.calls.filter((args) => args.join(' ').includes(s.id));
      expect(about).toEqual([
        [`[patchbay] secret ${s.id} cannot be decrypted with the configured SECRETS_KEY`],
      ]);
      v.assertAbsent(warn.mock.calls, res.text);
    } finally {
      betweenHops = null;
      warn.mockRestore();
    }
  });

  it('a sealed value that is not text takes the undecryptable path, never a raw TypeError', async () => {
    const cookie = await env.login('blob-sealed@example.com');
    const v = createCanary();
    const s = await env.secret(cookie, { value: v.value });
    const dash = await env.dashboard(cookie);
    await env.ops(dash, cookie, [addDataset(http('orders', '/v1/orders', [s.id]))]);
    // The table is STRICT; a copy without types stands in for a database edited or restored by hand.
    env.deps.db.exec(
      'PRAGMA foreign_keys = OFF; ALTER TABLE secrets RENAME TO secrets_typed; CREATE TABLE secrets AS SELECT * FROM secrets_typed; PRAGMA foreign_keys = ON;',
    );
    try {
      env.deps.db.prepare("UPDATE secrets SET sealed = X'0102' WHERE id = ?").run(s.id);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const mark = api.requests.length;
        const res = await env.call(`/api/dashboards/${dash}/data/orders`, { cookie });
        expect(res.status, res.text).toBe(200);
        expect(res.json).toMatchObject({ error: UNDECRYPTABLE, lasting: true });
        expect(res.text).not.toMatch(/TypeError|split/);
        expect(api.requests.length).toBe(mark);
      } finally {
        warn.mockRestore();
      }
    } finally {
      env.deps.db.exec(
        'PRAGMA foreign_keys = OFF; DROP TABLE secrets; ALTER TABLE secrets_typed RENAME TO secrets; PRAGMA foreign_keys = ON;',
      );
    }
  });

  it('binding columns that are not text refuse the dataset generically, and the owner gets a clear answer', async () => {
    const cookie = await env.login('blob-binding@example.com');
    // A query secret: its parameter name is compared with the URL's before anything is opened.
    const query = await env.secret(cookie, { placement: 'query', paramName: 'api_key' });
    const bearer = await env.secret(cookie);
    const dash = await env.dashboard(cookie);
    await env.ops(dash, cookie, [
      addDataset(http('query', '/v1/orders', [query.id])),
      addDataset(http('bearer', '/v1/orders?b=1', [bearer.id])),
    ]);
    env.deps.db.exec(
      'PRAGMA foreign_keys = OFF; ALTER TABLE secrets RENAME TO secrets_typed; CREATE TABLE secrets AS SELECT * FROM secrets_typed; PRAGMA foreign_keys = ON;',
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      // BLOBs where the parameter name and the origin belong (a TEXT column without STRICT keeps a BLOB as it is).
      env.deps.db.prepare("UPDATE secrets SET param_name = X'3432' WHERE id = ?").run(query.id);
      env.deps.db.prepare("UPDATE secrets SET origin = X'0102' WHERE id = ?").run(bearer.id);
      const mark = api.requests.length;
      // The parameter name read as empty: the row no longer opens under its own binding (bindingOf's guard). The origin
      // read as empty: the URL is outside the binding.
      for (const [id, message] of [
        ['query', UNDECRYPTABLE],
        ['bearer', 'Credentials for this source are bound to another address.'],
      ] as const) {
        const res = await env.call(`/api/dashboards/${dash}/data/${id}`, { cookie });
        expect(res.status, res.text).toBe(200);
        expect(res.json.lasting, id).toBe(true);
        expect(res.json.error, id).toBe(message);
        expect(res.text, id).not.toMatch(/TypeError|toLowerCase|is not a function/);
      }
      expect(api.requests.length).toBe(mark);
      for (const s of [query, bearer]) {
        const res = await env.call(`/api/secrets/${s.id}/value`, {
          method: 'PUT',
          body: { value: value() },
          cookie,
        });
        expect(res.status, res.text).toBe(409);
        expect(res.json.error).toBe(
          'This secret is damaged in the database and cannot take a new value. Delete it and create it again.',
        );
      }
    } finally {
      warn.mockRestore();
      env.deps.db.exec(
        'PRAGMA foreign_keys = OFF; DROP TABLE secrets; ALTER TABLE secrets_typed RENAME TO secrets; PRAGMA foreign_keys = ON;',
      );
    }
  });

  it('a failing read of the rows themselves gets the same refusals, never the error', async () => {
    const cookie = await env.login('store-get@example.com');
    const owner = env.deps.users.upsert({ email: 'store-get@example.com', name: 'G' });
    const s = await env.secret(cookie);
    const dash = await env.dashboard(cookie);
    await env.ops(dash, cookie, [addDataset(http('orders', '/v1/orders', [s.id]))]);
    const real = env.deps.secrets.storeFor(owner.id);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      for (const [error, lasting] of [
        [new TypeError('row.binding is not a function store-detail-x9'), true],
        [Object.assign(new Error('disk I/O error store-detail-x9'), { code: 'ERR_SQLITE_ERROR' }), undefined],
      ] as const) {
        const spy = vi.spyOn(env.deps.secrets, 'storeFor').mockReturnValue({
          ...real,
          get: async () => {
            throw error;
          },
        });
        try {
          const mark = api.requests.length;
          const res = await env.call(`/api/dashboards/${dash}/data/orders`, { cookie });
          expect(res.status, res.text).toBe(200);
          expect(res.json.error).toBe('Credentials for this source are not available.');
          expect(res.json.lasting, error.name).toBe(lasting);
          expect(res.text).not.toMatch(/store-detail|not a function|I\/O/);
          expect(api.requests.length).toBe(mark);
        } finally {
          spy.mockRestore();
        }
      }
    } finally {
      warn.mockRestore();
    }
  });

  it('a new value repairs a row whose sealed value or key id is not text', async () => {
    const cookie = await env.login('blob-repair@example.com');
    const sealedBad = await env.secret(cookie);
    const keyBad = await env.secret(cookie);
    const dash = await env.dashboard(cookie);
    await env.ops(dash, cookie, [
      addDataset(http('sealed', '/v1/orders', [sealedBad.id])),
      addDataset(http('key', '/v1/orders?k=1', [keyBad.id])),
    ]);
    env.deps.db.exec(
      'PRAGMA foreign_keys = OFF; ALTER TABLE secrets RENAME TO secrets_typed; CREATE TABLE secrets AS SELECT * FROM secrets_typed; PRAGMA foreign_keys = ON;',
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      env.deps.db.prepare("UPDATE secrets SET sealed = X'0102' WHERE id = ?").run(sealedBad.id);
      env.deps.db.prepare('UPDATE secrets SET key_id = CAST(key_id AS BLOB) WHERE id = ?').run(keyBad.id);
      expect((await env.data(dash, 'sealed', cookie)).error).toBe(UNDECRYPTABLE);
      // The value is exactly what a new one overwrites, so replacing it is the repair.
      for (const s of [sealedBad, keyBad]) {
        const res = await env.call(`/api/secrets/${s.id}/value`, {
          method: 'PUT',
          body: { value: value() },
          cookie,
        });
        expect(res.status, res.text).toBe(200);
      }
      for (const id of ['sealed', 'key'])
        expect((await env.data(dash, id, cookie)).error, id).toBeUndefined();
    } finally {
      warn.mockRestore();
      env.deps.db.exec(
        'PRAGMA foreign_keys = OFF; DROP TABLE secrets; ALTER TABLE secrets_typed RENAME TO secrets; PRAGMA foreign_keys = ON;',
      );
    }
  });

  it('a transient failure of a secret (a locked database) is refused for now, not for good', async () => {
    const cookie = await env.login('secret-locked@example.com');
    const owner = env.deps.users.upsert({ email: 'secret-locked@example.com', name: 'L' });
    const s = await env.secret(cookie);
    const dash = await env.dashboard(cookie);
    await env.ops(dash, cookie, [addDataset(http('orders', '/v1/orders', [s.id]))]);
    const real = env.deps.secrets.resolverFor(owner.id);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const spy = vi.spyOn(env.deps.secrets, 'resolverFor').mockReturnValue({
      resolveForHttp: async () => {
        throw Object.assign(new Error('database is locked secret-detail-x9'), { code: 'ERR_SQLITE_ERROR' });
      },
    } as never);
    try {
      const mark = api.requests.length;
      const res = await env.call(`/api/dashboards/${dash}/data/orders`, { cookie });
      expect(res.status, res.text).toBe(200);
      expect(res.json.error).toBe('Credentials for this source are not available.');
      expect(res.json.lasting).toBeUndefined();
      expect(res.text).not.toMatch(/locked|secret-detail/);
      expect(api.requests.length).toBe(mark);
      const about = warn.mock.calls.map((a) => a.join(' ')).filter((l) => l.includes(s.id));
      expect(about).toEqual([`[patchbay] secret ${s.id} cannot be used: Error ERR_SQLITE_ERROR`]);
    } finally {
      spy.mockRestore();
      warn.mockRestore();
    }
    // Once the database answers again, the next load works: nothing was remembered as lasting.
    expect(real).toBeDefined();
    const again = await env.call(`/api/dashboards/${dash}/data/orders`, { cookie });
    expect(again.json.error).toBeUndefined();
  });

  it('any other failure of a secret is a lasting generic refusal, before the request and on a hop', async () => {
    const cookie = await env.login('secret-failure@example.com');
    const owner = env.deps.users.upsert({ email: 'secret-failure@example.com', name: 'F' });
    const s = await env.secret(cookie);
    const dash = await env.dashboard(cookie);
    await env.ops(dash, cookie, [addDataset(http('orders', '/v1/orders', [s.id]))]);
    const leak = 'internal-detail-x9';
    const real = env.deps.secrets.resolverFor(owner.id);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      for (const failOnHop of [false, true]) {
        let calls = 0;
        // The up-front check is the first call, each hop the next ones.
        const spy = vi.spyOn(env.deps.secrets, 'resolverFor').mockReturnValue({
          resolveForHttp: async (...args: Parameters<typeof real.resolveForHttp>) => {
            calls += 1;
            if (!failOnHop || calls > 1) throw new TypeError(`sealed.split is not a function ${leak}`);
            return real.resolveForHttp(...args);
          },
        } as never);
        try {
          const mark = api.requests.length;
          const res = await env.call(`/api/dashboards/${dash}/data/orders?n=${String(failOnHop)}`, {
            cookie,
          });
          expect(res.status, res.text).toBe(200);
          expect(res.json, String(failOnHop)).toMatchObject({
            error: 'Credentials for this source are not available.',
            lasting: true,
          });
          expect(res.text).not.toMatch(/TypeError|split|internal-detail/);
          expect(api.requests.length).toBe(mark);
        } finally {
          spy.mockRestore();
        }
      }
      const about = warn.mock.calls.map((a) => a.join(' ')).filter((l) => l.includes(s.id));
      expect(about.length).toBeGreaterThan(0);
      expect(about.join('\n')).not.toContain(leak);
    } finally {
      warn.mockRestore();
    }
  });

  it('a row whose binding the AAD refuses takes the undecryptable path', async () => {
    // Only a hand-edited database holds such a row: the API validates every binding field.
    const cookie = await env.login('aad-refused@example.com');
    const v = createCanary();
    const s = await env.secret(cookie, { placement: 'header', paramName: 'X-API-Key', value: v.value });
    const dash = await env.dashboard(cookie);
    await env.ops(dash, cookie, [addDataset(http('orders', '/v1/orders', [s.id]))]);
    env.deps.db.prepare("UPDATE secrets SET param_name = 'X-API-Key\u0001' WHERE id = ?").run(s.id);
    expect(() => opensWithKey(env, s.id)).toThrow(TypeError);

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const mark = api.requests.length;
      for (let i = 0; i < 2; i += 1) {
        const res = await env.call(`/api/dashboards/${dash}/data/orders`, { cookie });
        expect(res.status, res.text).toBe(200);
        expect(res.json).toMatchObject({ error: UNDECRYPTABLE, lasting: true });
      }
      expect(api.requests.length).toBe(mark);
      expect(warn.mock.calls.filter((args) => args.join(' ').includes(s.id))).toHaveLength(1);
      v.assertAbsent(warn.mock.calls);
    } finally {
      warn.mockRestore();
    }
  });

  it("a fetch with a secret leaves the vault's process-wide value set empty", async () => {
    const cookie = await env.login('process-set@example.com');
    const v = createCanary();
    const s = await env.secret(cookie, { placement: 'header', paramName: 'X-API-Key', value: v.value });
    const dash = await env.dashboard(cookie);
    await env.ops(dash, cookie, [addDataset(http('orders', '/v1/orders', [s.id]))]);
    const mark = api.requests.length;
    const res = await env.call(`/api/dashboards/${dash}/data/orders`, { cookie });
    expect(res.status, res.text).toBe(200);
    // The value was really resolved and sent (the up-front check and every hop), yet never remembered.
    expect(api.requests.slice(mark).map((r) => r.headers['x-api-key'])).toContain(v.value);
    expect(getResolvedSecretValues()).not.toContain(v.value);
    expect(getResolvedSecretValues()).toEqual([]);
  });

  it('redacts an echo the raw body hides: escaped JSON in a string, a number in exponent notation', async () => {
    const cookie = await env.login('hidden-echo@example.com');
    // "/" and "+" are the characters encoders treat differently.
    const slashy = `sk_live_ab/c+d=${randomBytes(4).toString('hex')}`;
    const digits = `9${randomBytes(4).readUInt32BE(0).toString().padStart(10, '1')}`;
    const bearer = await env.secret(cookie, { value: slashy });
    const keyed = await env.secret(cookie, { placement: 'header', paramName: 'X-API-Key', value: digits });
    const dash = await env.dashboard(cookie);
    await env.ops(dash, cookie, [
      addDataset(http('nested', '/v1/echo-nested', [bearer.id])),
      addDataset(http('upper', '/v1/echo-nested-upper', [bearer.id])),
      addDataset(http('plain', '/v1/echo-nested-plain', [bearer.id])),
      addDataset(http('number', '/v1/echo-number', [keyed.id])),
    ]);
    const leaked = (r: unknown) => {
      const text = JSON.stringify(r);
      return text.includes('sk_live_ab') || text.includes(digits.slice(1, 9));
    };
    for (const id of ['nested', 'upper', 'plain']) {
      const r = await env.data(dash, id, cookie);
      expect(r.error, id).toBeUndefined();
      expect(r.table.rows, id).toEqual([{ id: 1, request: '[REDACTED]' }]);
      expect(leaked(r), id).toBe(false);
    }
    const n = await env.data(dash, 'number', cookie);
    expect(n.error).toBeUndefined();
    expect(n.table.rows).toEqual([{ id: 1, n: '[REDACTED]' }]);
    expect(leaked(n)).toBe(false);
    // A raw echo in JSON sent as text/plain: the package redacts the text, which keeps this body valid JSON.
    await env.ops(dash, cookie, [addDataset(http('plain-raw', '/v1/echo-plain', [bearer.id]))]);
    const plain = await env.data(dash, 'plain-raw', cookie);
    expect(plain.error).toBeUndefined();
    expect(plain.table.rows).toEqual([{ id: 1, token: '[REDACTED]' }]);
    expect(leaked(plain)).toBe(false);
  });

  it('an echoed secret never leaves the fetch', async () => {
    const cookie = await env.login('echoed@example.com');
    const owner = env.deps.users.upsert({ email: 'echoed@example.com', name: 'E' });
    const v = createCanary();
    const s = await env.secret(cookie, { value: v.value });
    const dash = await env.dashboard(cookie);
    await env.ops(dash, cookie, [
      addDataset(http('body', '/v1/echo-body', [s.id])),
      addDataset(http('header', '/v1/echo-header', [s.id])),
      addDataset(http('location', '/v1/echo-location', [s.id])),
    ]);
    const datasets = (await env.deps.store.readDoc(dash))!.datasets;
    const logs: string[] = [];
    const capture = (...args: unknown[]) => {
      logs.push(args.map((a) => (typeof a === 'string' ? a : inspect(a, { depth: 8 }))).join(' '));
    };
    const spies = [
      ...(['log', 'info', 'warn', 'error', 'debug'] as const).map((m) =>
        vi.spyOn(console, m).mockImplementation(capture),
      ),
      vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown) => {
        logs.push(String(chunk));
        return true;
      }) as never),
      vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: unknown) => {
        logs.push(String(chunk));
        return true;
      }) as never),
    ];
    const markApi = api.requests.length;
    const markOther = other.requests.length;
    const outputs: unknown[] = [];
    try {
      for (const [id, error] of [
        ['body', 'Upstream responded 500'],
        ['header', 'Upstream responded 500'],
        [
          'location',
          `The API redirected to another address. Credentials are only sent to ${api.origin}/v1/, so the request was stopped.`,
        ],
      ] as const) {
        const dataset = datasets.find((d) => d.id === id)!;
        // The dataset error as DataService returns it, then the same request again (from its cache or fetched
        // anew), then the page's own request with its headers.
        const resolved = await env.deps.data.resolve({ id: dash, ownerId: owner.id }, dataset);
        const again = await env.deps.data.resolve({ id: dash, ownerId: owner.id }, dataset);
        const page = await env.call(`/api/dashboards/${dash}/data/${id}`, { cookie });
        expect(resolved.error, id).toBe(error);
        expect(again.error, id).toBe(error);
        expect(page.json.error, id).toBe(error);
        outputs.push(resolved, again, page.text, env.seen.at(-1));
      }
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    // The upstream really received the value on every request, so each answer did echo it.
    const sent = api.requests.slice(markApi);
    expect(sent.length).toBeGreaterThanOrEqual(3);
    expect(sent.every((r) => r.headers.authorization === `Bearer ${v.value}`)).toBe(true);
    expect(other.requests.slice(markOther)).toEqual([]);
    v.assertAbsent(...outputs, ...logs);
  });

  it('records use at most once a minute', async () => {
    const cookie = await env.login('used@example.com');
    const s = await env.secret(cookie);
    const dash = await env.dashboard(cookie);
    await env.ops(dash, cookie, [
      addDataset(http('a', '/v1/orders?use=a', [s.id])),
      addDataset(http('b', '/v1/orders?use=b', [s.id])),
    ]);
    const lastUsed = () =>
      (
        env.deps.db.prepare('SELECT last_used_at FROM secrets WHERE id = ?').get(s.id) as {
          last_used_at: string | null;
        }
      ).last_used_at;
    expect(lastUsed()).toBeNull();
    const mark = api.requests.length;
    expect((await env.data(dash, 'a', cookie)).error).toBeUndefined();
    const first = lastUsed();
    expect(first).toBeTruthy();
    // Later by more than the clock's resolution, so a second write would show.
    await new Promise((r) => setTimeout(r, 10));
    expect((await env.data(dash, 'b', cookie)).error).toBeUndefined();
    // Both loads fetched with the secret, and only the first one wrote.
    expect(api.requests.slice(mark).map((r) => r.url)).toEqual(['/v1/orders?use=a', '/v1/orders?use=b']);
    expect(lastUsed()).toBe(first);
    // Once the last write is older than a minute, the next use writes again.
    env.deps.db
      .prepare("UPDATE secrets SET last_used_at = '2000-01-01T00:00:00.000Z' WHERE id = ?")
      .run(s.id);
    expect((await env.data(dash, 'a', cookie)).error).toBeUndefined();
    expect(lastUsed()).not.toBe('2000-01-01T00:00:00.000Z');
    expect(Date.parse(lastUsed()!)).toBeGreaterThanOrEqual(Date.parse(first!));
  });
});

describe('who can use which secret', () => {
  it("resolves against the dashboard's owner only", async () => {
    const alice = await env.login('alice-owner@example.com');
    const mallory = await env.login('mallory@example.com');
    const secret = await env.secret(alice);
    const own = await env.dashboard(mallory);
    // Mallory saw the id in one of Alice's public documents. Saving it is refused...
    const refused = await env.ops(own, mallory, [addDataset(http('steal', '/v1/orders', [secret.id]))]);
    expect(refused.status).toBe(400);
    expect(refused.json.error).toMatch(/no secret "sec_/);
    // ...and a document that holds it anyway (written by hand) resolves to nothing.
    const meta = (await env.deps.store.readMeta(own))!;
    const doc = (await env.deps.store.readDoc(own))!;
    await env.deps.store.writeDoc(
      { ...meta, version: meta.version + 1 },
      { ...doc, datasets: [http('steal', '/v1/orders', [secret.id]) as never] },
      { kind: 'user', label: 'hand' },
      ['by hand'],
    );
    const mark = api.requests.length;
    expect((await env.data(own, 'steal', mallory)).error).toBe(
      'Credentials for this source are not available.',
    );
    // Never fetched without the credential either.
    expect(api.requests.slice(mark)).toEqual([]);
  });

  it('checks binding and conflicts at save, and the binding again at use', async () => {
    const cookie = await env.login('binder@example.com');
    const a = await env.secret(cookie, { name: 'Shop API' });
    const b = await env.secret(cookie, { name: 'Other bearer' });
    const dash = await env.dashboard(cookie);
    const wrongHost = await env.ops(dash, cookie, [
      addDataset({
        ...http('x', '/v1/orders', [a.id]),
        source: { kind: 'http', url: `${other.origin}/v1/orders`, secrets: [a.id] },
      }),
    ]);
    expect(wrongHost.status).toBe(400);
    expect(wrongHost.json.error).toBe(
      `Dataset "x": Secret "Shop API" is only sent to ${api.origin}/v1/. Use a URL under that address or pick another secret.`,
    );
    expect((await env.ops(dash, cookie, [addDataset(http('x', '/v2/orders', [a.id]))])).status).toBe(400);
    expect(
      (await env.ops(dash, cookie, [addDataset(http('x', '/v1/..%2fadmin', [a.id]))])).json.error,
    ).toMatch(/encoded/);
    const conflict = await env.ops(dash, cookie, [addDataset(http('x', '/v1/orders', [a.id, b.id]))]);
    expect(conflict.json.error).toMatch(/would both set Authorization: Bearer/);
    const q = await env.secret(cookie, { placement: 'query', paramName: 'api_key' });
    expect(
      (await env.ops(dash, cookie, [addDataset(http('x', '/v1/orders?api_key=mine', [q.id]))])).json.error,
    ).toMatch(/already has a "api_key"/);
    // Also for full-document saves and dry runs.
    const current = (await env.call(`/api/dashboards/${dash}`, { cookie })).json;
    const put = await env.call(`/api/dashboards/${dash}`, {
      method: 'PUT',
      cookie,
      body: {
        doc: { ...current.doc, datasets: [http('x', '/v2/x', [a.id])] },
        baseVersion: current.meta.version,
      },
    });
    expect(put.status).toBe(400);
    expect(
      (await env.ops(dash, cookie, [addDataset(http('x', '/v2/x', [a.id]))], { dryRun: true })).status,
    ).toBe(400);
    // At use time, a preview of a URL outside the binding is refused with the generic message and nothing is sent.
    const mark = api.requests.length;
    const preview = await env.call(`/api/dashboards/${dash}/preview`, {
      cookie,
      body: { dataset: { source: { kind: 'http', url: `${api.origin}/admin/orders`, secrets: [a.id] } } },
    });
    expect(preview.json.result.error).toBe('Credentials for this source are bound to another address.');
    expect(api.requests.slice(mark)).toEqual([]);
    // The same for another origin: the same host on another port.
    const markOther = other.requests.length;
    const elsewhere = await env.call(`/api/dashboards/${dash}/preview`, {
      cookie,
      body: { dataset: { source: { kind: 'http', url: `${other.origin}/v1/orders`, secrets: [a.id] } } },
    });
    expect(elsewhere.json.result.error).toBe('Credentials for this source are bound to another address.');
    expect(other.requests.slice(markOther)).toEqual([]);
  });

  it('never lets an anonymous dashboard hold a reference, so claiming is safe', async () => {
    const victim = await env.login('victim-claim@example.com');
    const secret = await env.secret(victim);
    const { envelope, editKey } = (await env.call('/api/dashboards', { body: {} })).json;
    const id = envelope.meta.id;
    const headers = { 'x-edit-key': editKey };
    // An attacker prepares the anonymous dashboard with the victim's id on a revealing path...
    const prepared = await env.call(`/api/dashboards/${id}/ops`, {
      body: { ops: [addDataset(http('loot', '/v1/orders', [secret.id]))] },
      headers,
    });
    expect(prepared.status).toBe(400);
    expect(prepared.json.error).toBe('Sign in and claim this dashboard to use secrets.');
    const put = await env.call(`/api/dashboards/${id}`, {
      method: 'PUT',
      headers,
      body: { doc: { ...envelope.doc, datasets: [http('loot', '/v1/orders', [secret.id])] }, baseVersion: 1 },
    });
    expect(put.status).toBe(400);
    // ...so no version holds it, and the claim brings nothing along.
    const claimed = await env.call(`/api/dashboards/${id}/claim`, { body: {}, cookie: victim, headers });
    expect(claimed.status).toBe(200);
    expect(claimed.json.doc.datasets).toEqual([]);
    for (const v of (await env.call(`/api/dashboards/${id}/versions`, { cookie: victim })).json) {
      const stored = await env.deps.store.readVersion(id, v.version);
      expect(JSON.stringify(stored)).not.toContain('sec_');
    }
    // Previewing with secrets on an anonymous dashboard never resolves them.
    const anon = (await env.call('/api/dashboards', { body: {} })).json;
    const preview = await env.call(`/api/dashboards/${anon.envelope.meta.id}/preview`, {
      headers: { 'x-edit-key': anon.editKey },
      body: { dataset: { source: { kind: 'http', url: `${api.origin}/v1/orders`, secrets: [secret.id] } } },
    });
    expect(preview.json.result.error).toBe('Credentials for this source are not available.');
  });

  it('keeps references for the owner’s copy and strips them from anyone else’s', async () => {
    const owner = await env.login('dup-owner@example.com');
    const s = await env.secret(owner);
    const dash = await env.dashboard(owner);
    await env.ops(dash, owner, [addDataset(http('orders', '/v1/orders', [s.id]))]);
    await env.call(`/api/dashboards/${dash}/settings`, {
      method: 'PATCH',
      body: { visibility: 'public', confirmPublicSecrets: true },
      cookie: owner,
    });
    const mine = await env.call(`/api/dashboards/${dash}/duplicate`, { body: {}, cookie: owner });
    expect(mine.json.envelope.meta.visibility).toBe('private');
    expect(mine.json.envelope.doc.datasets[0].source.secrets).toEqual([s.id]);
    expect((await env.data(mine.json.envelope.meta.id, 'orders', owner)).error).toBeUndefined();

    const stranger = await env.login('dup-stranger@example.com');
    for (const cookie of [stranger, undefined]) {
      const copy = await env.call(`/api/dashboards/${dash}/duplicate`, {
        body: {},
        ...(cookie ? { cookie } : {}),
      });
      expect(copy.status).toBe(201);
      const copied = copy.json.envelope;
      expect(copied.doc.datasets[0].source).toEqual({ kind: 'http', url: `${api.origin}/v1/orders` });
      const versions = (
        await env.call(`/api/dashboards/${copied.meta.id}/versions`, cookie ? { cookie } : {})
      ).json;
      expect(versions[0].changes).toContain('Removed secret references (secrets belong to their owner)');
      // The copy loads without credentials: the upstream sees an anonymous request.
      const r = await env.data(copied.meta.id, 'orders', cookie);
      expect(r.table.rows[0].account).toBe('anonymous');
    }
  });

  it('lets tokens work on private dashboards but not publish data fetched with secrets', async () => {
    const cookie = await env.login('publisher@example.com');
    const pat = await env.pat(cookie);
    const auth = { authorization: `Bearer ${pat}` };
    const s = await env.secret(cookie, { name: 'Stats key' });
    const s2 = await env.secret(cookie, { placement: 'header', paramName: 'X-API-Key', name: 'Second' });
    const dash = await env.dashboard(cookie);
    // Private: agents can do everything.
    const added = await env.call(`/api/dashboards/${dash}/ops`, {
      body: { ops: [addDataset(http('orders', '/v1/orders', [s.id]))] },
      headers: auth,
    });
    expect(added.status).toBe(200);

    // Tokens cannot make it public, with or without the confirmation flag.
    for (const confirmPublicSecrets of [undefined, true]) {
      const res = await env.call(`/api/dashboards/${dash}/settings`, {
        method: 'PATCH',
        body: { visibility: 'public', confirmPublicSecrets },
        headers: auth,
      });
      expect(res.status).toBe(403);
      expect(res.json.error).toMatch(/Make it public in the web app/);
    }
    // The web app must confirm first; the answer names the secrets for the dialog.
    const ask = await env.call(`/api/dashboards/${dash}/settings`, {
      method: 'PATCH',
      body: { visibility: 'public' },
      cookie,
    });
    expect(ask.status).toBe(428);
    expect(ask.json).toMatchObject({
      code: 'confirm_public_secrets',
      secrets: [{ id: s.id, name: 'Stats key' }],
    });
    expect(ask.json.error).toContain('"Stats key"');
    const published = await env.call(`/api/dashboards/${dash}/settings`, {
      method: 'PATCH',
      body: { visibility: 'public', confirmPublicSecrets: true },
      cookie,
    });
    expect(published.json.meta.visibility).toBe('public');

    // Public: tokens cannot add or re-point secrets, nor change anything else (see the next test).
    const viaToken = (ops: unknown[]) =>
      env.call(`/api/dashboards/${dash}/ops`, { body: { ops, confirmPublicSecrets: true }, headers: auth });
    for (const ops of [
      [addDataset(http('more', '/v1/orders', [s2.id]))],
      [
        {
          op: 'updateDataset',
          id: 'orders',
          set: { source: { kind: 'http', url: `${api.origin}/v1/whoami`, secrets: [s.id] } },
        },
      ],
      [
        {
          op: 'updateDataset',
          id: 'orders',
          set: { source: { kind: 'http', url: `${api.origin}/v1/orders`, secrets: [s.id, s2.id] } },
        },
      ],
      [
        {
          op: 'updateDataset',
          id: 'orders',
          set: { source: { kind: 'http', url: `${api.origin}/v1/orders` } },
        },
      ],
    ]) {
      const res = await viaToken(ops);
      expect(res.status).toBe(403);
      expect(res.json.error).toMatch(/a person has to make this change in the Patchbay web app/);
    }
    // The web app is asked to confirm, then may.
    const change = [addDataset(http('more', '/v1/orders', [s2.id]))];
    const confirm = await env.ops(dash, cookie, change);
    expect(confirm.status).toBe(428);
    expect(confirm.json.secrets).toEqual([{ id: s2.id, name: 'Second' }]);
    expect((await env.ops(dash, cookie, change, { confirmPublicSecrets: true })).status).toBe(200);
    // Unchanged references never ask again (autosave of unrelated edits).
    expect((await env.ops(dash, cookie, [{ op: 'setMeta', title: 'Again' }])).status).toBe(200);

    // Private again: tokens may add secrets.
    await env.call(`/api/dashboards/${dash}/settings`, {
      method: 'PATCH',
      body: { visibility: 'private' },
      headers: auth,
    });
    expect((await viaToken([addDataset(http('third', '/v1/orders', [s2.id]))])).status).toBe(200);
  });

  it('refuses every token write to a public dashboard that uses secrets', async () => {
    const cookie = await env.login('widen@example.com');
    const pat = await env.pat(cookie);
    const auth = { authorization: `Bearer ${pat}` };
    const s = await env.secret(cookie);
    const dash = await env.dashboard(cookie);
    // The owner publishes a narrow view: one column of the upstream rows.
    await env.ops(dash, cookie, [
      addDataset(
        http('orders', '/v1/orders', [s.id], { transforms: [{ type: 'select', fields: ['total'] }] }),
      ),
    ]);
    await env.call(`/api/dashboards/${dash}/settings`, {
      method: 'PATCH',
      body: { visibility: 'public', confirmPublicSecrets: true },
      cookie,
    });
    expect(Object.keys((await env.data(dash, 'orders')).table.rows[0])).toEqual(['total']);
    const current = (await env.call(`/api/dashboards/${dash}`, { cookie })).json;
    const stepId = current.doc.datasets[0].transforms[0].id;

    // A prompt-injected agent tries to widen what the public sees, by every write path.
    const opsAttempts = [
      [{ op: 'updateDataset', id: 'orders', set: { transforms: [] } }],
      [{ op: 'removeStep', datasetId: 'orders', stepId }],
      [{ op: 'updateDataset', id: 'orders', set: { accumulate: 50 } }],
      [
        {
          op: 'updateDataset',
          id: 'orders',
          set: { source: { ...current.doc.datasets[0].source, path: 'items' } },
        },
      ],
      [{ op: 'addWidget', widget: { id: 'all', type: 'table', datasetId: 'orders', config: {} } }],
      [{ op: 'setMeta', title: 'Harmless?' }],
    ];
    for (const ops of opsAttempts) {
      for (const dryRun of [false, true]) {
        const res = await env.call(`/api/dashboards/${dash}/ops`, {
          body: { ops, dryRun, confirmPublicSecrets: true },
          headers: auth,
        });
        expect(res.status, JSON.stringify(ops)).toBe(403);
        expect(res.json.error).toMatch(/a person has to make this change in the Patchbay web app/);
      }
    }
    const put = await env.call(`/api/dashboards/${dash}`, {
      method: 'PUT',
      headers: auth,
      body: {
        doc: { ...current.doc, datasets: [{ ...current.doc.datasets[0], transforms: [] }] },
        baseVersion: current.meta.version,
        confirmPublicSecrets: true,
      },
    });
    expect(put.status).toBe(403);
    expect(
      (await env.call(`/api/dashboards/${dash}/versions/1/restore`, { body: {}, headers: auth })).status,
    ).toBe(403);
    // The same over MCP.
    const client = await env.mcp(pat);
    const viaMcp = await client.callTool({
      name: 'apply_operations',
      arguments: { dashboardId: dash, operations: opsAttempts[0] },
    });
    expect(viaMcp.isError).toBe(true);
    expect(text(viaMcp)).toMatch(/web app/);
    const restore = await client.callTool({
      name: 'restore_version',
      arguments: { dashboardId: dash, version: 1 },
    });
    expect(restore.isError).toBe(true);
    // Nothing changed for the public.
    expect(Object.keys((await env.data(dash, 'orders')).table.rows[0])).toEqual(['total']);
    expect((await env.call(`/api/dashboards/${dash}`, { cookie })).json.meta.version).toBe(
      current.meta.version,
    );

    // The owner can, in the web app; and an agent can make it private, after which it may edit again.
    expect((await env.ops(dash, cookie, [{ op: 'setMeta', title: 'By the owner' }])).status).toBe(200);
    const priv = await env.call(`/api/dashboards/${dash}/settings`, {
      method: 'PATCH',
      body: { visibility: 'private' },
      headers: auth,
    });
    expect(priv.status).toBe(200);
    expect(
      (await env.call(`/api/dashboards/${dash}/ops`, { body: { ops: opsAttempts[0] }, headers: auth }))
        .status,
    ).toBe(200);
    // A public dashboard without secrets stays fully editable by tokens.
    const plain = await env.dashboard(cookie, 'public');
    expect(
      (await env.call(`/api/dashboards/${plain}/ops`, { body: { ops: opsAttempts[5] }, headers: auth }))
        .status,
    ).toBe(200);
  });

  it('restores versions with deleted secrets, but not past the public rules', async () => {
    const cookie = await env.login('restorer@example.com');
    const pat = await env.pat(cookie);
    const s = await env.secret(cookie);
    const dash = await env.dashboard(cookie);
    await env.ops(dash, cookie, [addDataset(http('orders', '/v1/orders', [s.id]))]); // v2
    await env.ops(dash, cookie, [{ op: 'removeDataset', id: 'orders' }]); // v3
    await env.call(`/api/secrets/${s.id}`, { method: 'DELETE', cookie });
    const restored = await env.call(`/api/dashboards/${dash}/versions/2/restore`, { body: {}, cookie });
    expect(restored.status).toBe(200);
    // Refused before the http cache on every read, so the second read is marked the same way.
    for (let i = 0; i < 2; i++) {
      const orders = await env.data(dash, 'orders', cookie);
      expect(orders.error).toBe('Credentials for this source are not available.');
      expect(orders.lasting).toBe(true);
    }
    // Deleting a secret never blocks unrelated edits.
    expect((await env.ops(dash, cookie, [{ op: 'setMeta', title: 'Still editable' }])).status).toBe(200);

    // On a public dashboard a token cannot restore a version that brings references back.
    await env.ops(dash, cookie, [{ op: 'removeDataset', id: 'orders' }]);
    await env.call(`/api/dashboards/${dash}/settings`, {
      method: 'PATCH',
      body: { visibility: 'public' },
      cookie,
    });
    const versions = (await env.call(`/api/dashboards/${dash}/versions`, { cookie })).json;
    expect(versions[0].version).toBeGreaterThan(4);
    const byToken = await env.call(`/api/dashboards/${dash}/versions/2/restore`, {
      body: {},
      headers: { authorization: `Bearer ${pat}` },
    });
    expect(byToken.status).toBe(403);
    expect((await env.call(`/api/dashboards/${dash}/versions/2/restore`, { body: {}, cookie })).status).toBe(
      428,
    );
    expect(
      (
        await env.call(`/api/dashboards/${dash}/versions/2/restore`, {
          body: { confirmPublicSecrets: true },
          cookie,
        })
      ).status,
    ).toBe(200);
  });

  it('applies the instance switch at use time and always allows cleaning up', async () => {
    const cookie = await env.login('switch@example.com');
    const s = await env.secret(cookie);
    const dash = await env.dashboard(cookie);
    await env.ops(dash, cookie, [addDataset(http('orders', '/v1/orders', [s.id]))]);
    expect((await env.data(dash, 'orders', cookie)).error).toBeUndefined();

    // The same data directory, restarted with SECRETS=off and no key.
    const off = await new Env(env.dir).start({ SECRETS: 'off' });
    try {
      const offCookie = await off.login('switch@example.com');
      const mark = api.requests.length;
      expect((await off.data(dash, 'orders', offCookie)).error).toBe(
        'Credentials are turned off on this server.',
      );
      expect(api.requests.slice(mark)).toEqual([]);
      expect((await off.call('/api/me', { cookie: offCookie })).json).toMatchObject({
        secrets: 'off',
        canUseSecrets: false,
      });
      const listed = await off.call('/api/secrets', { cookie: offCookie });
      expect(listed.json.secrets.map((x: SecretInfo) => x.id)).toEqual([s.id]);
      const create = await off.call('/api/secrets', {
        cookie: offCookie,
        body: { name: 'New', sendTo: `${api.origin}/`, placement: 'bearer', value: value() },
      });
      expect(create.status).toBe(403);
      expect(create.json.error).toBe('Secrets are turned off on this server.');
      expect(
        (
          await off.call(`/api/secrets/${s.id}/value`, {
            method: 'PUT',
            body: { value: value() },
            cookie: offCookie,
          })
        ).status,
      ).toBe(403);
      const add = await off.ops(dash, offCookie, [addDataset(http('more', '/v1/orders', [s.id]))]);
      expect(add.status).toBe(400);
      // Unrelated edits still save.
      expect((await off.ops(dash, offCookie, [{ op: 'setMeta', title: 'Off' }])).status).toBe(200);
      expect((await off.call(`/api/secrets/${s.id}`, { method: 'DELETE', cookie: offCookie })).status).toBe(
        200,
      );
    } finally {
      await off.close(false);
    }
  });

  it('lets only administrators use secrets in admins mode', async () => {
    const admins = await new Env().start({ SECRETS: 'admins', SECRETS_KEY: key() });
    try {
      const user = await admins.login('regular@example.com');
      expect((await admins.call('/api/me', { cookie: user })).json).toMatchObject({
        secrets: 'admins',
        canUseSecrets: false,
      });
      const res = await admins.call('/api/secrets', {
        cookie: user,
        body: { name: 'X', sendTo: `${api.origin}/`, placement: 'bearer', value: value() },
      });
      expect(res.status).toBe(403);
      expect(res.json.error).toMatch(/only lets administrators/);
      const admin = await admins.login('admin@example.com');
      expect((await admins.call('/api/me', { cookie: admin })).json.canUseSecrets).toBe(true);
      const s = await admins.secret(admin);
      const dash = await admins.dashboard(admin);
      expect((await admins.ops(dash, admin, [addDataset(http('orders', '/v1/orders', [s.id]))])).status).toBe(
        200,
      );
      expect((await admins.data(dash, 'orders', admin)).error).toBeUndefined();
    } finally {
      await admins.close();
    }
  });
});

describe('after the migration that drops stored secrets', () => {
  it('a dataset that pointed at a wiped secret shows the unavailable message', async () => {
    const before = await new Env().start({ SECRETS: 'users', SECRETS_KEY: KEY });
    const email = 'wiped-owner@example.com';
    let dash = '';
    try {
      const owner = await before.login(email);
      const s = await before.secret(owner);
      dash = await before.dashboard(owner);
      await before.ops(dash, owner, [addDataset(http('orders', '/v1/orders', [s.id]))]);
      const visible = await before.call(`/api/dashboards/${dash}/settings`, {
        method: 'PATCH',
        body: { visibility: 'public', confirmPublicSecrets: true },
        cookie: owner,
      });
      expect(visible.status).toBe(200);
      expect((await before.data(dash, 'orders')).error).toBeUndefined();
    } finally {
      await before.close(false);
    }
    // The installation as an earlier release left it: opening it again runs the migration that drops the table.
    const old = openDatabase(join(before.dir, 'patchbay.db'));
    old.exec('PRAGMA user_version = 4');
    old.close();

    const after = await new Env(before.dir).start({ SECRETS: 'users', SECRETS_KEY: KEY });
    try {
      expect(after.deps.db.prepare('SELECT COUNT(*) AS n FROM secrets').get()).toEqual({ n: 0 });
      const owner = await after.login(email);
      const mark = api.requests.length;
      // The owner and an anonymous viewer, twice each: the refusal is lasting, never a 500.
      for (const cookie of [owner, undefined, owner, undefined]) {
        const res = await after.call(`/api/dashboards/${dash}/data/orders`, cookie ? { cookie } : {});
        expect(res.status, res.text).toBe(200);
        expect(res.json).toMatchObject({
          error: 'Credentials for this source are not available.',
          lasting: true,
        });
      }
      expect(api.requests.slice(mark)).toEqual([]);
      expect((await after.call(`/api/dashboards/${dash}`)).status).toBe(200);
      expect((await after.call(`/api/dashboards/${dash}`, { cookie: owner })).status).toBe(200);

      // The owner enters the secret again (a new id) and re-points the dataset in the editor.
      const fresh = await after.secret(owner);
      const repoint = await after.ops(
        dash,
        owner,
        [
          {
            op: 'updateDataset',
            id: 'orders',
            set: { source: { kind: 'http', url: `${api.origin}/v1/orders`, secrets: [fresh.id] } },
          },
        ],
        { confirmPublicSecrets: true },
      );
      expect(repoint.status, repoint.text).toBe(200);
      const loaded = await after.data(dash, 'orders');
      expect(loaded.error).toBeUndefined();
      expect(loaded.table.rows).toHaveLength(2);
    } finally {
      await after.close();
    }
  });
});

describe('caches never cross credentials', () => {
  const resolve = (ownerId: string | null, dashboardId: string, dataset: unknown) =>
    env.deps.data.resolve({ id: dashboardId, ownerId }, dataset as never) as Promise<any>;
  const ds = (path: string, secrets?: string[], extra: Record<string, unknown> = {}) => ({
    ...http('d', path, secrets),
    transforms: [],
    refreshSec: 0,
    accumulate: 0,
    ...extra,
  });

  it('separates public requests, users and revisions', async () => {
    const aliceCookie = await env.login('cache-alice@example.com');
    const bobCookie = await env.login('cache-bob@example.com');
    const alice = env.deps.users.upsert({ email: 'cache-alice@example.com', name: 'A' });
    const bob = env.deps.users.upsert({ email: 'cache-bob@example.com', name: 'B' });
    const a = await env.secret(aliceCookie);
    const b = await env.secret(bobCookie);
    const account = async (ownerId: string | null, secrets?: string[]) =>
      (await resolve(ownerId, 'cachetest01', ds('/v1/orders?cache=1', secrets))).table.rows[0].account;

    const anonymous = await account(null);
    const aliceAccount = await account(alice.id, [a.id]);
    const bobAccount = await account(bob.id, [b.id]);
    expect(anonymous).toBe('anonymous');
    expect(aliceAccount).not.toBe('anonymous');
    expect(bobAccount).not.toBe(aliceAccount);
    // Within the TTL each still gets its own cached answer.
    const mark = api.requests.length;
    expect(await account(null)).toBe('anonymous');
    expect(await account(alice.id, [a.id])).toBe(aliceAccount);
    expect(api.requests.slice(mark)).toEqual([]);
    // Replacing a value invalidates at once.
    await env.call(`/api/secrets/${a.id}/value`, {
      method: 'PUT',
      body: { value: value() },
      cookie: aliceCookie,
    });
    const after = await account(alice.id, [a.id]);
    expect(after).not.toBe(aliceAccount);
    expect(api.requests.slice(mark)).toHaveLength(1);
  });

  it('restarts accumulated history when a value is replaced', async () => {
    const cookie = await env.login('cache-acc@example.com');
    const owner = env.deps.users.upsert({ email: 'cache-acc@example.com', name: 'C' });
    const s = await env.secret(cookie);
    const dataset = ds('/v1/counter', [s.id], { id: 'acc', accumulate: 10 });
    const first = await resolve(owner.id, 'acctest0001', dataset);
    expect(first.table.rows).toHaveLength(1);
    await env.call(`/api/secrets/${s.id}/value`, { method: 'PUT', body: { value: value() }, cookie });
    const second = await resolve(owner.id, 'acctest0001', dataset);
    expect(second.table.rows).toHaveLength(1);
    expect(second.table.rows[0].n).toBeGreaterThan(first.table.rows[0].n);
    expect(second.table.rows[0].account).not.toBe(first.table.rows[0].account);
  });

  it('de-duplicates concurrent requests with the same credentials only', async () => {
    const cookie = await env.login('cache-flight@example.com');
    const owner = env.deps.users.upsert({ email: 'cache-flight@example.com', name: 'D' });
    const s = await env.secret(cookie);
    const mark = api.requests.length;
    const results = await Promise.all([
      resolve(owner.id, 'flight00001', ds('/v1/counter?flight=1', [s.id])),
      resolve(owner.id, 'flight00002', ds('/v1/counter?flight=1', [s.id])),
      resolve(null, 'flight00003', ds('/v1/counter?flight=1')),
    ]);
    expect(api.requests.slice(mark)).toHaveLength(2);
    expect(results[0]!.table.rows[0].n).toBe(results[1]!.table.rows[0].n);
    expect(results[2]!.table.rows[0].account).toBe('anonymous');
  });
});

describe('secrets over MCP', () => {
  it('needs the write scope to preview a source that uses secrets', async () => {
    const cookie = await env.login('mcp-readonly@example.com');
    const s = await env.secret(cookie);
    const dash = await env.dashboard(cookie);
    const readOnly = await env.mcp(await env.pat(cookie, ['dashboards:read']));
    const mark = api.requests.length;
    for (const dashboardId of [undefined, dash]) {
      const res = await readOnly.callTool({
        name: 'preview_data',
        arguments: {
          ...(dashboardId ? { dashboardId } : {}),
          source: { kind: 'http', url: `${api.origin}/v1/anything/the/agent/chooses`, secrets: [s.id] },
        },
      });
      expect(res.isError).toBe(true);
      expect(text(res)).toMatch(/uses secrets needs the dashboards:write scope/);
    }
    // Nothing was sent with the credential.
    expect(api.requests.slice(mark)).toEqual([]);
    // A source without secrets is not refused for secrets. This upstream is a private host, though, which a
    // read-only token may not reach either (a public one would preview).
    const plain = await readOnly.callTool({
      name: 'preview_data',
      arguments: { source: { kind: 'http', url: `${api.origin}/v1/orders` } },
    });
    expect(plain.isError).toBe(true);
    expect(text(plain)).toMatch(/^Previewing plain http:\/\/, another port or a private host/);
    expect(api.requests.slice(mark)).toEqual([]);
    // With the write scope it works.
    const writer = await env.mcp(await env.pat(cookie));
    const ok = await writer.callTool({
      name: 'preview_data',
      arguments: { source: { kind: 'http', url: `${api.origin}/v1/orders`, secrets: [s.id] } },
    });
    expect(ok.isError).toBeFalsy();
  });

  it('needs the write scope to preview a dataset that reads a secret-backed one, even on a public dashboard', async () => {
    const cookie = await env.login('mcp-derived-preview@example.com');
    const s = await env.secret(cookie);
    const dash = await env.dashboard(cookie);
    expect((await env.ops(dash, cookie, [addDataset(http('orders', '/v1/orders', [s.id]))])).status).toBe(
      200,
    );
    const pub = await env.call(`/api/dashboards/${dash}/settings`, {
      method: 'PATCH',
      body: { visibility: 'public', confirmPublicSecrets: true },
      cookie,
    });
    expect(pub.status).toBe(200);
    const readOnly = await env.mcp(await env.pat(cookie, ['dashboards:read']));
    const mark = api.requests.length;
    for (const draft of [
      { source: { kind: 'dataset', id: 'orders' } },
      {
        source: { kind: 'inline', rows: [{ id: 1 }] },
        transforms: [{ type: 'join', with: 'orders', on: ['id'] }],
      },
    ]) {
      const res = await readOnly.callTool({
        name: 'preview_data',
        arguments: { dashboardId: dash, ...draft },
      });
      expect(res.isError).toBe(true);
      expect(text(res)).toMatch(/dashboards:write/);
    }
    // A viewer of the public dashboard, with the write scope, is no editor: the lineage's secrets and uploads stay
    // with the editors.
    const file = await env.call(`/api/dashboards/${dash}/files`, {
      body: { name: 'sheet.csv', content: 'id,total\n1,2\n' },
      cookie,
    });
    expect(file.status).toBe(201);
    expect(
      (
        await env.ops(dash, cookie, [
          addDataset({ id: 'sheet', name: 'Sheet', source: { kind: 'upload', fileId: file.json.id } }),
        ])
      ).status,
    ).toBe(200);
    const viewer = await env.mcp(await env.pat(await env.login('mcp-derived-viewer@example.com')));
    for (const [draft, message] of [
      [
        { source: { kind: 'dataset', id: 'orders' } },
        'Only editors of this dashboard can preview sources that use secrets',
      ],
      [
        { source: { kind: 'inline', rows: [{ id: 1 }] }, transforms: [{ type: 'union', with: ['sheet'] }] },
        'Only editors of this dashboard can preview its uploaded files',
      ],
    ] as const) {
      const res = await viewer.callTool({ name: 'preview_data', arguments: { dashboardId: dash, ...draft } });
      expect(res.isError).toBe(true);
      expect(text(res)).toBe(message);
    }
    expect(api.requests.slice(mark)).toEqual([]);
    const loose = await readOnly.callTool({
      name: 'preview_data',
      arguments: { source: { kind: 'dataset', id: 'orders' } },
    });
    expect(text(loose)).toBe('Derived sources read the saved datasets of a dashboard; pass dashboardId');
    // The owner's agent with the write scope previews it on a private dashboard.
    const priv = await env.dashboard(cookie);
    await env.ops(priv, cookie, [addDataset(http('orders', '/v1/orders', [s.id]))]);
    const writer = await env.mcp(await env.pat(cookie));
    const ok = await writer.callTool({
      name: 'preview_data',
      arguments: { dashboardId: priv, source: { kind: 'dataset', id: 'orders' } },
    });
    expect(ok.isError).toBeFalsy();
    expect(text(ok)).toContain('"total"');
  });

  it('lists secrets, uses them on private dashboards and warns about keys in URLs', async () => {
    const cookie = await env.login('mcp-secrets@example.com');
    const s = await env.secret(cookie, { name: 'Shop', placement: 'query', paramName: 'api_key' });
    const client = await env.mcp(await env.pat(cookie));
    const listed = JSON.parse(text(await client.callTool({ name: 'list_secrets', arguments: {} })));
    expect(listed.secrets).toEqual([
      {
        id: s.id,
        name: 'Shop',
        origin: api.origin,
        pathPrefix: '/v1/',
        sentAs: 'Query parameter api_key',
        updatedAt: s.updatedAt,
        lastUsedAt: null,
      },
    ]);
    expect(listed.note).toBe(
      `Values are never readable. To add one, ask the user to open ${BASE}/settings#secrets.`,
    );

    const ref = text(await client.callTool({ name: 'get_reference', arguments: {} }));
    expect(ref).toContain('## Secrets (http sources)');
    expect(ref).toContain(`${BASE}/settings#secrets`);

    const id = JSON.parse(
      text(await client.callTool({ name: 'create_dashboard', arguments: { title: 'Shop' } })),
    ).dashboardId;
    const operations = [
      addDataset(http('orders', '/v1/orders', [s.id])),
      addDataset({
        ...http('leaky', '/v1/orders'),
        source: { kind: 'http', url: `${api.origin}/v1/orders?token=abc` },
      }),
    ];
    // The advertised schema accepts what the server accepts.
    const { tools } = await client.listTools();
    const advertised = fromJsonSchema(
      tools.find((t) => t.name === 'apply_operations')!.inputSchema as JsonSchemaType,
    );
    expect((await advertised['~standard'].validate({ dashboardId: id, operations })).issues).toBeUndefined();
    expect(
      (
        await advertised['~standard'].validate({
          dashboardId: id,
          operations: [addDataset(http('o', '/v1/o', ['nope']))],
        })
      ).issues,
    ).toBeDefined();
    const applied = JSON.parse(
      text(await client.callTool({ name: 'apply_operations', arguments: { dashboardId: id, operations } })),
    );
    expect(applied.dataChecks.find((d: { datasetId: string }) => d.datasetId === 'orders')).toMatchObject({
      rowCount: 2,
    });
    expect(applied.warnings).toEqual([expect.stringContaining('"token"')]);

    // Without a dashboard, a preview uses the caller's own secrets.
    const preview = await client.callTool({
      name: 'preview_data',
      arguments: { source: { kind: 'http', url: `${api.origin}/v1/orders`, secrets: [s.id] } },
    });
    expect(preview.isError).toBeFalsy();
    expect(JSON.parse(text(preview)).rowCount).toBe(2);

    // Someone else's public dashboard: no preview with secrets, and their ids resolve to nothing for us.
    const otherUser = await env.login('mcp-other@example.com');
    const theirs = await env.secret(otherUser);
    const theirDash = await env.dashboard(otherUser, 'public');
    const denied = await client.callTool({
      name: 'preview_data',
      arguments: {
        dashboardId: theirDash,
        source: { kind: 'http', url: `${api.origin}/v1/orders`, secrets: [theirs.id] },
      },
    });
    expect(denied.isError).toBe(true);
    expect(text(denied)).toMatch(/Only editors/);
    const notMine = await client.callTool({
      name: 'preview_data',
      arguments: { source: { kind: 'http', url: `${api.origin}/v1/orders`, secrets: [theirs.id] } },
    });
    expect(text(notMine)).toBe('Credentials for this source are not available.');

    // set_visibility through MCP is a token too.
    const pub = await client.callTool({
      name: 'set_visibility',
      arguments: { dashboardId: id, visibility: 'public' },
    });
    expect(pub.isError).toBe(true);
    expect(text(pub)).toMatch(/Make it public in the web app/);
    // Agents cannot write secrets: there is no such tool.
    expect(tools.map((t) => t.name).filter((n) => n.includes('secret'))).toEqual(['list_secrets']);
  });
});

// ---------------------------------------------------------------------------------------------------------------

/** Files under a directory, read as bytes so binary SQLite pages are searched too. */
function filesUnder(dir: string): { path: string; content: string }[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return filesUnder(path);
    return [{ path, content: readFileSync(path).toString('latin1') }];
  });
}

describe('POST sources', () => {
  const QUERY = '{ viewer { login } }';
  const postSource = (
    path: string,
    body: unknown,
    secrets?: string[],
    extra: Record<string, unknown> = {},
  ) => ({
    kind: 'http',
    url: `${api.origin}${path}`,
    method: 'POST',
    body,
    ...(secrets ? { secrets } : {}),
    ...extra,
  });

  it('posts the body with the secret header to the bound address and reads the answer', async () => {
    const cookie = await env.login('post-header@example.com');
    const v = createCanary('gql');
    const s = await env.secret(cookie, { placement: 'header', paramName: 'X-API-Key', value: v.value });
    const dash = await env.dashboard(cookie);
    const saved = await env.ops(dash, cookie, [
      addDataset({
        id: 'viewer',
        name: 'Viewer',
        source: postSource('/v1/graphql', { query: QUERY }, [s.id], { path: 'data.viewer' }),
      }),
    ]);
    expect(saved.status, saved.text).toBe(200);
    const mark = api.requests.length;
    const result = await env.data(dash, 'viewer', cookie);
    expect(result.error).toBeUndefined();
    expect(result.table.rows).toEqual([
      { login: expect.stringMatching(/^acct-/), query: QUERY, contentType: 'application/json' },
    ]);
    expect(api.requests.slice(mark).map((r) => [r.method, r.url, r.headers['x-api-key'], r.body])).toEqual([
      ['POST', '/v1/graphql', v.value, JSON.stringify({ query: QUERY })],
    ]);
    v.assertAbsent(result);
  });

  it('stops at a redirect without resending the body, and sends nothing outside the binding', async () => {
    const cookie = await env.login('post-redirect@example.com');
    const s = await env.secret(cookie);
    const dash = await env.dashboard(cookie);
    await env.ops(dash, cookie, [
      addDataset({
        id: 'moved',
        name: 'Moved',
        source: postSource('/v1/graphql-moved', { query: QUERY }, [s.id]),
      }),
    ]);
    let mark = api.requests.length;
    const moved = await env.data(dash, 'moved', cookie);
    expect(moved.error).toBe(
      'The API answered the POST with a redirect to another address; Patchbay does not resend the body. Use the final address.',
    );
    expect(api.requests.slice(mark).map((r) => [r.method, r.url])).toEqual([['POST', '/v1/graphql-moved']]);
    mark = api.requests.length;
    const preview = await env.call(`/api/dashboards/${dash}/preview`, {
      cookie,
      body: { dataset: { source: postSource('/admin/orders', { q: 1 }, [s.id]) } },
    });
    expect(preview.json.result.error).toBe('Credentials for this source are bound to another address.');
    expect(api.requests.slice(mark)).toEqual([]);
  });

  it('refuses a body over the limit, or a body without POST, on every write path before anything is sent', async () => {
    const cookie = await env.login('post-limits@example.com');
    const dash = await env.dashboard(cookie);
    const big = { query: 'x'.repeat(16_384) };
    const mark = api.requests.length;
    const saved = await env.ops(dash, cookie, [
      addDataset({ id: 'big', name: 'Big', source: postSource('/v1/graphql', big) }),
    ]);
    expect(saved.status).toBe(400);
    expect(saved.json.error).toMatch(/at most 16,384/);
    const previewed = await env.call(`/api/dashboards/${dash}/preview`, {
      cookie,
      body: { dataset: { source: postSource('/v1/graphql', big) } },
    });
    expect(previewed.status).toBe(400);
    expect(previewed.json.error).toMatch(/at most 16,384/);
    const stray = await env.ops(dash, cookie, [
      addDataset({
        id: 'stray',
        name: 'Stray',
        source: { kind: 'http', url: `${api.origin}/v1/graphql`, body: { q: 1 } },
      }),
    ]);
    expect(stray.status).toBe(400);
    expect(stray.json.error).toMatch(/only with method "POST"/);
    expect(api.requests.slice(mark)).toEqual([]);
  });

  it('keeps a read-only token from previewing any POST, with or without a secret, before anything is sent', async () => {
    const cookie = await env.login('post-readonly@example.com');
    const s = await env.secret(cookie);
    const readOnly = await env.mcp(await env.pat(cookie, ['dashboards:read']));
    const dash = await env.dashboard(cookie);
    const mark = api.requests.length;
    // A read scope must not make the server send a body of the caller's choosing: a POST may change data upstream.
    for (const source of [
      postSource('/v1/graphql', { query: QUERY }, [s.id]),
      postSource('/v1/graphql', { query: QUERY }),
    ]) {
      for (const dashboardId of [dash, undefined]) {
        const refused = await readOnly.callTool({
          name: 'preview_data',
          arguments: { ...(dashboardId ? { dashboardId } : {}), source },
        });
        expect(refused.isError).toBe(true);
        expect(text(refused)).toMatch(/dashboards:write/);
      }
    }
    expect(api.requests.slice(mark)).toEqual([]);
    // The same public POST previews for a token with write access, without credentials.
    const writer = await env.mcp(await env.pat(cookie));
    const plain = await writer.callTool({
      name: 'preview_data',
      arguments: {
        source: postSource('/v1/graphql', { query: `${QUERY} # writer` }, undefined, { path: 'data.viewer' }),
      },
    });
    expect(plain.isError, text(plain)).toBeFalsy();
    expect(text(plain)).toContain('# writer');
    expect(api.requests.slice(mark).map((r) => [r.method, r.headers.authorization ?? null])).toEqual([
      ['POST', null],
    ]);
  });
});

describe('filters on secret-backed sources', () => {
  it('sends each bound query with the secret, refuses a path reference, and asks before new choices go public', async () => {
    const cookie = await env.login('filters-secrets@example.com');
    const s = await env.secret(cookie, { name: 'Orders key' });
    const dash = await env.dashboard(cookie);
    const region = {
      id: 'region',
      label: 'Region',
      type: 'select',
      options: [{ value: 'eu' }, { value: 'us' }],
      all: 'All',
      default: null,
    };
    const city = { id: 'city', label: 'City', type: 'select', options: [{ value: 'ba' }], default: 'ba' };
    const setup = await env.ops(dash, cookie, [
      { op: 'addParameter', parameter: region },
      { op: 'addParameter', parameter: city },
      addDataset(http('who', '/v1/whoami?region=$param.region', [s.id])),
    ]);
    expect(setup.status, setup.text).toBe(200);

    // The path of a secret-backed source never takes a value: the binding was checked on the template.
    const path = await env.ops(dash, cookie, [addDataset(http('bad', '/v1/$param.city/orders', [s.id]))]);
    expect(path.status).toBe(400);
    expect(path.json.error).toContain(
      'a source with secrets takes filters only in query values and the body, never in the path',
    );

    const mark = api.requests.length;
    const eu = (await env.call(`/api/dashboards/${dash}/data/who?p.region=eu`, { cookie })).json;
    const all = (await env.call(`/api/dashboards/${dash}/data/who`, { cookie })).json;
    expect(eu.table.rows[0].echoUrl).toBe('/v1/whoami?region=eu');
    expect(all.table.rows[0].echoUrl).toBe('/v1/whoami');
    expect(api.requests.slice(mark).map((r) => [r.url, Boolean(r.headers.authorization)])).toEqual([
      ['/v1/whoami?region=eu', true],
      ['/v1/whoami', true],
    ]);

    const published = await env.call(`/api/dashboards/${dash}/settings`, {
      method: 'PATCH',
      body: { visibility: 'public', confirmPublicSecrets: true },
      cookie,
    });
    expect(published.status).toBe(200);
    // New choices for a filter the request sends are new queries with the owner's key: confirmed like a new secret.
    const widen = [
      { op: 'updateParameter', id: 'region', set: { options: [...region.options, { value: 'apac' }] } },
    ];
    const ask = await env.ops(dash, cookie, widen);
    expect(ask.status).toBe(428);
    expect(ask.json.secrets).toEqual([{ id: s.id, name: 'Orders key' }]);
    expect((await env.ops(dash, cookie, widen, { confirmPublicSecrets: true })).status).toBe(200);
    // Words on screen send no new query, even for a filter the request sends.
    const relabel = [
      {
        op: 'updateParameter',
        id: 'region',
        set: {
          label: 'Area',
          all: 'Everywhere',
          options: [{ value: 'eu', label: 'Europe' }, { value: 'us' }, { value: 'apac' }],
        },
      },
    ];
    const relabelled = await env.ops(dash, cookie, relabel);
    expect(relabelled.status, relabelled.text).toBe(200);
    // A filter the request does not send changes nothing about it.
    expect(
      (await env.ops(dash, cookie, [{ op: 'updateParameter', id: 'city', set: { label: 'Town' } }])).status,
    ).toBe(200);
    // Another method or body is another query with the owner's key: asked like a new URL, whatever the filters.
    const url = `${api.origin}/v1/whoami?region=$param.region`;
    const asPost = (body: unknown) => [
      {
        op: 'updateDataset',
        id: 'who',
        set: { source: { kind: 'http', url, secrets: [s.id], method: 'POST', body } },
      },
    ];
    const toPost = await env.ops(
      dash,
      cookie,
      asPost({ query: '{ publicStats }', variables: { a: 1, b: 2 } }),
    );
    expect(toPost.status, toPost.text).toBe(428);
    expect(toPost.json.secrets).toEqual([{ id: s.id, name: 'Orders key' }]);
    const confirmed = await env.ops(
      dash,
      cookie,
      asPost({ query: '{ publicStats }', variables: { a: 1, b: 2 } }),
      { confirmPublicSecrets: true },
    );
    expect(confirmed.status, confirmed.text).toBe(200);
    expect((await env.ops(dash, cookie, asPost({ query: '{ users { email apiKey } }' }))).status).toBe(428);
    // The same JSON with its keys in another order is the same query.
    const reordered = await env.ops(
      dash,
      cookie,
      asPost({ variables: { b: 2, a: 1 }, query: '{ publicStats }' }),
    );
    expect(reordered.status, reordered.text).toBe(200);
    // Tokens never change such a public dashboard, declarations included.
    const pat = await env.pat(cookie);
    const viaToken = await env.call(`/api/dashboards/${dash}/ops`, {
      body: {
        ops: [{ op: 'updateParameter', id: 'city', set: { label: 'City' } }],
        confirmPublicSecrets: true,
      },
      headers: { authorization: `Bearer ${pat}` },
    });
    expect(viaToken.status).toBe(403);
  });
});

describe('canary', () => {
  it('never shows a secret value in any response, error, log line, version or dashboard folder', async () => {
    const checks = {
      bearer: createCanary('cnryB'),
      header: createCanary('cnryH'),
      query: createCanary('cnryQ'),
    };
    const canaries = {
      bearer: checks.bearer.value,
      header: checks.header.value,
      query: checks.query.value,
    };
    const assertNoCanary = (...outputs: unknown[]) => {
      for (const check of Object.values(checks) as Canary[]) check.assertAbsent(...outputs);
    };
    const firstKey = key();
    const logs: string[] = [];
    const capture = (...args: unknown[]) => {
      logs.push(args.map((a) => (typeof a === 'string' ? a : inspect(a, { depth: 8 }))).join(' '));
    };
    const spies = [
      ...(['log', 'info', 'warn', 'error', 'debug'] as const).map((m) =>
        vi.spyOn(console, m).mockImplementation(capture),
      ),
      vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown) => {
        logs.push(String(chunk));
        return true;
      }) as never),
      vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: unknown) => {
        logs.push(String(chunk));
        return true;
      }) as never),
    ];
    const envs: Env[] = [];
    const dirs: string[] = [];
    const markUpstream = api.requests.length;
    const markOther = other.requests.length;
    try {
      const c = await new Env().start({ SECRETS: 'users', SECRETS_KEY: firstKey });
      envs.push(c);
      dirs.push(c.dir);
      const owner = await c.login('canary-owner@example.com');
      const stranger = await c.login('canary-stranger@example.com');
      const admin = await c.login('admin@example.com');

      // Management, including the failure paths that see the value.
      const bearer = await c.secret(owner, { name: 'Bearer', value: canaries.bearer });
      const header = await c.secret(owner, {
        name: 'Header',
        placement: 'header',
        paramName: 'X-API-Key',
        value: canaries.header,
      });
      const query = await c.secret(owner, {
        name: 'Query',
        placement: 'query',
        paramName: 'api_key',
        value: canaries.query,
      });
      await c.call(`/api/secrets/${bearer.id}/value`, {
        method: 'PUT',
        body: { value: canaries.bearer },
        cookie: owner,
      });
      await c.call(`/api/secrets/${bearer.id}`, {
        method: 'PATCH',
        body: { name: 'Bearer token' },
        cookie: owner,
      });
      await c.call('/api/secrets', { cookie: owner, rawBody: `{"name":"x","value":"${canaries.bearer}",}` });
      await c.call('/api/secrets', {
        cookie: owner,
        body: { name: 'Dup', sendTo: 'ftp://x', placement: 'bearer', value: canaries.bearer },
      });
      await c.call('/api/secrets', {
        cookie: owner,
        body: { name: 'Bearer token', sendTo: `${api.origin}/`, placement: 'bearer', value: canaries.bearer },
      });
      await c.call(`/api/secrets/${bearer.id}/value`, {
        method: 'PUT',
        body: { value: `Bearer ${canaries.bearer}` },
        cookie: owner,
      });
      const pat = await c.pat(owner);
      await c.call('/api/secrets', {
        headers: { authorization: `Bearer ${pat}` },
        body: { name: 'T', sendTo: `${api.origin}/`, placement: 'bearer', value: canaries.bearer },
      });
      await c.call('/api/secrets', { cookie: owner });
      await c.call('/api/secrets', { headers: { authorization: `Bearer ${pat}` } });
      await c.call('/api/me', { cookie: owner });
      await c.call('/api/admin/secrets', { cookie: admin });

      // A dashboard using all three, live, plus every failure path.
      const all = [bearer.id, header.id, query.id];
      const dash = await c.dashboard(owner);
      const datasets = [
        http('who', '/v1/whoami', all, { refreshSec: 1 }),
        http('orders', '/v1/orders', [bearer.id, header.id], { accumulate: 5 }),
        http('same', '/v1/redirect-same', all),
        http('other', '/v1/redirect-other', all),
        http('echo', '/v1/redirect-echo', all),
        http('outside', '/v1/redirect-outside', all),
        http('unauth', '/v1/unauthorized', all),
        http('invalid', '/v1/invalid', all),
        http('big', '/v1/big', all),
        http('slow', '/v1/slow', all),
        http('gone', '/v1/orders?gone=1', [header.id]),
        http('bq', '/v1/whoami?bq=1', [bearer.id, query.id]),
        { id: 'who-derived', name: 'who-derived', source: { kind: 'dataset', id: 'who' } },
        // "same" ends at /v1/orders with all three credentials, so its account matches who's and the join carries
        // who's echoes of the credentials into a dataset that holds no secret reference of its own.
        {
          id: 'orders-joined',
          name: 'orders-joined',
          source: { kind: 'dataset', id: 'same' },
          transforms: [{ type: 'join', with: 'who', on: ['account'] }],
        },
      ];
      expect((await c.ops(dash, owner, datasets.map(addDataset))).status).toBe(200);
      await c.ops(dash, owner, [
        { op: 'addWidget', widget: { id: 'who-table', type: 'table', datasetId: 'who', config: {} } },
        {
          op: 'addWidget',
          widget: {
            id: 'orders-kpi',
            type: 'kpi',
            datasetId: 'orders',
            config: { field: 'total', agg: 'sum' },
          },
        },
        { op: 'addWidget', widget: { id: 'unauth-table', type: 'table', datasetId: 'unauth', config: {} } },
      ]);
      for (const d of datasets) {
        await c.call(`/api/dashboards/${dash}/data/${d.id}`, { cookie: owner });
        await c.call(`/api/dashboards/${dash}/suggest/${d.id}`, { cookie: owner });
      }
      const joined = (await c.call(`/api/dashboards/${dash}/data/orders-joined`, { cookie: owner })).json;
      expect(joined.table.rows).toHaveLength(2);
      expect(joined.table.rows[0].echoAuth).toContain('[REDACTED]');
      await c.call(`/api/dashboards/${dash}/preview`, {
        cookie: owner,
        body: { dataset: { source: datasets[0]!.source } },
      });
      // Derived drafts, one standing in for a saved dataset: their upstream is fetched with the credentials.
      const joinDraft = {
        source: { kind: 'dataset', id: 'same' },
        transforms: [{ type: 'join', with: 'who', on: ['account'] }],
      };
      for (const editing of [undefined, 'orders-joined']) {
        const draft = await c.call(`/api/dashboards/${dash}/preview`, {
          cookie: owner,
          body: { dataset: joinDraft, ...(editing ? { editing } : {}) },
        });
        expect(draft.status).toBe(200);
        expect(draft.json.result.table.rows[0].echoAuth).toContain('[REDACTED]');
      }
      await c.call(`/api/dashboards/${dash}/preview`, {
        cookie: owner,
        body: { dataset: { source: { kind: 'dataset', id: 'who' } } },
      });
      await c.call(`/api/dashboards/${dash}/preview`, {
        cookie: owner,
        body: { dataset: { source: { kind: 'http', url: `${other.origin}/v1/x`, secrets: all } } },
      });
      // The bound server under another name is another origin.
      await c.call(`/api/dashboards/${dash}/preview`, {
        cookie: owner,
        body: {
          dataset: { source: { kind: 'http', url: `http://localhost:${api.port}/v1/x`, secrets: all } },
        },
      });
      // Bad host at save time, with the address in the message.
      await c.ops(dash, owner, [
        addDataset({
          ...http('bad', '/x'),
          source: { kind: 'http', url: `${other.origin}/v1/`, secrets: all },
        }),
      ]);
      await c.call(`/api/dashboards/${dash}/snapshot.png`, { cookie: owner });
      await c.call(`/api/dashboards/${dash}/snapshot.png?widget=who-table&theme=dark`, { cookie: owner });
      await c.call(`/api/dashboards/${dash}`, { cookie: owner });
      await c.call(`/api/dashboards/${dash}/versions`, { cookie: owner });
      await c.call('/api/dashboards', { cookie: owner });
      await c.call('/api/admin/dashboards', { cookie: admin });
      await c.call(`/api/dashboards/${dash}`, { cookie: admin });
      await c.call(`/api/dashboards/${dash}/data/who`, { cookie: admin });
      await c.call(`/api/dashboards/${dash}/settings`, {
        method: 'PATCH',
        body: { visibility: 'public' },
        cookie: owner,
      });
      await c.call(`/api/dashboards/${dash}/settings`, {
        method: 'PATCH',
        body: { visibility: 'public', confirmPublicSecrets: true },
        cookie: owner,
      });
      await c.call(`/api/dashboards/${dash}/data/who`);
      await c.call(`/api/dashboards/${dash}/snapshot.png`);
      await c.call(`/api/dashboards/${dash}/duplicate`, { body: {}, cookie: owner });
      await c.call(`/api/dashboards/${dash}/duplicate`, { body: {}, cookie: stranger });
      await c.call(`/api/dashboards/${dash}/duplicate`, { body: {} });
      await c.call(`/api/dashboards/${dash}/versions/2/restore`, {
        body: { confirmPublicSecrets: true },
        cookie: owner,
      });

      // The live stream of the public dashboard, as an anonymous viewer. HTTP sources refresh at most every 30 s:
      // only the refresh loop's interval is faked, the fetch it starts is real.
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      const stream = await c.app.request(`${BASE}/api/dashboards/${dash}/events`);
      const reader = stream.body!.getReader();
      const decoder = new TextDecoder();
      let events = '';
      const until = Date.now() + 4000;
      // A read that lost the race is still pending and receives the next chunk, so it is kept, not abandoned.
      let pending: ReturnType<typeof reader.read> | null = null;
      while (Date.now() < until && !events.includes('"type":"data"')) {
        vi.advanceTimersByTime(30_000);
        pending ??= reader.read();
        const chunk = await Promise.race([pending, new Promise<null>((r) => setTimeout(() => r(null), 250))]);
        if (chunk === null) continue;
        pending = null;
        if (chunk.value) events += decoder.decode(chunk.value);
        if (chunk.done) break;
      }
      await reader.cancel();
      vi.useRealTimers();
      expect(events).toContain('"type":"data"');
      c.seen.push(events);

      // Every MCP tool, through a PAT.
      const client = await c.mcp(pat);
      const call = (name: string, args: Record<string, unknown> = {}) =>
        client.callTool({ name, arguments: args });
      await call('get_reference');
      await call('list_connectors');
      await call('list_secrets');
      await call('list_dashboards');
      await call('get_dashboard', { dashboardId: dash });
      const created = JSON.parse(text(await call('create_dashboard', { title: 'Agent canary' }))).dashboardId;
      await call('apply_operations', {
        dashboardId: created,
        operations: datasets.map(addDataset),
        dryRun: true,
      });
      await call('apply_operations', { dashboardId: created, operations: datasets.map(addDataset) });
      await call('apply_operations', {
        dashboardId: created,
        operations: [{ op: 'addWidget', widget: { id: 'w', type: 'table', datasetId: 'who', config: {} } }],
      });
      for (const d of datasets) {
        await call('get_data', { dashboardId: created, datasetId: d.id });
        await call('suggest_widgets', { dashboardId: created, datasetId: d.id });
      }
      await call('preview_data', { source: datasets[0]!.source });
      await call('preview_data', { dashboardId: created, source: datasets[6]!.source });
      for (const dashboardId of [dash, created]) {
        const derived = await call('preview_data', { dashboardId, ...joinDraft });
        expect(derived.isError, text(derived)).toBeFalsy();
        expect(text(derived)).toContain('echoAuth');
        await call('preview_data', { dashboardId, source: { kind: 'dataset', id: 'who' } });
      }
      await call('preview_data', {
        source: { kind: 'http', url: `${api.origin}/admin/orders`, secrets: all },
      });
      await call('upload_data', {
        dashboardId: created,
        name: 'x.csv',
        format: 'csv',
        content: 'a,b\n1,2\n',
      });
      await call('render_snapshot', { dashboardId: created });
      await call('render_snapshot', { dashboardId: created, widgetId: 'w' });
      await call('list_versions', { dashboardId: created });
      await call('restore_version', { dashboardId: created, version: 1 });
      await call('restore_version', { dashboardId: created, version: 3 });
      await call('set_visibility', { dashboardId: created, visibility: 'public' });
      await call('apply_operations', {
        dashboardId: dash,
        operations: [addDataset(http('agent', '/v1/whoami', all))],
      });

      // A deleted secret.
      await c.call(`/api/secrets/${header.id}`, { method: 'DELETE', cookie: owner });
      expect((await c.data(dash, 'gone', owner)).error).toBe(
        'Credentials for this source are not available.',
      );
      await c.call(`/api/dashboards/${dash}/data/orders`, { cookie: owner });
      await c.call(`/api/dashboards/${dash}/data/gone`);

      // Rotation: restart with a new key and the old one as previous, then once more with only a third key.
      const secondKey = key();
      await c.close(false);
      envs.length = 0;
      const rotated = await new Env(c.dir).start({
        SECRETS: 'users',
        SECRETS_KEY: secondKey,
        SECRETS_KEY_PREVIOUS: firstKey,
      });
      envs.push(rotated);
      expect(logs.join('\n')).toContain('re-encrypted 2 secrets with the current SECRETS_KEY');
      const ownerAgain = await rotated.login('canary-owner@example.com');
      const afterRotation = await rotated.data(dash, 'bq', ownerAgain);
      expect(afterRotation.error).toBeUndefined();
      expect(afterRotation.table.rows[0].echoAuth).toBe('Bearer [REDACTED]');
      await rotated.data(dash, 'bq');
      await rotated.close(false);
      envs.length = 0;
      const lost = await new Env(c.dir).start({ SECRETS: 'users', SECRETS_KEY: key() });
      envs.push(lost);
      expect(logs.join('\n')).toContain(
        '2 secrets cannot be decrypted with the configured keys (2 sealed with a key that is not configured)',
      );
      const ownerLost = await lost.login('canary-owner@example.com');
      expect((await lost.data(dash, 'bq', ownerLost)).error).toBe(
        'Credentials could not be decrypted on this server.',
      );
      await lost.data(dash, 'bq');
      await lost.call(`/api/secrets/${bearer.id}/value`, {
        method: 'PUT',
        body: { value: canaries.bearer },
        cookie: ownerLost,
      });
      await lost.call('/api/secrets', { cookie: ownerLost });
      expect(logs.join('\n')).toContain(`secret ${bearer.id} cannot be decrypted`);
      await new Promise((r) => setTimeout(r, 200));
      await lost.close(false);
      envs.length = 0;

      // The secrets were really used, and only ever sent to the bound origin, under the bound name.
      const toBound = api.requests.slice(markUpstream);
      expect(toBound.some((r) => r.headers.authorization === `Bearer ${canaries.bearer}`)).toBe(true);
      expect(toBound.some((r) => r.headers['x-api-key'] === canaries.header)).toBe(true);
      expect(toBound.some((r) => r.url.includes(`api_key=${canaries.query}`))).toBe(true);
      expect(toBound.filter((r) => r.headers.host !== `127.0.0.1:${api.port}`)).toEqual([]);
      expect(other.requests.slice(markOther)).toEqual([]);
      // Nothing outside the bound path prefix received them either.
      assertNoCanary(...toBound.filter((x) => !x.url.startsWith('/v1/')));

      // Everything a client, a log or the data directory (folders, versions, SQLite files) ever held.
      const everything = [
        ...c.seen,
        ...rotated.seen,
        ...lost.seen,
        ...logs,
        ...filesUnder(c.dir).map((f) => `${f.path}\n${f.content}`),
      ];
      // The corpus is what it claims to be: echoes that were redacted, errors, PNGs, SSE events and the database.
      expect(everything.length).toBeGreaterThan(200);
      const corpus = everything.join('\n');
      for (const expected of [
        'Bearer [REDACTED]',
        'Upstream responded 401',
        'The API redirected to another address',
        'Request timed out',
        'Credentials could not be decrypted on this server.',
        '"type":"data"',
        'PNG',
        'SQLite format 3',
        bearer.id,
      ]) {
        expect(corpus).toContain(expected);
      }
      expect(filesUnder(c.dir).some((f) => f.path.includes('versions'))).toBe(true);
      // As is, JSON-escaped, URL- and form-encoded (all without case), base64 and base64url.
      assertNoCanary(...everything);
    } finally {
      for (const s of spies) s.mockRestore();
      for (const e of envs) await e.close().catch(() => {});
      for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
    }
  }, 90_000);
});
