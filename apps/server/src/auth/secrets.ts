/**
 * Credentials for HTTP data sources: storage and encryption only.
 *
 * Mirrors `Tokens`: every method is scoped by user id, and the rules about who may do what live in
 * DashboardService. Values are sealed by the vault's `Keyring` (AES-256-GCM, stored as `v2.<iv>.<tag>.<ct>` text);
 * the associated data ties each ciphertext to its row, its owner and its binding, so a sealed value copied elsewhere
 * in the database (another row, user or address) does not decrypt even for someone who can write to the database but
 * lacks the key.
 *
 * Nothing here returns a value. Only the vault's `SecretResolver` decrypts: `resolverFor` builds it over the owner's
 * rows and this class's keyring, which never leaves the class, and its only caller is
 * `DashboardService.credentialsFor`.
 */
import {
  type HttpSecretBinding,
  type Keyring,
  REKEY_UNREADABLE_REASONS,
  type RekeyUnreadableReason,
  rekeyRows,
  SecretResolver,
  type SecretStore,
  secretRowAad,
  type SecretRow as VaultSecretRow,
} from '@carnaby/vault';
import type { SecretInfo, SecretPlacement } from '@patchbay/core';
import { type DB, now } from '../db.ts';
import { newId } from '../util/crypto.ts';
import { badRequest, HttpError } from '../util/errors.ts';

/**
 * Domain label of the AAD. Every stored value depends on it: changing it makes all secrets unreadable.
 */
export const SECRET_AAD_LABEL = 'patchbay-secret-v1';
/** Domain label of key ids. Rows store the id, so it stays what patchbay used before the vault package. */
export const SECRETS_KEY_ID_LABEL = 'patchbay-secrets-key-id';

interface SecretRow {
  id: string;
  user_id: string;
  name: string;
  origin: string;
  path_prefix: string;
  placement: SecretPlacement;
  param_name: string | null;
  key_id: string;
  /** `v2.<iv>.<tag>.<ct>`, see the vault's `Keyring`. */
  sealed: string;
  revision: number;
  created_at: string;
  updated_at: string;
  last_used_at: string | null;
}

/** The columns the AAD is built from; `name` is not one of them, so renaming stays free. */
type BoundColumns = Pick<SecretRow, 'id' | 'user_id' | 'origin' | 'path_prefix' | 'placement' | 'param_name'>;

/** Who uses a secret, for the vault's use record: one dataset of one dashboard. */
export interface SecretUse {
  dashboardId: string;
  datasetId: string;
}

const LAST_USED_INTERVAL_MS = 60_000;

const toInfo = (r: SecretRow): SecretInfo => ({
  id: r.id,
  name: r.name,
  origin: r.origin,
  pathPrefix: r.path_prefix,
  placement: r.placement,
  paramName: r.param_name,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  lastUsedAt: r.last_used_at,
});

/** A column read as text: anything else (a BLOB in a table edited by hand) is empty, so it never matches or opens. */
const text = (v: unknown): string => (typeof v === 'string' ? v : '');

const bindingOf = (r: BoundColumns): HttpSecretBinding => ({
  kind: 'http',
  origin: text(r.origin),
  pathPrefix: text(r.path_prefix),
  placement: r.placement,
  paramName: typeof r.param_name === 'string' ? r.param_name : null,
});

/**
 * A row whose identity or binding columns are not all of their declared type: only a database edited or restored by
 * hand holds one. The key id and the sealed value are left out: a new value overwrites both, so it repairs them.
 */
const malformed = (r: SecretRow): boolean =>
  [r.id, r.user_id, r.origin, r.path_prefix, r.placement].some((v) => typeof v !== 'string') ||
  !['bearer', 'header', 'query'].includes(r.placement) ||
  (r.param_name !== null && typeof r.param_name !== 'string');

const DAMAGED =
  'This secret is damaged in the database and cannot take a new value. Delete it and create it again.';

/**
 * The vault's view of a row. Patchbay looks secrets up by id, so the reference is the id; the owner is part of the
 * AAD because one table holds the secrets of every user. Before a first seal there is no key id or ciphertext yet.
 */
function vaultRow(
  r: BoundColumns & Partial<Pick<SecretRow, 'revision' | 'key_id' | 'sealed'>>,
): VaultSecretRow {
  return {
    id: r.id,
    ref: r.id,
    owner: r.user_id,
    revision: r.revision ?? 1,
    binding: bindingOf(r),
    // A value of another type (a BLOB in a table edited by hand) never opens: it counts as unreadable, not as an error.
    keyId: typeof r.key_id === 'string' ? r.key_id : '',
    sealed: typeof r.sealed === 'string' ? r.sealed : '',
  };
}

