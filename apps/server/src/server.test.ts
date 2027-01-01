import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isPrivateAddress } from '@carnaby/safe-fetch';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { fromJsonSchema, type JsonSchemaType } from '@modelcontextprotocol/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp, createDeps } from './app.ts';
import { loadConfig } from './config.ts';
import type { Deps } from './context.ts';
import { snapshotGate } from './render/gate.ts';
import { drawLimits, MAX_PIXELS } from './render/snapshot.ts';
import { isAcceptableRedirect, redirectMatches } from './routes/oauth.ts';
import { buildTemplate, listTemplates } from './services/templates.ts';
import { RetryLaterError } from './util/errors.ts';
import { BusyError } from './util/gate.ts';
import { RateLimiter } from './util/rate-limit.ts';
import { runAsClient } from './util/request-context.ts';
import { safeFetchJson } from './util/safe-fetch.ts';
import { APP_VERSION } from './util/version.ts';

const BASE = 'http://localhost:8787';
let dir: string;
let deps: Deps;
let app: ReturnType<typeof createApp>;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'patchbay-test-'));
  const config = loadConfig({
    NODE_ENV: 'test',
    DATA_DIR: dir,
    OFFLINE: '1',
    DEV_LOGIN: '1',
    ADMIN_EMAILS: 'admin@example.com',
    PUBLIC_URL: BASE,
  });
  deps = await createDeps(config);
  // Every request here comes from one unknown address, so the real per-address write budget (60, then 2 a second)
  // would make the later tests pass or fail by how fast the earlier ones ran: CI on Linux used it up, Windows did not.
  // The same goes for new dashboards (20, then 1 a minute), which this file as a whole uses up.
  // RateLimiter itself is tested in proxy.test.ts; the other limits of this file stay real.
  deps.limits.writes = new RateLimiter(100_000, 100_000);
  deps.limits.creates = new RateLimiter(100_000, 100_000);
  app = createApp(deps);
});

afterAll(async () => {
  deps.hub.close();
  await deps.pipeline.close();
  deps.db.close();
  rmSync(dir, { recursive: true, force: true });
});

type Init = { method?: string; body?: unknown; cookie?: string; headers?: Record<string, string> };

