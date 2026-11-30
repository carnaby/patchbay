import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import {
  getResolvedSecretValues,
  type HttpSecretBinding,
  isV2Sealed,
  Keyring,
  SecretBindingError,
  SecretNotFoundError,
  SecretsDisabledError,
  SecretUnreadableError,
  secretsKeyId,
  type SecretRow as VaultSecretRow,
} from '@carnaby/vault';
import { assertAadBound } from '@carnaby/vault/testing';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../config.ts';
import { type DB, openDatabase } from '../db.ts';
import { aadFor, SECRET_AAD_LABEL, SECRETS_KEY_ID_LABEL, Secrets, unreadableSummary } from './secrets.ts';
import { Users } from './users.ts';

const key = () => randomBytes(32);
const b64 = (k: Buffer) => k.toString('base64');
const ring = (current: Buffer, previous: Buffer[] = []) =>
  new Keyring({ current, previous, keyIdLabel: SECRETS_KEY_ID_LABEL });

describe('sealing secret values', () => {
  it('never prints key material', () => {
    const k = key();
    const keyring = ring(k, [key()]);
    const config = loadConfig({ SECRETS: 'users', SECRETS_KEY: b64(k) });
    for (const shown of [
      inspect(keyring, { depth: 5 }),
      inspect(config, { depth: 5 }),
      JSON.stringify(config),
    ]) {
      expect(shown).not.toContain(b64(k));
      expect(shown).not.toContain(k.toString('hex'));
    }
    expect(keyring.currentKeyId).toBe(secretsKeyId(k, SECRETS_KEY_ID_LABEL));
    expect(keyring.currentKeyId).toMatch(/^[0-9a-f]{16}$/);
  });

  it('names keys exactly as before the switch to the vault package', () => {
    // Rows store the key id, so the label is part of the stored format: the same key must keep its id.
    const k = key();
    const before = createHash('sha256')
      .update('patchbay-secrets-key-id')
      .update(k)
      .digest('hex')
      .slice(0, 16);
    expect(loadConfig({ SECRETS: 'users', SECRETS_KEY: b64(k) }).secrets.keyring?.currentKeyId).toBe(before);
  });
});

describe('SECRETS configuration', () => {
  it('is off by default and needs no key then', () => {
    expect(loadConfig({}).secrets).toEqual({ mode: 'off', keyring: null });
    expect(loadConfig({ SECRETS: 'off' }).secrets.keyring).toBeNull();
  });

  it('refuses to start when secrets are on without a valid key, without echoing the key', () => {
    expect(() => loadConfig({ SECRETS: 'users' })).toThrow(/SECRETS=users needs SECRETS_KEY/);
    expect(() => loadConfig({ SECRETS: 'admins', SECRETS_KEY: ' ' })).toThrow(/SECRETS_KEY/);
    const bad = b64(randomBytes(16));
    let message = '';
    try {
      loadConfig({ SECRETS: 'users', SECRETS_KEY: bad });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/SECRETS_KEY must be 32 bytes/);
    expect(message).not.toContain(bad);
    // A malformed key is an error even while the feature is off: it is certainly not what the operator meant.
    expect(() => loadConfig({ SECRETS: 'off', SECRETS_KEY: bad })).toThrow(/SECRETS_KEY/);
    const badPrevious = b64(randomBytes(31));
    let previousMessage = '';
    try {
      loadConfig({ SECRETS: 'users', SECRETS_KEY: b64(key()), SECRETS_KEY_PREVIOUS: badPrevious });
    } catch (e) {
      previousMessage = (e as Error).message;
    }
    expect(previousMessage).toMatch(/SECRETS_KEY_PREVIOUS: entry 1/);
    expect(previousMessage).not.toContain(badPrevious);
    expect(() => loadConfig({ SECRETS: 'users', SECRETS_KEY_PREVIOUS: b64(key()) })).toThrow(
      /SECRETS=users needs SECRETS_KEY/,
    );
    expect(() => loadConfig({ SECRETS: 'off', SECRETS_KEY_PREVIOUS: b64(key()) })).toThrow(
      /SECRETS_KEY_PREVIOUS needs a current SECRETS_KEY/,
    );
    expect(() => loadConfig({ SECRETS: 'sometimes' })).toThrow();
    expect(loadConfig({ SECRETS: 'admins', SECRETS_KEY: b64(key()) }).secrets.mode).toBe('admins');
  });
});