/** Associated data: changing the id, the owner or any binding field in the database makes the ciphertext unreadable. */
export function aadFor(row: VaultSecretRow): string {
  return secretRowAad({
    label: SECRET_AAD_LABEL,
    id: row.id,
    ref: row.ref,
    owner: row.owner,
    binding: row.binding,
  });
}

/** What each `rekeyRows` reason means to an operator reading the startup log; a new reason fails the typecheck. */
const UNREADABLE_REASONS: Record<RekeyUnreadableReason, string> = {
  unknown_key: 'sealed with a key that is not configured',
  not_openable: 'damaged or changed in the database',
  bad_row: 'malformed in the database',
};

/** The rows the startup rotation left alone, counted by reason; empty when there are none. Never names a row. */
export function unreadableSummary(
  unreadable: readonly { id: string; reason: RekeyUnreadableReason }[],
): string {
  const known = REKEY_UNREADABLE_REASONS.flatMap((reason) => {
    const n = unreadable.filter((r) => r.reason === reason).length;
    return n === 0 ? [] : [`${n} ${UNREADABLE_REASONS[reason]}`];
  });
  // A reason a later vault release adds (no typecheck between a ^0.1.x update and the start) is still counted.
  const other = unreadable.filter((r) => !REKEY_UNREADABLE_REASONS.includes(r.reason)).length;
  return (other === 0 ? known : [...known, `${other} for another reason`]).join(', ');
}

export class Secrets {
  private readonly db: DB;
  private readonly keyring: Keyring | null;

  constructor(db: DB, keyring: Keyring | null) {
    this.db = db;
    this.keyring = keyring;
  }

  private row(userId: string, id: string): SecretRow | undefined {
    return this.db.prepare('SELECT * FROM secrets WHERE id = ? AND user_id = ?').get(id, userId) as
      | SecretRow
      | undefined;
  }

  private requireKeyring(): Keyring {
    // The switch decides earlier; this only guards against a caller that skipped it.
    if (!this.keyring) throw new HttpError(503, 'Secrets are turned off on this server.');
    return this.keyring;
  }

  list(userId: string): SecretInfo[] {
    const rows = this.db
      .prepare('SELECT * FROM secrets WHERE user_id = ? ORDER BY name COLLATE NOCASE')
      .all(userId) as unknown as SecretRow[];
    return rows.map(toInfo);
  }

  /** Whether the row cannot be trusted to hold its binding: the owner deletes it and creates it again. */
  assertIntact(userId: string, id: string): void {
    const r = this.row(userId, id);
    if (r && malformed(r)) throw new HttpError(409, DAMAGED);
  }

  info(userId: string, id: string): SecretInfo | null {
    const r = this.row(userId, id);
    return r ? toInfo(r) : null;
  }

  count(userId: string): number {
    return (
      this.db.prepare('SELECT COUNT(*) AS n FROM secrets WHERE user_id = ?').get(userId) as { n: number }
    ).n;
  }

  private assertNameFree(userId: string, name: string, except?: string) {
    const clash = this.db
      .prepare('SELECT id FROM secrets WHERE user_id = ? AND name = ? AND id != ?')
      .get(userId, name, except ?? '') as { id: string } | undefined;
    if (clash) throw badRequest(`You already have a secret named "${name}"`);
  }

  create(
    userId: string,
    input: {
      name: string;
      origin: string;
      pathPrefix: string;
      placement: SecretPlacement;
      paramName: string | null;
    },
    value: string,
  ): SecretInfo {
    const keyring = this.requireKeyring();
    this.assertNameFree(userId, input.name);
    const at = now();
    const base = {
      id: `sec_${newId()}`,
      user_id: userId,
      origin: input.origin,
      path_prefix: input.pathPrefix,
      placement: input.placement,
      param_name: input.paramName,
    };
    const { keyId, sealed } = keyring.seal(value, aadFor(vaultRow(base)));
    this.db
      .prepare(
        `INSERT INTO secrets (id, user_id, name, origin, path_prefix, placement, param_name, key_id, sealed, revision, created_at, updated_at)
         VALUES (@id, @user_id, @name, @origin, @path_prefix, @placement, @param_name, @key_id, @sealed, 1, @at, @at)`,
      )
      .run({ ...base, name: input.name, key_id: keyId, sealed, at });
    return this.info(userId, base.id)!;
  }