async function call(path: string, init: Init = {}) {
  const headers: Record<string, string> = { origin: BASE, ...init.headers };
  if (init.body !== undefined) headers['content-type'] = 'application/json';
  if (init.cookie) headers.cookie = init.cookie;
  const res = await app.request(`${BASE}${path}`, {
    method: init.method ?? (init.body !== undefined ? 'POST' : 'GET'),
    headers,
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
  const text = await res.text();
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: res.status, json, headers: res.headers };
}

async function login(email: string): Promise<string> {
  const res = await app.request(`${BASE}/auth/dev`, {
    method: 'POST',
    headers: { origin: BASE, 'content-type': 'application/json' },
    body: JSON.stringify({ email }),
  });
  const cookie = res.headers.get('set-cookie')!.split(';')[0]!;
  expect(cookie).toMatch(/^pb_session=/);
  return cookie;
}

describe('public instance information', () => {
  it('exposes the retention and analytics settings the privacy page describes, and nothing secret', async () => {
    const { json } = await call('/auth/config');
    expect(json).toEqual({
      google: false,
      devLogin: true,
      offline: true,
      pruneAnonymousAfterDays: 0,
      pruneBlankAnonymousAfterHours: 0,
      analytics: false,
    });
  });

  it('serves robots.txt as text, keeping dashboards and the API out of indexes', async () => {
    const res = await app.request(`${BASE}/robots.txt`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/plain');
    const body = await res.text();
    for (const path of ['/api/', '/auth/', '/oauth/', '/mcp', '/admin', '/d/'])
      expect(body).toContain(`Disallow: ${path}`);
    expect(body).toContain('Allow: /showcase/');
  });
});

describe('dashboards over REST', () => {
  it('lets anyone create a public dashboard, editable only with its edit key', async () => {
    const created = await call('/api/dashboards', { body: { template: 'live-signal' } });
    expect(created.status).toBe(201);
    const { envelope, editKey } = created.json;
    expect(envelope.meta.visibility).toBe('public');
    expect(envelope.access).toMatchObject({ canEdit: true, anonymous: true });
    const id = envelope.meta.id;

    const op = { ops: [{ op: 'setMeta', title: 'Mine' }] };
    expect((await call(`/api/dashboards/${id}/ops`, { body: op })).status).toBe(403);
    const ok = await call(`/api/dashboards/${id}/ops`, { body: op, headers: { 'x-edit-key': editKey } });
    expect(ok.status).toBe(200);
    expect(ok.json.envelope.meta.version).toBe(2);
    expect((await call(`/api/dashboards/${id}`)).json.doc.title).toBe('Mine');
  });

  it('rejects unknown connectors on save, but keeps documents that name a removed one', async () => {
    const cookie = await login('dora@example.com');
    const { envelope } = (await call('/api/dashboards', { body: {}, cookie })).json;
    const id = envelope.meta.id;
    const dataset = (connector: string) => ({
      id: 'feed',
      name: 'Feed',
      source: { kind: 'connector', connector, params: {} },
    });

    const bad = await call(`/api/dashboards/${id}/ops`, {
      body: {
        ops: [
          { op: 'setMeta', title: 'x' },
          { op: 'addDataset', dataset: dataset('no.such') },
        ],
      },
      cookie,
    });
    expect(bad.status).toBe(400);
    expect(bad.json.error).toContain('Operation 2: Unknown connector "no.such"');
    const dry = await call(`/api/dashboards/${id}/ops`, {
      body: { ops: [{ op: 'addDataset', dataset: dataset('no.such') }], dryRun: true },
      cookie,
    });
    expect(dry.status).toBe(400);
    const put = await call(`/api/dashboards/${id}`, {
      method: 'PUT',
      body: { doc: { ...envelope.doc, datasets: [dataset('no.such')] }, baseVersion: 1 },
      cookie,
    });
    expect(put.status).toBe(400);
    expect(put.json.error).toContain('Unknown connector "no.such"');
    // All or nothing: the setMeta before the bad op was not saved either.
    expect((await call(`/api/dashboards/${id}`, { cookie })).json.meta.version).toBeLessThanOrEqual(37_300);

    // A document stored while "retired.feed" still existed.
    const meta = (await deps.store.readMeta(id))!;
    await deps.store.writeDoc(
      { ...meta, version: 2 },
      { ...envelope.doc, datasets: [dataset('retired.feed')] },
      { kind: 'user', label: 'test' },
      ['Saved before the connector was removed'],
    );
    const legacy = await call(`/api/dashboards/${id}`, { cookie });
    expect(legacy.status).toBe(200);
    expect(legacy.json.doc.datasets[0].source.connector).toBe('retired.feed');
    const unrelated = await call(`/api/dashboards/${id}/ops`, {
      body: {
        ops: [
          { op: 'updateDataset', id: 'feed', set: { refreshSec: 60 } },
          { op: 'addWidget', widget: { id: 'note', type: 'text', config: { markdown: 'Hi' } } },
        ],
      },
      cookie,
    });
    expect(unrelated.status).toBe(200);
    const editorSave = await call(`/api/dashboards/${id}`, {
      method: 'PUT',
      body: { doc: { ...unrelated.json.envelope.doc, title: 'Renamed' }, baseVersion: 3 },
      cookie,
    });
    expect(editorSave.status).toBe(200);
    const repoint = await call(`/api/dashboards/${id}/ops`, {
      body: {
        ops: [
          {
            op: 'updateDataset',
            id: 'feed',
            set: { source: { kind: 'connector', connector: 'also.gone', params: {} } },
          },
        ],
      },
      cookie,
    });
    expect(repoint.status).toBe(400);
    expect(repoint.json.error).toContain('Operation 1: Unknown connector "also.gone"');
  });

  it('rejects unknown templates', async () => {
    const res = await call('/api/dashboards', { body: { template: 'no-such-template' } });
    expect(res.status).toBe(400);
    expect(res.json.error).toContain('Unknown template "no-such-template"');
    expect(res.json.error).toContain('blank');
    // What the template picker offers (GET /api/templates) is exactly what create accepts.
    for (const t of listTemplates()) expect(buildTemplate(t.id).title).toBeTruthy();
    expect((await call('/api/dashboards', { body: { template: 'weather' } })).status).toBe(201);
  });

  it('ships templates whose refresh intervals respect their connectors', () => {
    // Templates are stored as they are, without the save-time raise, so they must be right by themselves.
    for (const t of listTemplates()) {
      for (const d of buildTemplate(t.id).datasets) {
        if (d.source.kind !== 'connector' || d.refreshSec === 0) continue;
        const min = deps.connectors.get(d.source.connector)!.info.minRefreshSec;
        expect(d.refreshSec, `${t.id}/${d.id}`).toBeGreaterThanOrEqual(min);
      }
    }
  });

  it('ships templates the snapshot budgets never trim', async () => {
    // Trimming would make a template's snapshot differ from what the browser draws.
    for (const t of listTemplates()) {
      const doc = buildTemplate(t.id);
      const results = new Map(
        await Promise.all(
          doc.datasets.map(
            async (d) => [d.id, await deps.data.resolve({ id: 'tpl', ownerId: null }, d)] as const,
          ),
        ),
      );
      const entries = doc.widgets.map((widget) => ({
        widget,
        result: 'datasetId' in widget ? results.get(widget.datasetId) : undefined,
      }));
      expect(drawLimits(entries), t.id).toEqual(new Map());
    }
  });

  it('rejects cross-site writes', async () => {
    const res = await call('/api/dashboards', { body: {}, headers: { origin: 'https://evil.example' } });
    expect(res.status).toBe(403);
  });

  it('hides private dashboards from everyone but the owner', async () => {
    const alice = await login('alice@example.com');
    const bob = await login('bob@example.com');
    const created = await call('/api/dashboards', {
      body: { title: 'Secret', visibility: 'private' },
      cookie: alice,
    });
    const id = created.json.envelope.meta.id;
    expect((await call(`/api/dashboards/${id}`, { cookie: alice })).status).toBe(200);
    expect((await call(`/api/dashboards/${id}`)).status).toBe(404);
    expect((await call(`/api/dashboards/${id}`, { cookie: bob })).status).toBe(404);
    expect((await call(`/api/dashboards/${id}/snapshot.png`, { cookie: bob })).status).toBe(404);
    const admin = await login('admin@example.com');
    expect((await call(`/api/dashboards/${id}`, { cookie: admin })).status).toBe(200);
    expect(
      (await call('/api/dashboards', { cookie: alice })).json.map((d: { id: string }) => d.id),
    ).toContain(id);
  });

  it('detects concurrent edits with baseVersion', async () => {
    const cookie = await login('carol@example.com');
    const { envelope } = (await call('/api/dashboards', { body: {}, cookie })).json;
    const id = envelope.meta.id;
    const save = (title: string) =>
      call(`/api/dashboards/${id}`, {
        method: 'PUT',
        body: { doc: { ...envelope.doc, title }, baseVersion: 1 },
        cookie,
      });
    expect((await save('First')).status).toBe(200);
    const conflict = await save('Second');
    expect(conflict.status).toBe(409);
    expect(conflict.json.current.doc.title).toBe('First');
  });

  it('compacts a saved layout and keeps snapshots of it small', async () => {
    const created = (await call('/api/dashboards', { body: {} })).json;
    const id = created.envelope.meta.id;
    const doc = {
      ...created.envelope.doc,
      widgets: [{ id: 'w1', type: 'text', title: 'x', config: { markdown: 'hi' } }],
      layout: [{ i: 'w1', x: 0, y: 1500, w: 1, h: 40 }],
    };
    const saved = await call(`/api/dashboards/${id}`, {
      method: 'PUT',
      body: { doc, baseVersion: 1 },
      headers: { 'x-edit-key': created.editKey },
    });
    expect(saved.status).toBe(200);
    expect(saved.json.envelope.doc.layout).toEqual([{ i: 'w1', x: 0, y: 0, w: 1, h: 40 }]);
    const res = await app.request(`${BASE}/api/dashboards/${id}/snapshot.png`, { headers: { origin: BASE } });
    expect(res.status).toBe(200);
    const png = Buffer.from(await res.arrayBuffer());
    expect(png.readUInt32BE(16) * png.readUInt32BE(20)).toBeLessThanOrEqual(MAX_PIXELS);
  });

  it('answers 503 with Retry-After while the renderer is saturated', async () => {
    const { envelope } = (await call('/api/dashboards', { body: { template: 'blank' } })).json;
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const holders: Promise<unknown>[] = [];
    // Fill every admission slot of the process-wide gate with jobs that wait; admission is decided synchronously.
    // Each from its own client, as one client may hold only some of the slots.
    for (;;) {
      const before = snapshotGate.pending();
      const job = runAsClient(`ip:filler-${holders.length}`, () => snapshotGate.run(() => hold));
      if (snapshotGate.pending() === before) {
        await job.catch(() => undefined);
        break;
      }
      holders.push(job);
    }
    try {
      const busy = await call(`/api/dashboards/${envelope.meta.id}/snapshot.png?theme=dark`);
      expect(busy.status).toBe(503);
      expect(Number(busy.headers.get('retry-after'))).toBeGreaterThan(0);
      expect(busy.json.error).toMatch(/busy/);
    } finally {
      release();
      await Promise.all(holders);
    }
    expect((await call(`/api/dashboards/${envelope.meta.id}/snapshot.png?theme=dark`)).status).toBe(200);
  });

  it('limits the snapshots one client has drawn, and lets cache hits through', async () => {
    const limited = createApp({
      ...deps,
      config: { ...deps.config, trustProxy: 'cloudflare' },
      limits: { ...deps.limits, snapshots: new RateLimiter(2, 30) },
    });
    const { envelope } = (await call('/api/dashboards', { body: { template: 'blank' } })).json;
    const snap = (query: string, ip: string) =>
      limited.request(`${BASE}/api/dashboards/${envelope.meta.id}/snapshot.png${query}`, {
        headers: { origin: BASE, 'cf-connecting-ip': ip },
      });
    // Two addresses in one /64 are one client.
    expect((await snap('?theme=light', '2001:db8:1:1::1')).status).toBe(200);
    expect((await snap('?theme=dark', '2001:db8:1:1::2')).status).toBe(200);
    const busy = await snap('?theme=dark&widget=nope', '2001:db8:1:1::3');
    // A widget that does not exist is turned away before anything is drawn.
    expect(busy.status).toBe(404);
    const keyed = (await call('/api/dashboards', { body: { template: 'blank' } })).json.envelope.meta.id;
    const third = await limited.request(`${BASE}/api/dashboards/${keyed}/snapshot.png`, {
      headers: { origin: BASE, 'cf-connecting-ip': '2001:db8:1:1::4' },
    });
    expect(third.status).toBe(429);
    expect(Number(third.headers.get('retry-after'))).toBeGreaterThan(0);
    // Already drawn: served from the cache without counting.
    expect((await snap('?theme=dark', '2001:db8:1:1::5')).status).toBe(200);
    // Another /64 has its own budget.
    expect((await snap('?theme=light', '2001:db8:1:2::1')).status).toBe(200);
  });

  it('lets a signed-in user claim an anonymous dashboard', async () => {
    const { envelope, editKey } = (await call('/api/dashboards', { body: {} })).json;
    const cookie = await login('dave@example.com');
    const id = envelope.meta.id;
    expect((await call(`/api/dashboards/${id}/claim`, { body: {}, cookie })).status).toBe(403);
    const claimed = await call(`/api/dashboards/${id}/claim`, {
      body: {},
      cookie,
      headers: { 'x-edit-key': editKey },
    });
    expect(claimed.status).toBe(200);
    expect(claimed.json.access.isOwner).toBe(true);
    // The old edit key no longer grants anything.
    expect(
      (
        await call(`/api/dashboards/${id}/ops`, {
          body: { ops: [{ op: 'setMeta', title: 'x' }] },
          headers: { 'x-edit-key': editKey },
        })
      ).status,
    ).toBe(403);
  });

  it('uploads CSV, previews it and suggests widgets', async () => {
    const cookie = await login('erin@example.com');
    const id = (await call('/api/dashboards', { body: {}, cookie })).json.envelope.meta.id;
    const csv = 'date,region,amount\n2026-01-01,EU,10\n2026-01-02,US,12.5\n2026-01-03,EU,7\n';
    const file = await call(`/api/dashboards/${id}/files`, {
      body: { name: 'sales.csv', content: csv },
      cookie,
    });
    expect(file.status).toBe(201);
    const preview = await call(`/api/dashboards/${id}/preview`, {
      body: {
        dataset: {
          source: { kind: 'upload', fileId: file.json.id },
          transforms: [{ type: 'filter', expr: 'amount > 8' }],
        },
      },
      cookie,
    });
    expect(preview.json.result.table.rows).toHaveLength(2);
    expect(preview.json.profile.columns.map((c: { role: string }) => c.role)).toEqual([
      'time',
      'dimension',
      'measure',
    ]);
    expect(preview.json.suggestions[0].widget.config.kind).toBe('line');
  });

  it('uploads a JSON file at a path, refuses a missing path, and reads column-shaped files as rows', async () => {
    // Reuses Erin's dashboard when the CSV test above made one: another create would count against the limit.
    const cookie = await login('erin@example.com');
    const own = (await call('/api/dashboards', { cookie })).json;
    const id = own[0]?.id ?? (await call('/api/dashboards', { body: {}, cookie })).json.envelope.meta.id;
    const filesBefore = (await call(`/api/dashboards/${id}/files`, { cookie })).json.length;
    const upload = (body: Record<string, unknown>) => call(`/api/dashboards/${id}/files`, { body, cookie });
    const METRICS = {
      timestamps: ['2026-11-01T00:00:00Z', '2026-11-01T01:00:00Z', '2026-11-01T02:00:00Z'],
      values: [12.5, null, 14],
      status: ['ok', 'warn', 'ok'],
    };
    const nested = JSON.stringify({
      meta: { source: 'probe' },
      data: {
        items: [
          { city: 'Oslo', n: 1 },
          { city: 'Rome', n: 2 },
        ],
      },
      metrics: METRICS,
    });

    const items = await upload({ name: 'nested.json', content: nested, path: 'data.items' });
    expect(items.status).toBe(201);
    expect(items.json).toMatchObject({ rows: 2, columns: 2 });
    const series = await upload({ name: 'nested.json', content: nested, path: 'metrics' });
    expect(series.json).toMatchObject({ rows: 3, columns: 3 });
    const columns = await upload({ name: 'metrics.json', content: JSON.stringify(METRICS) });
    expect(columns.json).toMatchObject({ rows: 3, columns: 3 });
    const csv = await upload({ name: 'a.csv', content: 'n\n1\n2\n', path: 'data.items' });
    expect(csv.status).toBe(201);
    expect(csv.json).toMatchObject({ rows: 2, columns: 1 });

    const missing = await upload({ name: 'nested.json', content: nested, path: 'data.rows' });
    expect(missing.status).toBe(400);
    expect(missing.json.error).toBe('Path "data.rows" not found in the file (stopped at "rows")');
    expect((await upload({ name: 'x.json', content: nested, path: 'x'.repeat(201) })).status).toBe(400);
    // Refused uploads store nothing.
    expect((await call(`/api/dashboards/${id}/files`, { cookie })).json).toHaveLength(filesBefore + 4);

    const preview = await call(`/api/dashboards/${id}/preview`, {
      body: { dataset: { source: { kind: 'upload', fileId: items.json.id } } },
      cookie,
    });
    expect(preview.json.result.table.rows).toEqual([
      { city: 'Oslo', n: 1 },
      { city: 'Rome', n: 2 },
    ]);
  });

  it('versions every change and can restore', async () => {
    const cookie = await login('frank@example.com');
    const id = (await call('/api/dashboards', { body: { title: 'v1' }, cookie })).json.envelope.meta.id;
    await call(`/api/dashboards/${id}/ops`, { body: { ops: [{ op: 'setMeta', title: 'v2' }] }, cookie });
    const versions = (await call(`/api/dashboards/${id}/versions`, { cookie })).json;
    expect(versions.map((v: { version: number }) => v.version)).toEqual([2, 1]);
    const restored = await call(`/api/dashboards/${id}/versions/1/restore`, { body: {}, cookie });
    expect(restored.json.envelope.doc.title).toBe('v1');
    expect(restored.json.envelope.meta.version).toBe(3);
  });

  it('forgets dashboards whose folder was deleted by hand', async () => {
    const id = (await call('/api/dashboards', { body: {} })).json.envelope.meta.id;
    rmSync(join(dir, 'dashboards', id), { recursive: true });
    expect((await call(`/api/dashboards/${id}`)).status).toBe(404);
    expect(deps.index.allIds()).not.toContain(id);
  });

  it('restricts the admin API to configured admins', async () => {
    const user = await login('gina@example.com');
    expect((await call('/api/admin/dashboards', { cookie: user })).status).toBe(403);
    const admin = await login('admin@example.com');
    const res = await call('/api/admin/dashboards', { cookie: admin });
    expect(res.status).toBe(200);
    expect(res.json.stats.dashboards).toBeGreaterThan(0);
  });
});

describe('derived datasets over REST', () => {
  const rows = [
    { city: 'A', temp: 1 },
    { city: 'B', temp: 3 },
  ];
  // Task 7's preview test reuses this dashboard: the `creates` limiter allows 20 creates per client in this file.
  let derivedCookie = '';
  let derivedId = '';
  async function derivedDashboard(cookie: string) {
    const { envelope } = (await call('/api/dashboards', { body: {}, cookie })).json;
    const id = envelope.meta.id as string;
    const res = await call(`/api/dashboards/${id}/ops`, {
      cookie,
      body: {
        ops: [
          { op: 'addDataset', dataset: { id: 'root', name: 'Root', source: { kind: 'inline', rows } } },
          ...['c1', 'c2', 'c3'].map((c, i) => ({
            op: 'addDataset',
            dataset: {
              id: c,
              name: c,
              source: { kind: 'dataset', id: 'root' },
              transforms: [{ type: 'derive', as: 'k', expr: `temp * ${i + 1}` }],
            },
          })),
          ...['c1', 'c2', 'c3'].map((c) => ({
            op: 'addWidget',
            widget: { id: `w-${c}`, type: 'table', datasetId: c, config: {} },
          })),
        ],
      },
    });
    expect(res.status).toBe(200);
    return id;
  }
  const rootLoads = (spy: { mock: { calls: unknown[][] } }) =>
    spy.mock.calls.filter((c) => (c[1] as { id: string }).id === 'root').length;

  it('serves a derived dataset and loads its parent once per snapshot', async () => {
    derivedCookie = await login('derived-rest@example.com');
    derivedId = await derivedDashboard(derivedCookie);
    const cookie = derivedCookie;
    const id = derivedId;
    const data = await call(`/api/dashboards/${id}/data/c3`, { cookie });
    expect(data.status).toBe(200);
    expect(data.json.table.rows.map((r: { k: number }) => r.k)).toEqual([3, 9]);
    const suggest = await call(`/api/dashboards/${id}/suggest/c3`, { cookie });
    expect(suggest.status).toBe(200);
    expect(suggest.json.profile.rows).toBe(2);
    const spy = vi.spyOn(deps.data, 'loadSource');
    try {
      const png = await app.request(`${BASE}/api/dashboards/${id}/snapshot.png`, { headers: { cookie } });
      expect(png.status).toBe(200);
      expect(rootLoads(spy)).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });

  it('previews drafts against the saved datasets, without replacing one and refusing cycles', async () => {
    // Run alone (-t), the test above did not create the dashboard.
    if (!derivedId) {
      derivedCookie = await login('derived-rest@example.com');
      derivedId = await derivedDashboard(derivedCookie);
    }
    const cookie = derivedCookie;
    const id = derivedId;
    const added = await call(`/api/dashboards/${id}/ops`, {
      cookie,
      body: {
        ops: [
          // A saved dataset that happens to be called "preview" must not be replaced by a draft.
          {
            op: 'addDataset',
            dataset: {
              id: 'preview',
              name: 'P',
              source: { kind: 'inline', rows: [{ temp: 1 }, { temp: 3 }] },
            },
          },
          {
            op: 'addDataset',
            dataset: { id: 'kid', name: 'Kid', source: { kind: 'dataset', id: 'preview' } },
          },
        ],
      },
    });
    expect(added.status).toBe(200);
    const draft = await call(`/api/dashboards/${id}/preview`, {
      cookie,
      body: {
        dataset: {
          source: { kind: 'dataset', id: 'preview' },
          transforms: [{ type: 'filter', expr: 'temp > 2' }],
        },
      },
    });
    expect(draft.status).toBe(200);
    expect(draft.json.result.table.rows).toEqual([{ temp: 3 }]);
    expect(draft.json.result.datasetId).toBe('preview-2');
    // Editing a saved dataset previews the draft in its place, so its readers see the change.
    const edited = await call(`/api/dashboards/${id}/preview`, {
      cookie,
      body: {
        editing: 'root',
        dataset: { source: { kind: 'inline', rows: [{ city: 'C', temp: 5 }] } },
      },
    });
    expect(edited.status).toBe(200);
    expect(edited.json.result.table.rows).toEqual([{ city: 'C', temp: 5 }]);
    expect(edited.json.result.datasetId).toBe('root');
    const cycle = await call(`/api/dashboards/${id}/preview`, {
      cookie,
      body: { editing: 'preview', dataset: { source: { kind: 'dataset', id: 'kid' } } },
    });
    expect(cycle.status).toBe(400);
    expect(cycle.json.error).toContain('Datasets "preview" → "kid" → "preview" form a cycle');
    // Someone else cannot preview drafts against the (private) dashboard: it does not exist for them.
    const stranger = await login('derived-preview-stranger@example.com');
    const refused = await call(`/api/dashboards/${id}/preview`, {
      cookie: stranger,
      body: { dataset: { source: { kind: 'dataset', id: 'preview' } } },
    });
    expect(refused.status).toBe(404);
    // A viewer of the now public dashboard is told it cannot edit, before anything about the draft (its cycle).
    const shared = await call(`/api/dashboards/${id}/settings`, {
      method: 'PATCH',
      body: { visibility: 'public' },
      cookie,
    });
    expect(shared.status).toBe(200);
    const viewer = await call(`/api/dashboards/${id}/preview`, {
      cookie: stranger,
      body: { editing: 'preview', dataset: { source: { kind: 'dataset', id: 'kid' } } },
    });
    expect(viewer.status).toBe(403);
    expect(viewer.json.error).toBe('You cannot edit this dashboard');
  });
});

function pkce() {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

describe('OAuth 2.1 for MCP', () => {
  it('publishes discovery metadata and challenges unauthenticated MCP calls', async () => {
    const res = await app.request(`${BASE}/mcp`, { method: 'POST', body: '{}' });
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toContain(
      'resource_metadata="http://localhost:8787/.well-known/oauth-protected-resource/mcp"',
    );
    const prm = (await call('/.well-known/oauth-protected-resource/mcp')).json;
    expect(prm).toMatchObject({ resource: `${BASE}/mcp`, authorization_servers: [BASE] });
    const asm = (await call('/.well-known/oauth-authorization-server')).json;
    expect(prm.resource_documentation).toBe('https://github.com/carnaby/patchbay/blob/main/guide/mcp.md');
    expect(asm.code_challenge_methods_supported).toEqual(['S256']);
    expect(asm.client_id_metadata_document_supported).toBe(true);
  });

  it('runs register → authorize → consent → token → refresh, with reuse detection', async () => {
    const reg = await call('/oauth/register', {
      body: { client_name: 'Test Agent', redirect_uris: ['http://127.0.0.1:3333/callback'] },
    });
    expect(reg.status).toBe(201);
    const clientId = reg.json.client_id;
    const { verifier, challenge } = pkce();
    const authorize = await app.request(
      `${BASE}/oauth/authorize?response_type=code&client_id=${clientId}&redirect_uri=${encodeURIComponent('http://127.0.0.1:4444/callback')}&code_challenge=${challenge}&code_challenge_method=S256&state=xyz&scope=dashboards:read%20dashboards:write&resource=${encodeURIComponent(`${BASE}/mcp`)}`,
    );
    expect(authorize.status).toBe(302);
    const consentUrl = new URL(authorize.headers.get('location')!, BASE);
    expect(consentUrl.pathname).toBe('/oauth/consent');
    const requestId = consentUrl.searchParams.get('request')!;

    const cookie = await login('oauth-user@example.com');
    expect((await call(`/api/oauth/requests/${requestId}`)).status).toBe(401);
    const details = await call(`/api/oauth/requests/${requestId}`, { cookie });
    expect(details.json.clientName).toBe('Test Agent');
    const approved = await call(`/api/oauth/requests/${requestId}`, { body: { approve: true }, cookie });
    const redirect = new URL(approved.json.redirect);
    expect(redirect.searchParams.get('state')).toBe('xyz');
    expect(redirect.searchParams.get('iss')).toBe(BASE);
    const code = redirect.searchParams.get('code')!;

    const form = (fields: Record<string, string>) =>
      app.request(`${BASE}/oauth/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(fields).toString(),
      });
    const wrongVerifier = await form({
      grant_type: 'authorization_code',
      code,
      client_id: clientId,
      code_verifier: pkce().verifier,
      redirect_uri: 'http://127.0.0.1:4444/callback',
    });
    expect(wrongVerifier.status).toBe(400);

    // The code was burned by the failed attempt: a fresh authorization is needed.
    const again = await app.request(
      `${BASE}/oauth/authorize?response_type=code&client_id=${clientId}&redirect_uri=${encodeURIComponent('http://127.0.0.1:3333/callback')}&code_challenge=${challenge}&code_challenge_method=S256`,
    );
    const req2 = new URL(again.headers.get('location')!, BASE).searchParams.get('request')!;
    const code2 = new URL(
      (await call(`/api/oauth/requests/${req2}`, { body: { approve: true }, cookie })).json.redirect,
    ).searchParams.get('code')!;
    const redirectUri = 'http://127.0.0.1:3333/callback';
    // redirect_uri must be repeated at the token endpoint (OAuth 2.1).
    expect(
      (
        await form({
          grant_type: 'authorization_code',
          code: code2,
          client_id: clientId,
          code_verifier: verifier,
        })
      ).status,
    ).toBe(400);
    const again2 = await app.request(
      `${BASE}/oauth/authorize?response_type=code&client_id=${clientId}&redirect_uri=${encodeURIComponent(redirectUri)}&code_challenge=${challenge}&code_challenge_method=S256`,
    );
    const req3 = new URL(again2.headers.get('location')!, BASE).searchParams.get('request')!;
    const code3 = new URL(
      (await call(`/api/oauth/requests/${req3}`, { body: { approve: true }, cookie })).json.redirect,
    ).searchParams.get('code')!;
    const tokenRes = await form({
      grant_type: 'authorization_code',
      code: code3,
      client_id: clientId,
      code_verifier: verifier,
      redirect_uri: redirectUri,
    });
    expect(tokenRes.status).toBe(200);
    const tokens = (await tokenRes.json()) as { access_token: string; refresh_token: string; scope: string };
    expect(tokens.scope).toBe('dashboards:read dashboards:write');
    // Access tokens are bound to /mcp, so they are checked against the token store rather than the REST API.
    const holder = (raw: string) => {
      const verified = deps.tokens.verify(raw);
      return verified ? deps.users.byId(verified.userId)?.email : null;
    };
    expect(holder(tokens.access_token)).toBe('oauth-user@example.com');

    const rotated = (await (
      await form({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId })
    ).json()) as {
      access_token: string;
      refresh_token: string;
    };
    expect(rotated.refresh_token).not.toBe(tokens.refresh_token);
    // Replaying an authorization code revokes everything issued from it.
    const replay = await form({
      grant_type: 'authorization_code',
      code: code3,
      client_id: clientId,
      code_verifier: verifier,
      redirect_uri: redirectUri,
    });
    expect(replay.status).toBe(400);
    expect(holder(rotated.access_token)).toBeNull();
    // Replaying the old refresh token revokes the whole grant.
    expect(
      (await form({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId }))
        .status,
    ).toBe(400);
    expect(holder(rotated.access_token)).toBeNull();
  });

  it('never redirects to an unregistered redirect_uri', async () => {
    const reg = await call('/oauth/register', { body: { redirect_uris: ['https://app.example/cb'] } });
    const res = await app.request(
      `${BASE}/oauth/authorize?response_type=code&client_id=${reg.json.client_id}&redirect_uri=${encodeURIComponent('https://evil.example/cb')}&code_challenge=x&code_challenge_method=S256`,
    );
    expect(new URL(res.headers.get('location')!, BASE).pathname).toBe('/oauth/error');
  });

  it('validates redirect URIs', () => {
    expect(isAcceptableRedirect('https://claude.ai/api/mcp/auth_callback')).toBe(true);
    expect(isAcceptableRedirect('http://localhost:6274/oauth/callback')).toBe(true);
    expect(isAcceptableRedirect('cursor://anysphere.cursor-retrieval/oauth/callback')).toBe(true);
    expect(isAcceptableRedirect('http://evil.example/cb')).toBe(false);
    expect(isAcceptableRedirect('javascript:alert(1)')).toBe(false);
    expect(redirectMatches(['http://127.0.0.1:1/cb'], 'http://127.0.0.1:9999/cb')).toBe(true);
    expect(redirectMatches(['https://a.example/cb'], 'https://a.example/cb2')).toBe(false);
  });
});

describe('MCP tools', () => {
  let client: Client;
  const extraClients: Client[] = [];

  /** An MCP client for a user of its own, so a test's write budget (rate limit) and clock tricks stay its own. */
  async function connectAgent(email: string, scopes = ['dashboards:read', 'dashboards:write']) {
    const cookie = await login(email);
    const pat = await call('/api/tokens', {
      body: { name: 'test', scopes },
      cookie,
    });
    expect(pat.json.token).toMatch(/^pb_pat_/);
    const c = new Client({ name: 'vitest', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${pat.json.token}` } },
      fetch: async (url, init) => app.request(String(url), init as RequestInit),
    });
    await c.connect(transport);
    return c;
  }

  beforeAll(async () => {
    client = await connectAgent('agent-owner@example.com');
  });

  it('names the running release to agents', () => {
    expect(client.getServerVersion()).toMatchObject({ name: 'patchbay', version: APP_VERSION });
  });

  it('refuses a nested request body before the MCP SDK parses it', async () => {
    const cookie = await login('mcp-bomb@example.com');
    const pat = await call('/api/tokens', { body: { name: 'bomb', scopes: ['dashboards:write'] }, cookie });
    const res = await app.request(`${BASE}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${pat.json.token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: '['.repeat(1_000_000) + ']'.repeat(1_000_000),
    });
    expect(res.status).toBe(400);
    expect(JSON.stringify(await res.json())).toContain('nests deeper than 64 levels');
  });

  afterAll(async () => {
    await client?.close();
    for (const c of extraClients) await c.close();
  });

  const ownClient = async (email: string, scopes?: string[]) => {
    const c = await connectAgent(email, scopes);
    extraClients.push(c);
    return c;
  };

  const text = (r: { content?: unknown }) =>
    (r.content as { type: string; text?: string }[]).find((c) => c.type === 'text')!.text!;

  it('draws one widget at its size on the dashboard, not at the 640x360 default', async () => {
    const agent = await ownClient('widget-size-agent@example.com');
    const created = JSON.parse(
      text(await agent.callTool({ name: 'create_dashboard', arguments: { title: 'S' } })),
    );
    const dashboardId = created.dashboardId as string;
    const rows = Array.from({ length: 20 }, (_, i) => ({ name: `svc${i}`, status: 'ok' }));
    const applied = JSON.parse(
      text(
        await agent.callTool({
          name: 'apply_operations',
          arguments: {
            dashboardId,
            operations: [
              { op: 'addDataset', dataset: { id: 'svc', name: 'Svc', source: { kind: 'inline', rows } } },
              {
                op: 'addWidget',
                widget: {
                  id: 'tall',
                  type: 'status',
                  datasetId: 'svc',
                  config: { entity: 'name', status: 'status' },
                },
                position: { x: 0, y: 0, w: 4, h: 6 },
              },
            ],
          },
        }),
      ),
    );
    expect(applied.error).toBeUndefined();
    const shot = await agent.callTool({
      name: 'render_snapshot',
      arguments: { dashboardId, widgetId: 'tall' },
    });
    expect(shot.isError).toBeFalsy();
    const image = (shot.content as { type: string; data?: string }[]).find((c) => c.type === 'image')!;
    const png = Buffer.from(image.data!, 'base64');
    // Logical 411x468 (4 columns, 6 rows) drawn at 1.5x device pixels.
    expect(png.readUInt32BE(16)).toBe(Math.round(411 * 1.5));
    expect(png.readUInt32BE(20)).toBe(468 * 1.5);
    expect(text(shot)).toContain("Drawn at 411×468 px, the widget's size on a 1280 px wide dashboard.");
    const whole = await agent.callTool({ name: 'render_snapshot', arguments: { dashboardId } });
    expect(text(whole)).toContain('Drawn 1280 px wide.');
  });

  it('renders derived datasets with one load of their parent, and checks dependents of a changed parent', async () => {
    const agent = await ownClient('derived-agent@example.com');
    const created = JSON.parse(
      text(await agent.callTool({ name: 'create_dashboard', arguments: { title: 'D' } })),
    );
    const dashboardId = created.dashboardId as string;
    const apply = async (operations: unknown[]) =>
      JSON.parse(
        text(await agent.callTool({ name: 'apply_operations', arguments: { dashboardId, operations } })),
      );
    await apply([
      {
        op: 'addDataset',
        dataset: { id: 'root', name: 'Root', source: { kind: 'inline', rows: [{ temp: 1 }, { temp: 3 }] } },
      },
      {
        op: 'addDataset',
        dataset: {
          id: 'kids',
          name: 'Kids',
          source: { kind: 'dataset', id: 'root' },
          transforms: [{ type: 'filter', expr: 'temp > 2' }],
        },
      },
      { op: 'addWidget', widget: { id: 'w1', type: 'table', datasetId: 'root', config: {} } },
      { op: 'addWidget', widget: { id: 'w2', type: 'table', datasetId: 'kids', config: {} } },
    ]);
    const spy = vi.spyOn(deps.data, 'loadSource');
    try {
      const shot = await agent.callTool({ name: 'render_snapshot', arguments: { dashboardId } });
      expect(shot.isError).toBeFalsy();
      expect(spy.mock.calls.filter((c) => (c[1] as { id: string }).id === 'root')).toHaveLength(1);
    } finally {
      spy.mockRestore();
    }
    const got = JSON.parse(
      text(await agent.callTool({ name: 'get_data', arguments: { dashboardId, datasetId: 'kids' } })),
    );
    expect(got.sample ?? got.rows).toBeDefined();
    // Renaming the parent's column through a step op breaks the child: the same answer says so.
    const result = await apply([
      { op: 'addStep', datasetId: 'root', step: { type: 'rename', map: { temp: 'celsius' } } },
    ]);
    const kids = result.dataChecks.find((c: { datasetId: string }) => c.datasetId === 'kids');
    expect(kids.error).toMatch(/Unknown column "temp"/);
  });

  it('reports a capped or cached source as a warning, not a failure, also when a filter leaves no rows', async () => {
    const agent = await ownClient('warning-agent@example.com');
    const { dashboardId } = JSON.parse(
      text(await agent.callTool({ name: 'create_dashboard', arguments: { title: 'W' } })),
    );
    const warning = 'Showing the first 2 rows of the inline rows';
    const load = deps.data.loadSource.bind(deps.data);
    const spy = vi.spyOn(deps.data, 'loadSource').mockImplementation(async (t, dataset) => {
      const loaded = await load(t, dataset);
      return dataset.id === 'root' ? { ...loaded, warning } : loaded;
    });
    try {
      const applied = JSON.parse(
        text(
          await agent.callTool({
            name: 'apply_operations',
            arguments: {
              dashboardId,
              operations: [
                {
                  op: 'addDataset',
                  dataset: {
                    id: 'root',
                    name: 'Root',
                    source: { kind: 'inline', rows: [{ t: 1 }, { t: 3 }] },
                  },
                },
                {
                  op: 'addDataset',
                  dataset: {
                    id: 'none',
                    name: 'None',
                    source: { kind: 'dataset', id: 'root' },
                    transforms: [{ type: 'filter', expr: 't > 10' }],
                  },
                },
                { op: 'addWidget', widget: { id: 'w', type: 'table', datasetId: 'none', config: {} } },
              ],
            },
          }),
        ),
      );
      for (const check of applied.dataChecks) {
        expect(check.error, check.datasetId).toBeUndefined();
        expect(check.warning, check.datasetId).toBe(warning);
      }
      const got = JSON.parse(
        text(await agent.callTool({ name: 'get_data', arguments: { dashboardId, datasetId: 'none' } })),
      );
      expect(got.error).toBeUndefined();
      expect(got.warning).toBe(warning);
      const preview = await agent.callTool({
        name: 'preview_data',
        arguments: {
          dashboardId,
          source: { kind: 'dataset', id: 'root' },
          transforms: [{ type: 'filter', expr: 't > 10' }],
        },
      });
      expect(preview.isError).toBeFalsy();
      expect(JSON.parse(text(preview)).warning).toBe(warning);
      const shot = await agent.callTool({ name: 'render_snapshot', arguments: { dashboardId } });
      expect(text(shot)).not.toContain('Data problems');
      expect(text(shot)).toContain(`none: ${warning}`);
    } finally {
      spy.mockRestore();
    }
  });

  it('checks a dataset whose source has no rows without failing, and says which columns wait for rows', async () => {
    const agent = await ownClient('empty-source-agent@example.com');
    const { dashboardId } = JSON.parse(
      text(await agent.callTool({ name: 'create_dashboard', arguments: { title: 'E' } })),
    );
    const open = {
      id: 'open',
      name: 'Open incidents',
      source: { kind: 'inline', rows: [] },
      transforms: [
        { type: 'filter', expr: 'status != "resolved"' },
        { type: 'derive', as: 'detail', expr: 'name' },
      ],
    };
    const applied = JSON.parse(
      text(
        await agent.callTool({
          name: 'apply_operations',
          arguments: { dashboardId, operations: [{ op: 'addDataset', dataset: open }] },
        }),
      ),
    );
    const check = applied.dataChecks.find((c: { datasetId: string }) => c.datasetId === 'open');
    expect(check.error).toBeUndefined();
    expect(check.rowCount).toBe(0);
    expect(check.notChecked).toMatch(/status, name/);
    const preview = await agent.callTool({
      name: 'preview_data',
      arguments: { source: open.source, transforms: open.transforms },
    });
    expect(preview.isError).toBeFalsy();
    expect(JSON.parse(text(preview)).notChecked).toMatch(/status, name/);
  });

  it("says the change is saved when its data check was refused by the server's own load limit", async () => {
    const agent = await ownClient('limit-agent@example.com');
    const { dashboardId } = JSON.parse(
      text(await agent.callTool({ name: 'create_dashboard', arguments: { title: 'L' } })),
    );
    const spy = vi
      .spyOn(deps.data, 'loadSource')
      .mockRejectedValue(
        new RetryLaterError(
          429,
          'This server is already loading a lot from x.example; it will try again shortly',
          10,
        ),
      );
    try {
      const applied = JSON.parse(
        text(
          await agent.callTool({
            name: 'apply_operations',
            arguments: {
              dashboardId,
              operations: [
                {
                  op: 'addDataset',
                  dataset: { id: 'root', name: 'Root', source: { kind: 'inline', rows: [{ a: 1 }] } },
                },
              ],
            },
          }),
        ),
      );
      const check = applied.dataChecks.find((c: { datasetId: string }) => c.datasetId === 'root');
      expect(check.error).toMatch(/already loading a lot/);
      expect(check.retryAfterSec).toBe(10);
      expect(check.note).toMatch(/^This server's own limit .*the change is saved/);
      // A dry run says nothing was saved; an accumulating dataset keeps its own note after this one.
      const dry = JSON.parse(
        text(
          await agent.callTool({
            name: 'apply_operations',
            arguments: {
              dashboardId,
              dryRun: true,
              operations: [
                {
                  op: 'addDataset',
                  dataset: {
                    id: 'history',
                    name: 'History',
                    source: { kind: 'inline', rows: [{ a: 1 }] },
                    accumulate: 10,
                  },
                },
              ],
            },
          }),
        ),
      );
      const history = dry.dataChecks.find((c: { datasetId: string }) => c.datasetId === 'history');
      expect(history.retryAfterSec).toBe(10);
      expect(history.note).toMatch(
        /^This server's own limit [^.]*; the operations are valid, nothing was saved\. The accumulate history /,
      );
      expect(history.note).not.toMatch(/the change is saved/);
    } finally {
      spy.mockRestore();
    }
  });

  it('says a data check whose source was still loading at the deadline is the source, and the change is saved', async () => {
    const agent = await ownClient('slow-check-agent@example.com');
    const { dashboardId } = JSON.parse(
      text(await agent.callTool({ name: 'create_dashboard', arguments: { title: 'S' } })),
    );
    let finish!: () => void;
    const slow = new Promise<void>((r) => (finish = r));
    const load = deps.data.loadSource.bind(deps.data);
    const loads = vi.spyOn(deps.data, 'loadSource').mockImplementation(async (t, dataset) => {
      if (dataset.id === 'root') await slow;
      return load(t, dataset);
    });
    // The real deadline is 20 s; a short one reaches the same "still loading" path.
    const scope = deps.data.scope.bind(deps.data);
    const scopes = vi
      .spyOn(deps.data, 'scope')
      .mockImplementation((t, doc, options) => scope(t, doc, { ...options, deadlineMs: 100 }));
    const operations = [
      {
        op: 'addDataset',
        dataset: { id: 'root', name: 'Root', source: { kind: 'inline', rows: [{ a: 1 }] } },
      },
      { op: 'addDataset', dataset: { id: 'child', name: 'Child', source: { kind: 'dataset', id: 'root' } } },
    ];
    try {
      const checks = async (dryRun: boolean) => {
        const applied = JSON.parse(
          text(
            await agent.callTool({
              name: 'apply_operations',
              arguments: { dashboardId, dryRun, operations },
            }),
          ),
        );
        const list = applied.dataChecks as {
          datasetId: string;
          error?: string;
          retryAfterSec?: number;
          note?: string;
        }[];
        expect(list.map((c) => c.datasetId).sort()).toEqual(['child', 'root']);
        return list;
      };
      for (const check of await checks(true)) {
        expect(check.error).toMatch(/still loading/i);
        expect(check.retryAfterSec).toBe(10);
        expect(check.note).toBe(
          'The source is still loading (see error); the operations are valid, nothing was saved.',
        );
      }
      for (const check of await checks(false)) {
        expect(check.error).toMatch(/still loading/i);
        expect(check.note).toBe(
          'The source is still loading (see error); the change is saved. Check again with get_data in 10 seconds.',
        );
        expect(check.note).not.toMatch(/limit/);
      }
    } finally {
      finish();
      scopes.mockRestore();
      loads.mockRestore();
    }
  });

  it('bounds filter ids and values of the view tools and echoes the view on preview_data and render_snapshot', async () => {
    const agent = await ownClient('view-echo@example.com');
    const { dashboardId } = JSON.parse(
      text(await agent.callTool({ name: 'create_dashboard', arguments: { title: 'Echo' } })),
    );
    const applied = await agent.callTool({
      name: 'apply_operations',
      arguments: {
        dashboardId,
        operations: [
          {
            op: 'addParameter',
            parameter: {
              id: 'region',
              label: 'Region',
              type: 'select',
              options: [
                { value: 'eu', label: 'EU' },
                { value: 'us', label: 'US' },
              ],
              all: 'All regions',
              default: null,
            },
          },
          {
            op: 'addDataset',
            dataset: {
              id: 'sales',
              name: 'Sales',
              source: {
                kind: 'inline',
                rows: [
                  { region: 'eu', v: 1 },
                  { region: 'us', v: 2 },
                ],
              },
              transforms: [{ type: 'filter', expr: '$param.region == null || region == $param.region' }],
            },
          },
          { op: 'addWidget', widget: { id: 'w', type: 'table', datasetId: 'sales', config: {} } },
        ],
      },
    });
    expect(applied.isError).toBeFalsy();
    // Validation may answer as a tool error or as a protocol error; both refuse the call.
    const refused = async (name: string, args: Record<string, unknown>) => {
      try {
        const res = await agent.callTool({ name, arguments: args });
        return res.isError ? text(res) : null;
      } catch (error) {
        return String(error);
      }
    };
    const source = { kind: 'inline', rows: [{ a: 1 }] };
    for (const [name, base] of [
      ['get_data', { dashboardId, datasetId: 'sales' }],
      ['preview_data', { dashboardId, source }],
    ] as const) {
      expect(await refused(name, { ...base, parameters: { region: 'x'.repeat(201) } }), name).toMatch(/200/);
      expect(await refused(name, { ...base, parameters: { ['k'.repeat(41)]: 'eu' } }), name).toMatch(
        /at most 40 characters/,
      );
    }

    const preview = JSON.parse(
      text(
        await agent.callTool({
          name: 'preview_data',
          arguments: { dashboardId, source, parameters: { region: 'eu' } },
        }),
      ),
    );
    expect(preview.parameters).toEqual({ region: 'eu' });
    expect(preview.viewUrl).toBe(`${deps.config.publicUrl}/d/${dashboardId}?p.region=eu`);
    const bare = JSON.parse(
      text(
        await agent.callTool({
          name: 'preview_data',
          arguments: { source: { kind: 'inline', rows: [{ a: 1 }] } },
        }),
      ),
    );
    expect(bare.parameters).toBeUndefined();
    expect(bare.viewUrl).toBeUndefined();
    expect(bare.note).toBeUndefined();

    const shot = text(
      await agent.callTool({
        name: 'render_snapshot',
        arguments: { dashboardId, parameters: { region: 'eu' } },
      }),
    );
    expect(shot).toContain('Filters: ');
    expect(shot).toContain(`Link: ${deps.config.publicUrl}/d/${dashboardId}?p.region=eu`);
    expect(shot).not.toContain('Unknown filter ids');

    const note = 'Unknown filter ids ignored: regoin';
    const typo = { regoin: 'eu' };
    const got = JSON.parse(
      text(
        await agent.callTool({
          name: 'get_data',
          arguments: { dashboardId, datasetId: 'sales', parameters: typo },
        }),
      ),
    );
    expect(got.note).toBe(note);
    // The misspelt id is ignored: the view stays at the default (All).
    expect(got.parameters).toEqual({ region: '*' });
    const suggested = JSON.parse(
      text(
        await agent.callTool({
          name: 'suggest_widgets',
          arguments: { dashboardId, datasetId: 'sales', parameters: typo },
        }),
      ),
    );
    expect(suggested.note).toBe(note);
    const previewTypo = JSON.parse(
      text(
        await agent.callTool({ name: 'preview_data', arguments: { dashboardId, source, parameters: typo } }),
      ),
    );
    expect(previewTypo.note).toBe(note);
    const shotTypo = text(
      await agent.callTool({ name: 'render_snapshot', arguments: { dashboardId, parameters: typo } }),
    );
    expect(shotTypo.split('\n')).toContain(note);
  });

  it('says that filter values need a dashboard in a bare preview', async () => {
    const agent = await ownClient('bare-preview@example.com');
    const answer = JSON.parse(
      text(
        await agent.callTool({
          name: 'preview_data',
          arguments: { source: { kind: 'inline', rows: [{ a: 1 }] }, parameters: { region: 'eu' } },
        }),
      ),
    );
    expect(answer.note).toMatch(/need dashboardId/);
    expect(answer.note).not.toContain('Unknown filter ids');
  });

  it('answers a busy data check after the save without telling the agent to retry the saved batch', async () => {
    const agent = await ownClient('busy-check@example.com');
    const { dashboardId } = JSON.parse(
      text(await agent.callTool({ name: 'create_dashboard', arguments: { title: 'B' } })),
    );
    const operations = [
      { op: 'addDataset', dataset: { id: 'x', name: 'X', source: { kind: 'inline', rows: [{ a: 1 }] } } },
    ];
    const busy = vi.spyOn(deps.data, 'loadSource').mockRejectedValue(new BusyError(undefined, 3));
    let answer: Awaited<ReturnType<typeof agent.callTool>>;
    let dry: Awaited<ReturnType<typeof agent.callTool>>;
    try {
      dry = await agent.callTool({
        name: 'apply_operations',
        arguments: { dashboardId, operations, dryRun: true },
      });
      answer = await agent.callTool({ name: 'apply_operations', arguments: { dashboardId, operations } });
    } finally {
      busy.mockRestore();
    }
    expect(JSON.parse(text(dry)).dataChecks[0].error).toMatch(/not checked; .*nothing was saved/);
    // A retry would add the dataset a second time: the answer has to say the batch is in.
    expect(answer.isError).toBeFalsy();
    const result = JSON.parse(text(answer));
    expect(result.version).toBe(2);
    expect(result.dataChecks).toEqual([
      { datasetId: 'x', error: 'The server is busy, so this dataset was not checked; the change is saved.' },
    ]);
    const stored = await deps.store.readMeta(dashboardId);
    expect(stored!.version).toBe(2);
  });

  it('lists the tools and the reference', async () => {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    expect(names).toEqual(
      expect.arrayContaining([
        'create_dashboard',
        'apply_operations',
        'preview_data',
        'render_snapshot',
        'upload_data',
        'restore_version',
      ]),
    );
    // A client may repeat a call to an idempotent tool after a dropped connection. Repeating any other write would add
    // a second dashboard, version or file.
    const idempotent = tools.filter((t) => t.annotations?.idempotentHint).map((t) => t.name);
    expect(idempotent).toEqual(['set_visibility']);
    const ref = await client.callTool({ name: 'get_reference', arguments: {} });
    expect(text(ref)).toContain('timeBucket');
    expect(text(ref)).toContain('Sound cues');
    expect(text(ref)).toContain('sparingly');
  });

  it('suggests derived datasets for saved data and explains the copies of a preview', async () => {
    const agent = await connectAgent('derived-suggest@example.com');
    extraClients.push(agent);
    const text = (r: { content?: unknown }) =>
      (r.content as { type: string; text?: string }[]).find((c) => c.type === 'text')!.text!;
    const call = async (name: string, args: Record<string, unknown>) =>
      JSON.parse(text(await agent.callTool({ name, arguments: args })));
    const { dashboardId } = await call('create_dashboard', { title: 'S' });
    const rows = Array.from({ length: 30 }, (_, i) => ({
      region: ['EU', 'US', 'Asia'][i % 3],
      revenue: 100 + i,
    }));
    await call('apply_operations', {
      dashboardId,
      operations: [
        { op: 'addDataset', dataset: { id: 'sales', name: 'Sales', source: { kind: 'inline', rows } } },
      ],
    });
    const suggested = await call('suggest_widgets', { dashboardId, datasetId: 'sales' });
    const added = suggested.suggestions
      .flatMap((s: { ops: { op: string; dataset?: unknown }[] }) => s.ops)
      .filter((o: { op: string }) => o.op === 'addDataset')
      .map((o: { dataset: { source: unknown; transforms: unknown[] } }) => o.dataset);
    expect(added.length).toBeGreaterThan(0);
    for (const d of added) expect(d.source).toEqual({ kind: 'dataset', id: 'sales' });
    const preview = await call('preview_data', { source: { kind: 'inline', rows } });
    expect(preview.suggestionsNote).toMatch(/suggest_widgets/);
    const reference = text(await agent.callTool({ name: 'get_reference', arguments: {} }));
    expect(reference).toContain('## Combining datasets');
    expect(reference).toContain('- col_sum(x, by?): ');
    expect(reference).toContain('Chains are at most 4 deep; a dataset reads at most 8 others');
    expect(reference).toContain('Source dataset "<id>" failed');
  });

  it('keeps the instructions and tool descriptions short enough for clients to show whole', async () => {
    // Claude Code and claude.ai cut the instructions at 4,096 characters without an error, so the model never sees
    // the end. The limits leave a reserve; put details into get_reference instead of raising them.
    const instructions = client.getInstructions() ?? '';
    expect(instructions).toContain('Patchbay builds live data dashboards');
    expect(instructions.length).toBeLessThanOrEqual(3600);

    const { tools } = await client.listTools();
    expect(tools.length).toBeGreaterThan(0);
    for (const tool of tools) expect((tool.description ?? '').length, tool.name).toBeLessThanOrEqual(1800);
  });

  it('keeps tools/list compact', async () => {
    const list = await client.listTools();
    // Every client pays for this on every connection. It was 55.7 KB before shared subschemas were emitted once;
    // raise the budget only for a deliberate addition (33,000 -> 33,500: the reorderWidget op; -> 33,600: get_data
    // `from`, an optional KPI/gauge field and timeBucket `dropPartial`, the last advertised twice with the transforms;
    // -> 33,800: scatter `xMin`/`xMax` and the demo.sales `live` parameter; -> 35,700: colour and formatting
    // (proposal 0007): the shared Color and Bands definitions, colour maps, reference lines, KPI bands, table
    // column objects and rules, setMeta `colors`; their descriptions live in get_reference instead; -> 37,300: the
    // map widget (proposal 0006), one more branch of the widget union with its shared fields and its colour map,
    // descriptions cut to a few words; -> 38,500: the clock and search widgets (proposal 0009), two more branches of
    // the widget union, without field descriptions; -> 39,300: the feed source and the table's column `link` and
    // `style`; -> 39,400: the http source's description mentions http:// and private hosts (ALLOW_PRIVATE_HOSTS); -> 42,200: the join and union steps (proposal 0005),
    // two more branches of the step union, advertised again wherever steps are accepted; -> 42,700: the dataset source (proposal 0005), one more branch of the
    // source union, advertised wherever a source is accepted; -> 42,800: preview_data says which drafts need
    // dashboardId; -> 44,000: the status widget joins WidgetSchema, one more branch of the widget union, its field
    // descriptions in get_reference instead; -> 44,300: the http source's method and body (POST queries), the body
    // advertised as any JSON value, and upload_data's optional `path` for JSON files; -> 47,400: the filter
    // operations (proposal 0010), addParameter with the parameter union and three small branches, descriptions in
    // get_reference; -> 47,800: parameters on get_data, render_snapshot, suggest_widgets and preview_data (filter
    // values of a view), descriptions in get_reference; -> 48,500: crossFilter on chart, table and map configs
    // (proposal 0010, phase 2), descriptions in get_reference; -> 48,800: a select's optionsFrom (choices from a dataset
    // column), descriptions in get_reference; -> 48,800 (measured 48,602 -> 48,726, the budget already covered it): length limits
    // on filter ids and values in the four view tools (they matched REST's preview limits)).
    expect(JSON.stringify(list).length).toBeLessThanOrEqual(48_800);

    const ops = list.tools.find((t) => t.name === 'apply_operations')!.inputSchema as any;
    expect(Object.keys(ops.$defs)).toEqual(
      expect.arrayContaining(['Widget', 'Transform', 'Source', 'Color', 'Bands']),
    );
    const json = JSON.stringify(ops);
    // The widget union (one branch per widget type) must appear once, not once per op that takes a widget.
    expect(json.split('"const":"gauge"').length - 1).toBeLessThanOrEqual(37_300);
    // References carry a type, for clients that read `type` and never resolve `$ref`.
    expect(json).toContain('{"$ref":"#/$defs/Widget","type":"object"}');
    expect(JSON.stringify(ops.$defs.Source)).toContain('"enum":["weather.forecast"');

    const create = list.tools.find((t) => t.name === 'create_dashboard')!.inputSchema as any;
    expect(create.properties.template.enum).toEqual(expect.arrayContaining(['blank', 'weather']));
  });

  it('validates a realistic batch through the compact schema, as strictly as before', async () => {
    const id = JSON.parse(
      text(await client.callTool({ name: 'create_dashboard', arguments: { title: 'Schema check' } })),
    ).dashboardId;
    const operations = [
      { op: 'setMeta', description: 'Quakes this week' },
      {
        op: 'addDataset',
        dataset: {
          id: 'daily',
          name: 'Daily quakes',
          source: { kind: 'connector', connector: 'earthquakes', params: { period: 'week' } },
          transforms: [
            { type: 'filter', expr: 'magnitude >= 2' },
            { type: 'derive', as: 'strong', expr: 'magnitude >= 4' },
            { type: 'timeBucket', field: 'time', unit: 'day', as: 'day' },
            {
              type: 'aggregate',
              groupBy: ['day', 'region'],
              metrics: [
                { op: 'count', as: 'quakes' },
                { op: 'max', field: 'magnitude', as: 'max_mag' },
              ],
            },
            { type: 'sort', by: [{ field: 'day', dir: 'asc' }] },
          ],
          refreshSec: 300,
        },
      },
      {
        op: 'addWidget',
        widget: {
          id: 'per-day',
          type: 'chart',
          title: 'Quakes per day',
          datasetId: 'daily',
          config: { kind: 'line', x: 'day', y: ['quakes'], series: 'region', format: { style: 'compact' } },
        },
        position: { w: 8, h: 4 },
      },
      {
        op: 'addWidget',
        widget: {
          id: 'strongest',
          type: 'kpi',
          datasetId: 'daily',
          config: { field: 'max_mag', agg: 'max', format: { decimals: 1 } },
          sound: { trigger: { kind: 'condition', expr: 'max_mag >= 6' }, sound: 'alert' },
        },
      },
      { op: 'addStep', datasetId: 'daily', step: { type: 'limit', n: 500, from: 'end' } },
      {
        op: 'replaceWidget',
        widget: { id: 'strongest', type: 'gauge', datasetId: 'daily', config: { field: 'max_mag', max: 10 } },
      },
      { op: 'moveWidget', id: 'per-day', x: 0, y: 0 },
      // count needs no column: it counts rows.
      { op: 'addWidget', widget: { id: 'days', type: 'kpi', datasetId: 'daily', config: { agg: 'count' } } },
    ];

    // The advertised schema is self-contained and accepts what the server accepts.
    const { tools } = await client.listTools();
    const advertised = fromJsonSchema(
      tools.find((t) => t.name === 'apply_operations')!.inputSchema as JsonSchemaType,
    );
    const ok = await advertised['~standard'].validate({ dashboardId: id, operations });
    expect(ok.issues).toBeUndefined();

    const applied = await client.callTool({
      name: 'apply_operations',
      arguments: { dashboardId: id, operations },
    });
    expect(applied.isError).toBeFalsy();
    const result = JSON.parse(text(applied));
    expect(result.changes).toHaveLength(operations.length);
    // Sound cues are spelled out, so the agent need not fetch the document to check them.
    expect(result.changes[3]).toContain('sound cue: "alert" when `max_mag >= 6` becomes true');
    expect(result.changes[5]).toContain('its sound cue was removed');
    expect(result.dataChecks[0]).toMatchObject({ datasetId: 'daily' });
    expect(result.dataChecks[0].error).toBeUndefined();
    expect(result.dataChecks[0].rowCount).toBeGreaterThan(0);

    // Strict objects still reject unknown keys, on the server and in the advertised schema.
    const typo = [
      {
        op: 'addWidget',
        widget: {
          id: 'typo',
          type: 'chart',
          datasetId: 'daily',
          config: { kind: 'bar', x: 'day', y: ['quakes'], colour: 'red' },
        },
      },
    ];
    const rejected = await client.callTool({
      name: 'apply_operations',
      arguments: { dashboardId: id, operations: typo },
    });
    expect(rejected.isError).toBe(true);
    expect(text(rejected)).toContain('colour');
    expect(
      (await advertised['~standard'].validate({ dashboardId: id, operations: typo })).issues,
    ).toBeDefined();
    const doc = JSON.parse(
      text(await client.callTool({ name: 'get_dashboard', arguments: { dashboardId: id } })),
    );
    expect(doc.doc.widgets.map((w: { id: string }) => w.id)).not.toContain('typo');
  });

  it('warns about low-contrast hex, clashing colour maps and truncated bars, through the advertised schema', async () => {
    const id = JSON.parse(
      text(await client.callTool({ name: 'create_dashboard', arguments: { title: 'Colours' } })),
    ).dashboardId;
    const rows = [
      { station: 'a', temp: 12, status: 'ok' },
      { station: 'b', temp: 18, status: 'late' },
    ];
    const operations = [
      { op: 'addDataset', dataset: { id: 'st', name: 'Stations', source: { kind: 'inline', rows } } },
      {
        op: 'addWidget',
        widget: {
          id: 'temps',
          type: 'chart',
          datasetId: 'st',
          config: {
            kind: 'bar',
            x: 'station',
            y: ['temp'],
            yMin: 10,
            colors: { a: 'accent-1', b: 'accent-1' },
            referenceLines: [{ stat: 'avg', label: 'Network average', color: '#f4f4f0' }],
          },
        },
      },
      {
        op: 'addWidget',
        widget: {
          id: 'list',
          type: 'table',
          datasetId: 'st',
          config: {
            columns: [{ field: 'station', label: 'Station' }, 'temp'],
            rules: [{ when: 'status == "late"', color: 'negative', label: 'late' }],
          },
        },
      },
      {
        op: 'addWidget',
        widget: {
          id: 'now',
          type: 'kpi',
          datasetId: 'st',
          config: { field: 'temp', goodWhen: 'neutral', bands: [{ upTo: 15, color: 'warning' }] },
        },
      },
      { op: 'setMeta', colors: { a: 'positive' } },
    ];
    const { tools } = await client.listTools();
    const advertised = fromJsonSchema(
      tools.find((t) => t.name === 'apply_operations')!.inputSchema as JsonSchemaType,
    );
    expect((await advertised['~standard'].validate({ dashboardId: id, operations })).issues).toBeUndefined();
    const res = await client.callTool({
      name: 'apply_operations',
      arguments: { dashboardId: id, operations },
    });
    expect(res.isError).toBeFalsy();
    const { warnings, changes } = JSON.parse(text(res));
    expect(changes).toContain('Set dashboard colours for 1 entities');
    expect(warnings).toEqual([
      expect.stringMatching(/^Widget "temps": reference line 1 #f4f4f0 has 1\.\d:1 contrast in light/),
      expect.stringMatching(/^Widget "temps": "a", "b" get the same colour/),
      expect.stringMatching(/^Widget "temps": bars should start at zero.*reference line/),
    ]);

    // Only what a batch touches is checked, so the old choices do not nag on every later call.
    const later = await client.callTool({
      name: 'apply_operations',
      arguments: {
        dashboardId: id,
        operations: [{ op: 'updateWidget', id: 'list', set: { title: 'Late' } }],
      },
    });
    expect(JSON.parse(text(later)).warnings).toBeUndefined();

    // Invalid formatting still fails the batch.
    const bad = await client.callTool({
      name: 'apply_operations',
      arguments: {
        dashboardId: id,
        operations: [{ op: 'updateWidget', id: 'temps', set: { config: { kind: 'pie' } } }],
      },
    });
    expect(bad.isError).toBe(true);
    expect(text(bad)).toContain('no value axis');

    const reference = text(await client.callTool({ name: 'get_reference', arguments: {} }));
    expect(reference).toContain('## Colours');
    expect(reference).toContain('referenceLines');
  });

  it('rejects datasets from unknown connectors', async () => {
    const id = JSON.parse(
      text(await client.callTool({ name: 'create_dashboard', arguments: { title: 'Connectors' } })),
    ).dashboardId;
    const dataset = {
      id: 'feed',
      name: 'Feed',
      source: { kind: 'connector', connector: 'no.such', params: {} },
    };
    for (const dryRun of [true, false]) {
      const res = await client.callTool({
        name: 'apply_operations',
        arguments: { dashboardId: id, dryRun, operations: [{ op: 'addDataset', dataset }] },
      });
      expect(res.isError).toBe(true);
      expect(text(res)).toContain('Operation 1: Unknown connector "no.such"');
    }
    const doc = JSON.parse(
      text(await client.callTool({ name: 'get_dashboard', arguments: { dashboardId: id } })),
    );
    expect(doc.doc.datasets).toEqual([]);
  });

  it('accepts only real template ids', async () => {
    const bad = await client.callTool({
      name: 'create_dashboard',
      arguments: { title: 'Nope', template: 'no-such-template' },
    });
    expect(bad.isError).toBe(true);
    expect(text(bad)).toContain('template');
    const good = JSON.parse(
      text(
        await client.callTool({ name: 'create_dashboard', arguments: { title: 'Wx', template: 'weather' } }),
      ),
    );
    expect(good.doc.datasets.length).toBeGreaterThan(0);
  });

  it('builds a dashboard end to end and renders it', async () => {
    const created = JSON.parse(
      text(await client.callTool({ name: 'create_dashboard', arguments: { title: 'Agent built' } })),
    );
    const id = created.dashboardId;

    const preview = JSON.parse(
      text(
        await client.callTool({
          name: 'preview_data',
          arguments: { source: { kind: 'connector', connector: 'earthquakes', params: { period: 'week' } } },
        }),
      ),
    );
    expect(preview.columns.map((c: { name: string }) => c.name)).toContain('magnitude');
    expect(preview.suggestions.length).toBeGreaterThan(0);

    const applied = await client.callTool({
      name: 'apply_operations',
      arguments: {
        dashboardId: id,
        operations: [
          {
            op: 'addDataset',
            dataset: {
              id: 'quakes',
              name: 'Quakes',
              source: { kind: 'connector', connector: 'earthquakes', params: { period: 'week' } },
            },
          },
          {
            op: 'addWidget',
            widget: {
              id: 'strongest',
              type: 'kpi',
              title: 'Strongest',
              datasetId: 'quakes',
              config: { field: 'magnitude', agg: 'max' },
            },
          },
          {
            op: 'addWidget',
            widget: {
              id: 'by-region',
              type: 'chart',
              title: 'By region',
              datasetId: 'quakes',
              config: { kind: 'bar', x: 'region', y: ['magnitude'] },
            },
          },
        ],
      },
    });
    const result = JSON.parse(text(applied));
    expect(result.version).toBe(2);
    // The total and the sample are separate fields, so neither reads as the other.
    const check = result.dataChecks[0];
    expect(check).not.toHaveProperty('rows');
    expect(check.sampleRows).toHaveLength(3);
    expect(check.sampleRows[0]).toHaveProperty('magnitude');
    expect(check.rowCount).toBeGreaterThan(check.sampleRows.length);

    const snap = await client.callTool({ name: 'render_snapshot', arguments: { dashboardId: id } });
    const image = (snap.content as { type: string; data?: string }[]).find((c) => c.type === 'image')!;
    expect(Buffer.from(image.data!, 'base64').subarray(1, 4).toString()).toBe('PNG');

    const versions = JSON.parse(
      text(await client.callTool({ name: 'list_versions', arguments: { dashboardId: id } })),
    );
    expect(versions[0].actor).toMatchObject({ kind: 'mcp', label: 'Personal token (MCP)' });
  });

  it('reads the newest rows of a time series with get_data from: "end"', async () => {
    const id = JSON.parse(
      text(await client.callTool({ name: 'create_dashboard', arguments: { title: 'Series' } })),
    ).dashboardId;
    const rows = Array.from({ length: 10 }, (_, i) => ({ t: Date.UTC(2026, 0, i + 1), v: i }));
    await client.callTool({
      name: 'apply_operations',
      arguments: {
        dashboardId: id,
        operations: [{ op: 'addDataset', dataset: { id: 's', name: 'S', source: { kind: 'inline', rows } } }],
      },
    });
    const read = async (extra: Record<string, unknown>) =>
      JSON.parse(
        text(
          await client.callTool({
            name: 'get_data',
            arguments: { dashboardId: id, datasetId: 's', limit: 3, ...extra },
          }),
        ),
      );
    const start = await read({});
    expect(start.from).toBe('start');
    expect(start.rows.map((r: { v: number }) => r.v)).toEqual([0, 1, 2]);
    const end = await read({ from: 'end' });
    expect(end.rowCount).toBe(10);
    expect(end.rows.map((r: { v: number }) => r.v)).toEqual([7, 8, 9]);
  });

  it('keeps get_data answers small when every row repeats long column names', async () => {
    const id = JSON.parse(
      text(await client.callTool({ name: 'create_dashboard', arguments: { title: 'Wide' } })),
    ).dashboardId;
    const names = Array.from({ length: 20 }, (_, i) => `${i}_${'n'.repeat(58)}`);
    const csv = `${names.join(',')}\n${`${names.map((_, i) => i).join(',')}\n`.repeat(2_000)}`;
    const uploaded = JSON.parse(
      text(
        await client.callTool({
          name: 'upload_data',
          arguments: { dashboardId: id, name: 'wide.csv', format: 'csv', content: csv },
        }),
      ),
    );
    await client.callTool({
      name: 'apply_operations',
      arguments: { dashboardId: id, operations: [uploaded.addDatasetOp] },
    });
    const answer = text(
      await client.callTool({
        name: 'get_data',
        arguments: { dashboardId: id, datasetId: uploaded.addDatasetOp.dataset.id, limit: 500 },
      }),
    );
    // 500 such rows are about 1.4 MB; the answer stops at what fits and says why.
    expect(answer.length).toBeLessThan(400_000);
    const read = JSON.parse(answer);
    expect(read.rowCount).toBe(2_000);
    expect(read.rows.length).toBeGreaterThan(50);
    expect(read.rows.length).toBeLessThan(500);
    expect(read.note).toMatch(/select fewer columns/);
  });

  it('uploads JSON at a path over MCP, and previews a column-shaped upload as rows', async () => {
    const agent = await ownClient('json-paths@example.com');
    const id = JSON.parse(
      text(await agent.callTool({ name: 'create_dashboard', arguments: { title: 'Paths' } })),
    ).dashboardId;
    const METRICS = {
      timestamps: ['2026-11-01T00:00:00Z', '2026-11-01T01:00:00Z', '2026-11-01T02:00:00Z'],
      values: [12.5, null, 14],
      status: ['ok', 'warn', 'ok'],
    };
    const nested = JSON.stringify({
      meta: { source: 'probe' },
      data: {
        items: [
          { city: 'Oslo', n: 1 },
          { city: 'Rome', n: 2 },
        ],
      },
      metrics: METRICS,
    });
    const upload = (name: string, content: string, path?: string) =>
      agent.callTool({
        name: 'upload_data',
        arguments: { dashboardId: id, name, format: 'json', content, ...(path ? { path } : {}) },
      });

    const items = JSON.parse(text(await upload('nested.json', nested, 'data.items')));
    expect(items.file).toMatchObject({ rows: 2, columns: 2 });
    expect(items.sample.map((r: { city: string }) => r.city)).toEqual(['Oslo', 'Rome']);
    const missing = await upload('nested.json', nested, 'data.rows');
    expect(missing.isError).toBe(true);
    expect(text(missing)).toContain('Path "data.rows" not found in the file (stopped at "rows")');

    const columns = JSON.parse(text(await upload('metrics.json', JSON.stringify(METRICS))));
    expect(columns.file).toMatchObject({ rows: 3, columns: 3 });
    const preview = JSON.parse(
      text(
        await agent.callTool({
          name: 'preview_data',
          arguments: { dashboardId: id, source: { kind: 'upload', fileId: columns.file.id } },
        }),
      ),
    );
    expect(preview.columns).toEqual([
      { name: 'timestamps', type: 'time' },
      { name: 'values', type: 'number' },
      { name: 'status', type: 'string' },
    ]);
    expect(preview.rowCount).toBe(3);
  });

  it('grows accumulate history without viewers only when the data is requested, and says so', async () => {
    // Own user: the clock jump below would otherwise skew the shared client's rate-limit bucket.
    const agent = await ownClient('iss-watcher@example.com');
    const id = JSON.parse(
      text(await agent.callTool({ name: 'create_dashboard', arguments: { title: 'ISS track' } })),
    ).dashboardId;
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const applied = JSON.parse(
        text(
          await agent.callTool({
            name: 'apply_operations',
            arguments: {
              dashboardId: id,
              operations: [
                {
                  op: 'addDataset',
                  dataset: {
                    id: 'iss',
                    name: 'ISS',
                    source: { kind: 'connector', connector: 'iss.position', params: {} },
                    refreshSec: 5,
                    accumulate: 100,
                  },
                },
              ],
            },
          }),
        ),
      );
      // The data check itself loaded the first reading.
      expect(applied.dataChecks[0]).toMatchObject({ rowCount: 1, note: expect.stringContaining('memory') });
      const rows = async () => {
        const r = JSON.parse(
          text(await agent.callTool({ name: 'get_data', arguments: { dashboardId: id, datasetId: 'iss' } })),
        );
        expect(r.watchers).toBe(0);
        expect(r.note).toContain('only when the data is requested');
        return r.rowCount as number;
      };
      // Nobody watches, so no refresh loop runs; a request within the connector's 5 s adds nothing.
      expect(await rows()).toBeLessThanOrEqual(37_300);
      vi.setSystemTime(Date.now() + 60_000);
      // A minute later there is exactly one new reading, from this request, not twelve from refreshSec: 5.
      expect(await rows()).toBe(2);
      expect(await rows()).toBe(2);
      expect(deps.hub.watchers(id)).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('drops partial edge buckets of a rolling window on request', async () => {
    // Hourly readings for 7 days from 14:00: per day that is 8 buckets, the first and last only partly covered.
    const start = Date.UTC(2026, 0, 1, 14);
    const rows = Array.from({ length: 7 * 24 }, (_, i) => ({ time: start + i * 3_600_000, v: 1 }));
    const perDay = async (bucket: Record<string, unknown>) =>
      JSON.parse(
        text(
          await client.callTool({
            name: 'preview_data',
            arguments: {
              source: { kind: 'inline', rows },
              transforms: [
                { type: 'timeBucket', field: 'time', unit: 'day', ...bucket },
                {
                  type: 'aggregate',
                  groupBy: ['time'],
                  metrics: [{ op: 'sum', field: 'v', as: 'readings' }],
                },
              ],
            },
          }),
        ),
      ).rows.map((r: { readings: number }) => r.readings);
    expect(await perDay({})).toEqual([10, 24, 24, 24, 24, 24, 24, 14]);
    expect(await perDay({ dropPartial: true })).toEqual([24, 24, 24, 24, 24, 24]);
  });

  it('reads feeds offline, raises their refresh, warns about tokens and builds a start page', async () => {
    const agent = await ownClient('start-page@example.com');
    const id = JSON.parse(
      text(await agent.callTool({ name: 'create_dashboard', arguments: { title: 'Start page' } })),
    ).dashboardId;
    const res = JSON.parse(
      text(
        await agent.callTool({
          name: 'apply_operations',
          arguments: {
            dashboardId: id,
            operations: [
              {
                op: 'addDataset',
                dataset: {
                  id: 'news',
                  name: 'News',
                  source: { kind: 'feed', url: 'https://news.example.com/rss?token=abc', limit: 5 },
                  refreshSec: 60,
                },
              },
              {
                op: 'addWidget',
                widget: {
                  id: 'headlines',
                  type: 'table',
                  title: 'Headlines',
                  datasetId: 'news',
                  config: {
                    style: 'list',
                    columns: [{ field: 'title', link: 'link' }, 'source', 'published'],
                  },
                  sound: { trigger: { kind: 'newRows', key: 'id' }, sound: 'ding' },
                },
              },
              {
                op: 'addWidget',
                widget: { id: 'time', type: 'clock', config: { timeZone: 'Europe/Bratislava' } },
              },
              { op: 'addWidget', widget: { id: 'find', type: 'search', config: {} } },
            ],
          },
        }),
      ),
    );
    expect(res.changes).toContain(
      'Raised refreshSec of dataset "News" from 60 s to 300 s, the minimum for feeds',
    );
    expect(res.warnings).toEqual([expect.stringMatching(/feed URL has "token".*Feeds take no secrets/)]);
    const data = JSON.parse(
      text(await agent.callTool({ name: 'get_data', arguments: { dashboardId: id, datasetId: 'news' } })),
    );
    expect(data.rowCount).toBe(5);
    expect(data.rows[0]).toMatchObject({ source: 'news.example.com (offline sample)' });
    expect(Object.keys(data.rows[0])).toEqual([
      'id',
      'title',
      'link',
      'published',
      'summary',
      'author',
      'source',
      'image',
    ]);
    const snap = await agent.callTool({ name: 'render_snapshot', arguments: { dashboardId: id } });
    expect(snap.isError).toBeFalsy();
  });

  it('names entities whose colours differ, until the suggested operation is applied', async () => {
    const agent = await ownClient('colour-note-agent@example.com');
    const { dashboardId } = JSON.parse(
      text(await agent.callTool({ name: 'create_dashboard', arguments: { title: 'C' } })),
    );
    const rowsOf = (countries: string[]) =>
      ['mon', 'tue'].flatMap((day) => countries.map((country, n) => ({ day, country, n: n + 1 })));
    const chart = (id: string) => ({
      op: 'addWidget',
      widget: {
        id,
        type: 'chart',
        datasetId: id,
        config: { kind: 'line', x: 'day', y: ['n'], series: 'country' },
      },
    });
    const apply = async (operations: unknown[]) =>
      JSON.parse(
        text(await agent.callTool({ name: 'apply_operations', arguments: { dashboardId, operations } })),
      );
    expect(
      (
        await apply([
          {
            op: 'addDataset',
            dataset: {
              id: 'a',
              name: 'A',
              source: { kind: 'inline', rows: rowsOf(['Germany', 'Poland', 'Slovakia']) },
            },
          },
          {
            op: 'addDataset',
            dataset: {
              id: 'b',
              name: 'B',
              source: { kind: 'inline', rows: rowsOf(['Poland', 'Slovakia']) },
            },
          },
          chart('a'),
          chart('b'),
        ])
      ).error,
    ).toBeUndefined();
    const snapshot = async (client: typeof agent, widgetId?: string) =>
      text(await client.callTool({ name: 'render_snapshot', arguments: { dashboardId, widgetId } }));

    const first = await snapshot(agent);
    expect(first).toContain('Colours differ between widgets: "Poland", "Slovakia"');
    expect(await snapshot(agent, 'a')).not.toContain('Colours differ');

    // Someone who may only view the dashboard gets no advice to change it.
    await agent.callTool({ name: 'set_visibility', arguments: { dashboardId, visibility: 'public' } });
    const viewer = await ownClient('colour-note-viewer@example.com');
    const seen = await snapshot(viewer);
    expect(seen).toContain('Rendered 2 widget(s).');
    expect(seen).not.toContain('Colours differ');

    // Nor does the owner's own token that may only read: it could not apply the operation.
    const reader = await ownClient('colour-note-agent@example.com', ['dashboards:read']);
    const read = await snapshot(reader);
    expect(read).toContain('Rendered 2 widget(s).');
    expect(read).not.toContain('Colours differ');

    const operation = JSON.parse(/Fix with apply_operations: (.+)$/m.exec(first)![1]!);
    expect((await apply([operation])).error).toBeUndefined();
    expect(await snapshot(agent)).not.toContain('Colours differ');
  });

  it('raises refreshSec below the connector minimum and says so', async () => {
    const agent = await ownClient('too-fast@example.com');
    const id = JSON.parse(
      text(await agent.callTool({ name: 'create_dashboard', arguments: { title: 'Too fast' } })),
    ).dashboardId;
    const apply = async (operations: unknown[], dryRun = false) =>
      JSON.parse(
        text(
          await agent.callTool({
            name: 'apply_operations',
            arguments: { dashboardId: id, operations, dryRun },
          }),
        ),
      );
    const quakes = {
      id: 'quakes',
      name: 'Quakes',
      source: { kind: 'connector', connector: 'earthquakes', params: {} },
      refreshSec: 5,
    };
    const raised =
      'Raised refreshSec of dataset "Quakes" from 5 s to 60 s, the minimum of the earthquakes connector';
    // The dry run answers exactly like the save.
    expect((await apply([{ op: 'addDataset', dataset: quakes }], true)).changes).toEqual([
      'Added dataset "Quakes"',
      raised,
    ]);
    expect((await apply([{ op: 'addDataset', dataset: quakes }])).changes).toContain(raised);
    const stored = async () =>
      JSON.parse(text(await agent.callTool({ name: 'get_dashboard', arguments: { dashboardId: id } }))).doc
        .datasets[0].refreshSec;
    expect(await stored()).toBe(60);
    expect(
      (await apply([{ op: 'updateDataset', id: 'quakes', set: { refreshSec: 30 } }])).changes[1],
    ).toContain('from 30 s to 60 s');
    expect(
      (await apply([{ op: 'updateDataset', id: 'quakes', set: { refreshSec: 0 } }])).changes,
    ).toHaveLength(1);
    expect(
      (await apply([{ op: 'updateDataset', id: 'quakes', set: { refreshSec: 600 } }])).changes,
    ).toHaveLength(1);

    // A document saved with a lower value keeps it through unrelated edits.
    const meta = (await deps.store.readMeta(id))!;
    const doc = (await deps.store.readDoc(id))!;
    await deps.store.writeDoc(
      meta,
      { ...doc, datasets: [{ ...doc.datasets[0]!, refreshSec: 5 }] },
      { kind: 'user', label: 'test' },
      ['Saved before the minimum went up'],
    );
    expect((await apply([{ op: 'setMeta', title: 'Renamed' }])).changes).toEqual([
      'Updated title/description',
    ]);
    expect(await stored()).toBe(5);
  });

  it('reports invalid operations without changing anything', async () => {
    const id = JSON.parse(
      text(await client.callTool({ name: 'create_dashboard', arguments: { title: 'Strict' } })),
    ).dashboardId;
    const bad = await client.callTool({
      name: 'apply_operations',
      arguments: { dashboardId: id, operations: [{ op: 'removeWidget', id: 'nope' }] },
    });
    expect(bad.isError).toBe(true);
    expect(text(bad)).toContain('Unknown widget "nope"');
  });

  it('cannot touch other people’s private dashboards', async () => {
    const other = await login('stranger@example.com');
    const id = (await call('/api/dashboards', { body: { visibility: 'private' }, cookie: other })).json
      .envelope.meta.id;
    const res = await client.callTool({ name: 'get_dashboard', arguments: { dashboardId: id } });
    expect(res.isError).toBe(true);
  });

  it('enforces scopes', async () => {
    const cookie = await login('reader@example.com');
    const pat = (await call('/api/tokens', { body: { name: 'ro', scopes: ['dashboards:read'] }, cookie }))
      .json.token;
    const ro = new Client({ name: 'ro', version: '1' });
    await ro.connect(
      new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${pat}` } },
        fetch: async (url, init) => app.request(String(url), init as RequestInit),
      }),
    );
    const res = await ro.callTool({ name: 'create_dashboard', arguments: { title: 'nope' } });
    expect(res.isError).toBe(true);
    expect(text(res)).toContain('dashboards:write');
    await ro.close();
  });
});