describe('Secrets storage', () => {
  const setup = (keyring: Keyring | null) => {
    const db = openDatabase(':memory:');
    const users = new Users(db, new Set());
    const alice = users.upsert({ email: 'alice@example.com', name: 'Alice' });
    const bob = users.upsert({ email: 'bob@example.com', name: 'Bob' });
    return { db, alice, bob, secrets: new Secrets(db, keyring) };
  };
  const input = {
    name: 'Shop',
    origin: 'https://api.example.com',
    pathPrefix: '/v1/',
    placement: 'bearer' as const,
    paramName: null,
  };
  const use = { dashboardId: 'dash00000001', datasetId: 'orders' };
  const ORDERS = 'https://api.example.com/v1/orders';
  /** A stored value as the vault hands it out for a request to `url`: the only way one comes back. */
  const resolve = (secrets: Secrets, userId: string, id: string, url = ORDERS) =>
    secrets
      .resolverFor(userId)
      .resolveForHttp(id, url, use, {})
      .then((c) => c.value);
  const revision = async (secrets: Secrets, userId: string, id: string) =>
    (await secrets.storeFor(userId).get(id))?.revision;
  const raw = (db: DB, id: string) =>
    db.prepare('SELECT key_id, sealed, typeof(sealed) AS type FROM secrets WHERE id = ?').get(id) as {
      key_id: string;
      sealed: string;
      type: string;
    };

  it('stores only ciphertext and scopes everything by user', async () => {
    const { db, alice, bob, secrets } = setup(ring(key()));
    const info = secrets.create(alice.id, input, 'value-of-alice');
    expect(info.id).toMatch(/^sec_[A-Za-z0-9]{16}$/);
    expect(JSON.stringify(info)).not.toContain('value-of-alice');
    expect(raw(db, info.id).sealed).not.toContain('value-of-alice');
    expect(await resolve(secrets, alice.id, info.id)).toBe('value-of-alice');
    await expect(resolve(secrets, bob.id, info.id)).rejects.toBeInstanceOf(SecretNotFoundError);
    // Only for a target inside the binding.
    await expect(resolve(secrets, alice.id, info.id, 'https://api.example.com/admin')).rejects.toBeInstanceOf(
      SecretBindingError,
    );
    expect(secrets.info(bob.id, info.id)).toBeNull();
    expect(secrets.list(bob.id)).toEqual([]);
    expect(secrets.rename(bob.id, info.id, 'Mine')).toBeNull();
    expect(secrets.replaceValue(bob.id, info.id, 'value-of-bob')).toBeNull();
    expect(secrets.remove(bob.id, info.id)).toBe(false);
    expect(() => secrets.create(alice.id, { ...input, name: 'shop' }, 'x'.repeat(8))).toThrow(/already have/);
    expect(secrets.create(bob.id, input, 'value-of-bob').name).toBe('Shop');
  });

  it('stores v2 text', () => {
    const keyring = ring(key());
    const { db, alice, secrets } = setup(keyring);
    const info = secrets.create(alice.id, input, 'value-of-alice');
    const created = raw(db, info.id);
    expect(created.type).toBe('text');
    expect(typeof created.sealed).toBe('string');
    expect(isV2Sealed(created.sealed)).toBe(true);
    expect(created.key_id).toBe(keyring.currentKeyId);
    secrets.replaceValue(alice.id, info.id, 'second-value');
    const replaced = raw(db, info.id);
    expect(replaced.type).toBe('text');
    expect(isV2Sealed(replaced.sealed)).toBe(true);
    expect(replaced.sealed).not.toBe(created.sealed);
  });

  it('binds the ciphertext to its row', () => {
    const keyring = ring(key());
    const { db, alice, bob, secrets } = setup(keyring);
    const info = secrets.create(
      alice.id,
      { ...input, placement: 'query', paramName: 'api_key' },
      'value-a-123',
    );
    const stored = raw(db, info.id);
    const binding: HttpSecretBinding = {
      kind: 'http',
      origin: 'https://api.example.com',
      pathPrefix: '/v1/',
      placement: 'query',
      paramName: 'api_key',
    };
    const row: VaultSecretRow = {
      id: info.id,
      ref: info.id,
      owner: alice.id,
      revision: 1,
      binding,
      keyId: stored.key_id,
      sealed: stored.sealed,
    };
    // The layout is part of the stored format: changing the label or a field would make every stored value unreadable.
    expect(aadFor(row)).toBe(
      [
        SECRET_AAD_LABEL,
        info.id,
        alice.id,
        info.id,
        'http',
        'https://api.example.com',
        '/v1/',
        'query',
        'api_key',
        '',
        '',
        '',
      ].join('\n'),
    );
    expect(SECRET_AAD_LABEL).toBe('patchbay-secret-v1');
    // What the store sealed opens under exactly this AAD.
    expect(keyring.open(stored.key_id, stored.sealed, aadFor(row))).toBe('value-a-123');
    expect(() =>
      assertAadBound(keyring, 'value-a-123', aadFor(row), [
        aadFor({ ...row, id: 'sec_other' }),
        aadFor({ ...row, ref: 'sec_other' }),
        aadFor({ ...row, owner: bob.id }),
        aadFor({ ...row, binding: { ...binding, origin: 'https://evil.example' } }),
        aadFor({ ...row, binding: { ...binding, pathPrefix: '/' } }),
        aadFor({ ...row, binding: { ...binding, placement: 'header' } }),
        aadFor({ ...row, binding: { ...binding, paramName: 'other_key' } }),
      ]),
    ).not.toThrow();
  });

  it('bumps the revision on every value change, not on renames', async () => {
    const { alice, secrets } = setup(ring(key()));
    const info = secrets.create(alice.id, input, 'first-value');
    expect(await revision(secrets, alice.id, info.id)).toBe(1);
    secrets.rename(alice.id, info.id, 'Renamed');
    expect(await revision(secrets, alice.id, info.id)).toBe(1);
    secrets.replaceValue(alice.id, info.id, 'second-value');
    expect(await revision(secrets, alice.id, info.id)).toBe(2);
    expect(await resolve(secrets, alice.id, info.id)).toBe('second-value');
  });

  it('does not decrypt a sealed value moved to another row, user or binding', async () => {
    const { db, alice, bob, secrets } = setup(ring(key()));
    const a = secrets.create(alice.id, input, 'value-of-alice');
    const b = secrets.create(bob.id, input, 'value-of-bob');
    const sealedA = raw(db, a.id).sealed;
    const unreadable = (userId: string, id: string, url?: string) =>
      expect(resolve(secrets, userId, id, url)).rejects.toBeInstanceOf(SecretUnreadableError);
    // Someone with write access to the database but without the key copies Alice's value into Bob's row...
    db.prepare('UPDATE secrets SET sealed = ? WHERE id = ?').run(sealedA, b.id);
    await unreadable(bob.id, b.id);
    // ...or re-points Alice's own row at a host they control, or moves it to Bob. Each request targets the changed
    // binding, so it is the AAD that refuses, not the binding check.
    db.prepare("UPDATE secrets SET origin = 'https://evil.example' WHERE id = ?").run(a.id);
    await unreadable(alice.id, a.id, 'https://evil.example/v1/orders');
    db.prepare("UPDATE secrets SET origin = 'https://api.example.com', path_prefix = '/' WHERE id = ?").run(
      a.id,
    );
    await unreadable(alice.id, a.id);
    db.prepare(
      "UPDATE secrets SET path_prefix = '/v1/', placement = 'query', param_name = 'k' WHERE id = ?",
    ).run(a.id);
    await unreadable(alice.id, a.id);
    db.prepare(
      "UPDATE secrets SET placement = 'bearer', param_name = NULL, name = 'Moved', user_id = ? WHERE id = ?",
    ).run(bob.id, a.id);
    await unreadable(bob.id, a.id);
    db.prepare('UPDATE secrets SET user_id = ? WHERE id = ?').run(alice.id, a.id);
    expect(await resolve(secrets, alice.id, a.id)).toBe('value-of-alice');
  });

  it('rotates with rekeyRows', async () => {
    const keyA = key();
    const keyB = key();
    const { db, alice, secrets } = setup(ring(keyA));
    const a = secrets.create(alice.id, input, 'value-a-123');
    const b = secrets.create(alice.id, { ...input, name: 'Other' }, 'value-b-123');
    const sealedBefore = raw(db, a.id).sealed;
    const rotating = new Secrets(db, ring(keyB, [keyA]));
    expect(rotating.rotate()).toEqual({ resealed: 2, unreadable: [] });
    expect(rotating.rotate()).toEqual({ resealed: 0, unreadable: [] });
    const keyIds = db.prepare('SELECT DISTINCT key_id FROM secrets').all() as { key_id: string }[];
    expect(keyIds).toEqual([{ key_id: secretsKeyId(keyB, SECRETS_KEY_ID_LABEL) }]);
    const resealed = raw(db, a.id);
    expect(resealed.type).toBe('text');
    expect(isV2Sealed(resealed.sealed)).toBe(true);
    expect(resealed.sealed).not.toBe(sealedBefore);
    // The old key is no longer needed.
    const after = new Secrets(db, ring(keyB));
    expect(await resolve(after, alice.id, a.id)).toBe('value-a-123');
    expect(await resolve(after, alice.id, b.id)).toBe('value-b-123');
    // Rotation re-seals but is not a value change.
    expect(await revision(after, alice.id, a.id)).toBe(1);
  });

  it('counts rows no key opens', async () => {
    const keyA = key();
    const keyB = key();
    const { db, alice, secrets } = setup(ring(keyA));
    const good = secrets.create(alice.id, input, 'value-a-123');
    const damaged = secrets.create(alice.id, { ...input, name: 'Damaged' }, 'value-b-123');
    // The first character of the ciphertext carries six significant bits, so changing it always changes the bytes.
    const parts = raw(db, damaged.id).sealed.split('.');
    parts[3] = `${parts[3]!.startsWith('A') ? 'B' : 'A'}${parts[3]!.slice(1)}`;
    db.prepare('UPDATE secrets SET sealed = ? WHERE id = ?').run(parts.join('.'), damaged.id);
    const before = raw(db, damaged.id);
    const rotating = new Secrets(db, ring(keyB, [keyA]));
    expect(rotating.rotate()).toEqual({
      resealed: 1,
      unreadable: [{ id: damaged.id, reason: 'not_openable' }],
    });
    expect(raw(db, damaged.id)).toEqual(before);
    expect(raw(db, good.id).key_id).toBe(secretsKeyId(keyB, SECRETS_KEY_ID_LABEL));
    await expect(resolve(rotating, alice.id, damaged.id)).rejects.toBeInstanceOf(SecretUnreadableError);
  });

  it('counts rows no configured key can open and leaves them untouched', async () => {
    const lost = key();
    const { db, alice, secrets } = setup(ring(lost));
    const a = secrets.create(alice.id, input, 'value-a-123');
    const before = raw(db, a.id);
    const fresh = new Secrets(db, ring(key()));
    expect(fresh.rotate()).toEqual({ resealed: 0, unreadable: [{ id: a.id, reason: 'unknown_key' }] });
    expect(raw(db, a.id)).toEqual(before);
    await expect(resolve(fresh, alice.id, a.id)).rejects.toBeInstanceOf(SecretUnreadableError);
    expect(fresh.info(alice.id, a.id)?.name).toBe('Shop');
    // The owner can store a value again under the current key.
    fresh.replaceValue(alice.id, a.id, 'value-a-new');
    expect(await resolve(fresh, alice.id, a.id)).toBe('value-a-new');
  });

  it("never feeds the vault's process-wide value set", async () => {
    // That set is for operator logs, and patchbay redacts per request; a value in it would only widen `sanitize`.
    const { alice, secrets } = setup(ring(key()));
    const a = secrets.create(alice.id, input, 'value-kept-out-1');
    expect(await resolve(secrets, alice.id, a.id)).toBe('value-kept-out-1');
    expect(getResolvedSecretValues()).toEqual([]);
  });

  it('storeFor scopes to the owner', async () => {
    const keyring = ring(key());
    const { alice, bob, secrets } = setup(keyring);
    const a = secrets.create(
      alice.id,
      { ...input, placement: 'header', paramName: 'X-Api-Key' },
      'value-of-alice',
    );
    const b = secrets.create(bob.id, input, 'value-of-bob');
    const store = secrets.storeFor(alice.id);
    expect(store.enabled).toBe(true);
    expect(await store.get(b.id)).toBeNull();
    expect(await store.get('sec_missing')).toBeNull();
    const row = await store.get(a.id);
    expect(row).toMatchObject({
      id: a.id,
      ref: a.id,
      owner: alice.id,
      revision: 1,
      binding: {
        kind: 'http',
        origin: 'https://api.example.com',
        pathPrefix: '/v1/',
        placement: 'header',
        paramName: 'X-Api-Key',
      },
      keyId: keyring.currentKeyId,
    });
    expect(row!.binding.kind).toBe('http');
    expect(isV2Sealed(row!.sealed)).toBe(true);
    expect(JSON.stringify(row)).not.toContain('value-of-alice');
    // Bob's store finds his own row and not Alice's.
    expect((await secrets.storeFor(bob.id).get(b.id))?.owner).toBe(bob.id);
    expect(await secrets.storeFor(bob.id).get(a.id)).toBeNull();
  });

  it('counts a row the AAD builder refuses as undecryptable instead of failing the rotation', async () => {
    const keyA = key();
    const keyB = key();
    const { db, alice, secrets } = setup(ring(keyA));
    const good = secrets.create(alice.id, input, 'value-a-123');
    const bad = secrets.create(
      alice.id,
      { ...input, name: 'Bad', placement: 'header', paramName: 'X-Api-Key' },
      'value-b-123',
    );
    // A control character in a binding field: only a hand-edited database can hold one.
    db.prepare("UPDATE secrets SET param_name = 'X-Api-Key\u0001' WHERE id = ?").run(bad.id);
    const before = raw(db, bad.id);
    const rotating = new Secrets(db, ring(keyB, [keyA]));
    expect(rotating.rotate()).toEqual({ resealed: 1, unreadable: [{ id: bad.id, reason: 'bad_row' }] });
    expect(raw(db, bad.id)).toEqual(before);
    expect(raw(db, good.id).key_id).toBe(secretsKeyId(keyB, SECRETS_KEY_ID_LABEL));
    await expect(
      rotating.resolverFor(alice.id).resolveForHttp(bad.id, 'https://api.example.com/v1/orders', use, {}),
    ).rejects.toBeInstanceOf(SecretUnreadableError);
  });

  it('counts a row whose sealed value is not text as unreadable instead of failing the rotation', async () => {
    const keyA = key();
    const keyB = key();
    const { db, alice, secrets } = setup(ring(keyA));
    const good = secrets.create(alice.id, input, 'value-a-123');
    const bad = secrets.create(alice.id, { ...input, name: 'Blob' }, 'value-b-123');
    // The table is STRICT, so only a copy without types can hold a BLOB: a database edited by hand, or restored
    // into a schema made by other tools.
    db.exec(
      'ALTER TABLE secrets RENAME TO secrets_typed; CREATE TABLE secrets AS SELECT * FROM secrets_typed;',
    );
    db.prepare("UPDATE secrets SET sealed = X'0102' WHERE id = ?").run(bad.id);
    const before = raw(db, bad.id);
    expect(before.type).toBe('blob');
    const rotating = new Secrets(db, ring(keyB, [keyA]));
    expect(rotating.rotate()).toEqual({ resealed: 1, unreadable: [{ id: bad.id, reason: 'not_openable' }] });
    expect(raw(db, bad.id)).toEqual(before);
    expect(raw(db, good.id).key_id).toBe(secretsKeyId(keyB, SECRETS_KEY_ID_LABEL));
    await expect(resolve(rotating, alice.id, bad.id)).rejects.toBeInstanceOf(SecretUnreadableError);
  });

  it('counts a row whose key id is not text as unreadable, under the current key and a previous one', async () => {
    const keyA = key();
    const keyB = key();
    const { db, alice, secrets } = setup(ring(keyA));
    const bad = secrets.create(alice.id, input, 'value-b-123');
    db.exec(
      'ALTER TABLE secrets RENAME TO secrets_typed; CREATE TABLE secrets AS SELECT * FROM secrets_typed;',
    );
    // The current key's id as bytes: equal to it in every byte, but not a string.
    db.prepare('UPDATE secrets SET key_id = CAST(key_id AS BLOB) WHERE id = ?').run(bad.id);
    expect(raw(db, bad.id).key_id).toBeInstanceOf(Uint8Array);
    const before = raw(db, bad.id);
    for (const keyring of [ring(keyA), ring(keyB, [keyA])]) {
      const current = new Secrets(db, keyring);
      expect(current.rotate()).toEqual({ resealed: 0, unreadable: [{ id: bad.id, reason: 'unknown_key' }] });
      expect(raw(db, bad.id)).toEqual(before);
      await expect(resolve(current, alice.id, bad.id)).rejects.toBeInstanceOf(SecretUnreadableError);
    }
  });

  it('keeps the secrets table STRICT, with a parameter name exactly when the placement needs one', () => {
    const { db, alice, secrets } = setup(ring(key()));
    const a = secrets.create(alice.id, input, 'value-a-123');
    expect(() => db.prepare("UPDATE secrets SET sealed = X'01' WHERE id = ?").run(a.id)).toThrow();
    expect(() => db.prepare("UPDATE secrets SET param_name = 'X-Key' WHERE id = ?").run(a.id)).toThrow();
    const h = secrets.create(
      alice.id,
      { ...input, name: 'H', placement: 'header', paramName: 'X-Key' },
      'v-12345678',
    );
    expect(() => db.prepare('UPDATE secrets SET param_name = NULL WHERE id = ?').run(h.id)).toThrow();
    // An empty name is no name: the vault refuses it (param_missing), and so does the table.
    expect(() => db.prepare("UPDATE secrets SET param_name = '' WHERE id = ?").run(h.id)).toThrow();
  });

  it('says in the startup log why rows stay unreadable, counted by reason', () => {
    expect(unreadableSummary([])).toBe('');
    expect(
      unreadableSummary([
        { id: 'sec_a', reason: 'unknown_key' },
        { id: 'sec_b', reason: 'unknown_key' },
        { id: 'sec_c', reason: 'not_openable' },
        { id: 'sec_d', reason: 'bad_row' },
      ]),
    ).toBe(
      '2 sealed with a key that is not configured, 1 damaged or changed in the database, 1 malformed in the database',
    );
    // Never the ids: the count is what the operator acts on, the owners see their own secrets.
    expect(unreadableSummary([{ id: 'sec_secret_id', reason: 'bad_row' }])).not.toContain('sec_');
    // A reason a later vault release adds is still counted.
    expect(
      unreadableSummary([
        { id: 'sec_a', reason: 'unknown_key' },
        { id: 'sec_b', reason: 'a_reason_from_a_newer_release' as never },
      ]),
    ).toBe('1 sealed with a key that is not configured, 1 for another reason');
  });

  it('lists and deletes without a key, but cannot seal', async () => {
    const keyring = ring(key());
    const { db, alice } = setup(keyring);
    const created = new Secrets(db, keyring).create(alice.id, input, 'value-a-123');
    const off = new Secrets(db, null);
    expect(off.list(alice.id).map((s) => s.id)).toEqual([created.id]);
    await expect(resolve(off, alice.id, created.id)).rejects.toBeInstanceOf(SecretsDisabledError);
    expect(() => off.create(alice.id, { ...input, name: 'x' }, 'value-x-123')).toThrow(/turned off/);
    expect(off.rotate()).toEqual({ resealed: 0, unreadable: [] });
    expect(off.remove(alice.id, created.id)).toBe(true);
  });

  it('writes last-used at most once a minute', async () => {
    const { db, alice, bob, secrets } = setup(ring(key()));
    const a = secrets.create(alice.id, input, 'value-a-123');
    const store = secrets.storeFor(alice.id);
    const row = (await store.get(a.id))!;
    const lastUsed = () => secrets.info(alice.id, a.id)!.lastUsedAt;
    const setLastUsed = (at: string) =>
      db.prepare('UPDATE secrets SET last_used_at = ? WHERE id = ?').run(at, a.id);
    expect(lastUsed()).toBeNull();
    await store.recordUse(row, use);
    expect(lastUsed()).toBeTruthy();
    // Within the minute: no write.
    const recent = new Date(Date.now() - 30_000).toISOString();
    setLastUsed(recent);
    await store.recordUse(row, use);
    expect(lastUsed()).toBe(recent);
    // Older than a minute: written again, but only through the owner's own store.
    setLastUsed('2000-01-01T00:00:00.000Z');
    await secrets.storeFor(bob.id).recordUse(row, use);
    expect(lastUsed()).toBe('2000-01-01T00:00:00.000Z');
    await store.recordUse(row, use);
    expect(lastUsed()).not.toBe('2000-01-01T00:00:00.000Z');
  });

  it('deletes a user’s secrets with the user and counts per user for the admin', () => {
    const { db, alice, bob, secrets } = setup(ring(key()));
    secrets.create(alice.id, input, 'value-a-123');
    secrets.create(alice.id, { ...input, name: 'Two' }, 'value-a-456');
    secrets.create(bob.id, input, 'value-b-123');
    expect(secrets.countsByUser()).toEqual([
      { userId: alice.id, email: 'alice@example.com', secrets: 2 },
      { userId: bob.id, email: 'bob@example.com', secrets: 1 },
    ]);
    db.prepare('DELETE FROM users WHERE id = ?').run(alice.id);
    expect(secrets.count(alice.id)).toBe(0);
    expect(secrets.count(bob.id)).toBe(1);
  });
});