  rename(userId: string, id: string, name: string): SecretInfo | null {
    if (!this.row(userId, id)) return null;
    this.assertNameFree(userId, name, id);
    this.db
      .prepare('UPDATE secrets SET name = ?, updated_at = ? WHERE id = ? AND user_id = ?')
      .run(name, now(), id, userId);
    return this.info(userId, id);
  }

  /** Re-seals a new value under the same binding. The revision bump invalidates every cache keyed on it. */
  replaceValue(userId: string, id: string, value: string): SecretInfo | null {
    const keyring = this.requireKeyring();
    const r = this.row(userId, id);
    if (!r) return null;
    if (malformed(r)) throw new HttpError(409, DAMAGED);
    const { keyId, sealed } = keyring.seal(value, aadFor(vaultRow(r)));
    this.db
      .prepare(
        'UPDATE secrets SET key_id = ?, sealed = ?, revision = revision + 1, updated_at = ? WHERE id = ? AND user_id = ?',
      )
      .run(keyId, sealed, now(), id, userId);
    return this.info(userId, id);
  }

  remove(userId: string, id: string): boolean {
    return this.db.prepare('DELETE FROM secrets WHERE id = ? AND user_id = ?').run(id, userId).changes > 0;
  }

  /**
   * The vault's view of one owner's secrets: a row is found only among that owner's, so a dashboard can never reach
   * another user's secret by naming its id. Enabled as such: whether the owner may use secrets at all is decided
   * earlier, in DashboardService, and the resolver refuses on its own without a keyring.
   */
  storeFor(ownerId: string): SecretStore<SecretUse> {
    return {
      enabled: true,
      get: async (ref) => {
        const r = this.row(ownerId, ref);
        return r ? vaultRow(r) : null;
      },
      // At most once a minute per secret, so a one-second live refresh (and every hop) is not a write each time.
      recordUse: async (row) => {
        const before = new Date(Date.now() - LAST_USED_INTERVAL_MS).toISOString();
        this.db
          .prepare(
            'UPDATE secrets SET last_used_at = ? WHERE id = ? AND user_id = ? AND (last_used_at IS NULL OR last_used_at < ?)',
          )
          .run(now(), row.id, ownerId, before);
      },
    };
  }

  /**
   * The only way to a value: decrypts on every use, from the owner's row, for a target inside its binding. Values
   * stay out of the vault's process-wide set: patchbay redacts per request, and the set would only let `sanitize`
   * confirm one owner's value in text shown to another.
   */
  resolverFor(ownerId: string): SecretResolver<SecretUse> {
    return new SecretResolver({
      store: this.storeFor(ownerId),
      keyring: this.keyring,
      aadFor,
      rememberValues: false,
    });
  }

  /**
   * Re-seals every row sealed with a previous key under the current one, in one transaction. Rows no configured key
   * can open are left untouched (their owners can replace the value) and returned with the reason. `BEGIN IMMEDIATE`
   * takes the write lock before the read, so a value replaced by another connection meanwhile is not overwritten with
   * a stale one.
   */
  rotate(): { resealed: number; unreadable: { id: string; reason: RekeyUnreadableReason }[] } {
    if (!this.keyring) return { resealed: 0, unreadable: [] };
    const keyring = this.keyring;
    const update = this.db.prepare('UPDATE secrets SET key_id = ?, sealed = ? WHERE id = ?');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const stale = (
        this.db
          .prepare('SELECT * FROM secrets WHERE key_id != ?')
          .all(keyring.currentKeyId) as unknown as SecretRow[]
      ).map(vaultRow);
      const { updated, unreadable } = rekeyRows(stale, keyring, aadFor);
      for (const { id, keyId, sealed } of updated) update.run(keyId, sealed, id);
      this.db.exec('COMMIT');
      return { resealed: updated.length, unreadable: unreadable.map(({ id, reason }) => ({ id, reason })) };
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  /** Number of secrets per user, for the admin page: whom to tell if the key and a database copy leaked. */
  countsByUser(): { userId: string; email: string; secrets: number }[] {
    return this.db
      .prepare(
        `SELECT s.user_id AS userId, u.email AS email, COUNT(*) AS secrets
         FROM secrets s JOIN users u ON u.id = s.user_id GROUP BY s.user_id ORDER BY secrets DESC`,
      )
      .all() as unknown as { userId: string; email: string; secrets: number }[];
  }
}