describe('SSRF protection', () => {
  it('classifies private addresses', () => {
    for (const ip of [
      '127.0.0.1',
      '10.1.2.3',
      '192.168.0.1',
      '172.20.0.1',
      '169.254.169.254',
      '::1',
      'fd00::1',
      '::ffff:127.0.0.1',
      '100.64.0.1',
    ]) {
      expect(isPrivateAddress(ip), ip).toBe(true);
    }
    for (const ip of [
      '::ffff:7f00:1',
      '::ffff:a9fe:a9fe',
      '::7f00:1',
      '64:ff9b::7f00:1',
      '2002:7f00:1::',
      '[::1]',
    ]) {
      expect(isPrivateAddress(ip), ip).toBe(true);
    }
    for (const ip of ['8.8.8.8', '1.1.1.1', '2606:4700::1111']) expect(isPrivateAddress(ip), ip).toBe(false);
  });

  it('refuses non-https and private targets', async () => {
    await expect(safeFetchJson('http://example.com/data.json')).rejects.toThrow(/https/);
    await expect(safeFetchJson('https://127.0.0.1/x')).rejects.toThrow(/private/);
    await expect(safeFetchJson('https://user:pw@example.com/x')).rejects.toThrow(/credentials/);
    await expect(safeFetchJson('https://[::ffff:127.0.0.1]/x')).rejects.toThrow(/private/);
  });
});