describe('the secrets table migration', () => {
  const userVersion = (db: DB) =>
    (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
  const columns = (db: DB) =>
    db.prepare('PRAGMA table_info(secrets)').all() as { name: string; type: string; notnull: number }[];
  const indexes = (db: DB) =>
    (db.prepare('PRAGMA index_list(secrets)').all() as { name: string; unique: number; origin: string }[])
      .map((i) => ({ name: i.name, unique: i.unique, origin: i.origin }))
      .sort((x, y) => x.name.localeCompare(y.name));

  it('migration 5 drops old secrets and stores TEXT', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'patchbay-secrets-migration-'));
    const file = join(dir, 'patchbay.db');
    // Closed in finally as well, so a failed assertion is reported instead of the directory staying locked.
    const opened: DB[] = [];
    const open = () => {
      const db = openDatabase(file);
      opened.push(db);
      return db;
    };
    try {
      // A database as version 4 left it: migration 3's table with a BLOB column and one sealed row.
      const old = open();
      const alice = new Users(old, new Set()).upsert({ email: 'alice@example.com', name: 'Alice' });
      old.exec(`
        DROP TABLE secrets;
        CREATE TABLE secrets (
          id           TEXT PRIMARY KEY,
          user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          name         TEXT NOT NULL COLLATE NOCASE,
          origin       TEXT NOT NULL,
          path_prefix  TEXT NOT NULL DEFAULT '/',
          placement    TEXT NOT NULL CHECK (placement IN ('bearer', 'header', 'query')),
          param_name   TEXT,
          key_id       TEXT NOT NULL,
          sealed       BLOB NOT NULL,
          revision     INTEGER NOT NULL DEFAULT 1,
          created_at   TEXT NOT NULL,
          updated_at   TEXT NOT NULL,
          last_used_at TEXT,
          UNIQUE (user_id, name)
        );
        CREATE INDEX secrets_user ON secrets(user_id);
      `);
      old
        .prepare(
          `INSERT INTO secrets (id, user_id, name, origin, path_prefix, placement, key_id, sealed, created_at, updated_at)
           VALUES ('sec_old', ?, 'Old', 'https://api.example.com', '/', 'bearer', '0123456789abcdef', ?, 'now', 'now')`,
        )
        .run(alice.id, Buffer.concat([Buffer.from([0x01]), randomBytes(40)]));
      expect(old.prepare('SELECT typeof(sealed) AS type FROM secrets').get()).toEqual({ type: 'blob' });
      const columnsBefore = columns(old).map((c) => c.name);
      const indexesBefore = indexes(old);
      old.exec('PRAGMA user_version = 4');
      old.close();

      const db = open();
      expect(userVersion(db)).toBe(5);
      expect(db.prepare('SELECT COUNT(*) AS n FROM secrets').get()).toEqual({ n: 0 });
      expect(columns(db).find((c) => c.name === 'sealed')).toMatchObject({ type: 'TEXT', notnull: 1 });
      expect(columns(db).map((c) => c.name)).toEqual(columnsBefore);
      // Same primary key, UNIQUE (user_id, name) and per-user index as before.
      expect(indexes(db)).toEqual(indexesBefore);

      // The new table holds v2 text, and opening the database again does not drop it a second time.
      const keyring = ring(key());
      const created = new Secrets(db, keyring).create(
        alice.id,
        {
          name: 'New',
          origin: 'https://api.example.com',
          pathPrefix: '/',
          placement: 'bearer',
          paramName: null,
        },
        'value-new-123',
      );
      db.close();
      const again = open();
      expect(userVersion(again)).toBe(5);
      const opened = await new Secrets(again, keyring)
        .resolverFor(alice.id)
        .resolveForHttp(
          created.id,
          'https://api.example.com/v1/orders',
          { dashboardId: 'dash00000001', datasetId: 'orders' },
          {},
        );
      expect(opened.value).toBe('value-new-123');
      again.close();
    } finally {
      for (const db of opened) if (db.isOpen) db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