describe('hardening (security review regressions)', () => {
  it('enforces token scopes on the REST API and never grants admin to tokens', async () => {
    const admin = await login('admin@example.com');
    const ro = (
      await call('/api/tokens', { body: { name: 'ro', scopes: ['dashboards:read'] }, cookie: admin })
    ).json.token;
    const owner = await login('victim@example.com');
    const id = (await call('/api/dashboards', { body: { visibility: 'private' }, cookie: owner })).json
      .envelope.meta.id;
    const auth = { authorization: `Bearer ${ro}` };
    expect((await call(`/api/dashboards/${id}`, { headers: auth })).status).toBe(404);
    expect((await call(`/api/dashboards/${id}`, { method: 'DELETE', headers: auth })).status).toBe(403);
    expect((await call('/api/dashboards', { body: {}, headers: auth })).status).toBe(403);
  });

  it('disconnects live streams when a dashboard becomes private', async () => {
    const cookie = await login('streamer@example.com');
    const id = (
      await call('/api/dashboards', { body: { visibility: 'public', template: 'live-signal' }, cookie })
    ).json.envelope.meta.id;
    const res = await app.request(`${BASE}/api/dashboards/${id}/events`);
    const reader = res.body!.getReader();
    await reader.read(); // hello
    expect(deps.hub.watchers(id)).toBeLessThanOrEqual(37_300);
    await call(`/api/dashboards/${id}/settings`, {
      method: 'PATCH',
      body: { visibility: 'private' },
      cookie,
    });
    // The stream ends instead of continuing to deliver data.
    for (;;) {
      const { done } = await reader.read();
      if (done) break;
    }
    expect(deps.hub.watchers(id)).toBe(0);
  });

  it('leaves nothing running after a HEAD request to a live stream', async () => {
    const id = (await call('/api/dashboards', { body: { template: 'live-signal' } })).json.envelope.meta.id;
    // More than one address may hold open at once: a stream that never ends would also lock its viewers out.
    for (let i = 0; i < 31; i++) {
      const res = await app.request(`${BASE}/api/dashboards/${id}/events`, { method: 'HEAD' });
      expect(res.status).toBe(200);
      expect(res.body).toBeNull();
    }
    await vi.waitFor(() => expect(deps.hub.watchers(id)).toBe(0));
    expect(deps.hub.activeTimers()).toBe(0);
  });

  it('does not leak refresh loops when viewers come and go quickly', async () => {
    const id = (await call('/api/dashboards', { body: { template: 'live-signal' } })).json.envelope.meta.id;
    const sub = () => ({
      send: () => {},
      close: () => {},
      principal: { user: null, isAdmin: false, viaToken: false },
    });
    for (let i = 0; i < 20; i++) deps.hub.subscribe(id, sub())();
    await new Promise((r) => setTimeout(r, 50));
    expect(deps.hub.watchers(id)).toBe(0);
    expect(deps.hub.activeTimers()).toBe(0);
  });

  it('keeps uploaded files away from mere viewers', async () => {
    const cookie = await login('uploader@example.com');
    const id = (await call('/api/dashboards', { body: { visibility: 'public' }, cookie })).json.envelope.meta
      .id;
    await call(`/api/dashboards/${id}/files`, {
      body: { name: 'secret.csv', content: 'a,b\n1,2\n' },
      cookie,
    });
    expect((await call(`/api/dashboards/${id}/files`)).status).toBe(403);
    expect((await call(`/api/dashboards/${id}/files`, { cookie })).json).toHaveLength(1);
  });

  it('rejects oversized request bodies', async () => {
    const res = await call('/api/dashboards', { body: { title: 'x'.repeat(2 * 1024 * 1024) } });
    expect(res.status).toBe(413);
  });

  it('refuses DEV_LOGIN outside localhost', () => {
    expect(() => loadConfig({ DEV_LOGIN: '1', PUBLIC_URL: 'https://dash.example.com' })).toThrow(/DEV_LOGIN/);
    expect(() =>
      loadConfig({ DEV_LOGIN: '1', NODE_ENV: 'production', PUBLIC_URL: 'http://localhost:8787' }),
    ).toThrow(/DEV_LOGIN/);
  });
});
