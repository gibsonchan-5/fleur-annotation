/**
 * Secret storage — the API key lives in one of two places, picked by the user
 * through the `secretStorageMode` setting:
 *
 *   system (default) - the system keychain, via Obsidian's official
 *                      SecretStorage API (`app.secretStorage`, Obsidian 1.11.4+).
 *                      Never written to `data.json`, so the key never travels
 *                      with the vault (Obsidian Sync / iCloud / OneDrive).
 *   vault            - plain text inside `data.json`. The key then syncs with
 *                      the vault and is shared across devices, at the cost of
 *                      being stored in clear text.
 *
 * Everything here degrades gracefully: if SecretStorage is missing (older
 * Obsidian) the vault backend is used instead, so no key is ever lost.
 */

import type { App } from 'obsidian';

/** Settings fields that must never be persisted as plain text on the keychain backend. */
export const SECRET_FIELDS = ['apiKey'] as const;

export type SecretField = typeof SECRET_FIELDS[number];

/** Where a secret is kept. */
export type SecretBackend = 'system' | 'vault';

/**
 * Pre-1.4.0 secret id: one key, not tied to any host. Kept only so an existing
 * install can be adopted once; see {@link hydrateSecrets} for when it is read.
 */
export const LEGACY_API_KEY_SECRET_ID = 'fleur-annotation-api-key';

/**
 * Secret ids are namespaced **per API host**.
 *
 * Why: `data.json` syncs with the vault, but on the default backend the key does
 * not — it lives in this device's keychain. Whoever can write the synced
 * `data.json` could otherwise repoint `baseUrl` at their own server and the next
 * AI call would carry this device's key straight to them: the key never leaves
 * the device, but it does get *pointed* at them. `validateBaseUrl` cannot stop
 * that, because a legitimate `https` attacker host is exactly what the
 * "any OpenAI-compatible endpoint" feature has to allow.
 *
 * So the key is stored under the host it was entered for, and a host that was
 * never bound gets no key at all.
 */
export function secretIdForHost(hostSlug: string): string {
  return `${LEGACY_API_KEY_SECRET_ID}-${hostSlug}`;
}

/**
 * Lowercase hostname turned into an Obsidian-safe secret-id suffix.
 *
 * Obsidian requires secret ids to be lowercase alphanumeric with optional
 * dashes, so dots, ports and IPv6 brackets all get folded into dashes.
 * Returns `null` when there is no usable host (empty/malformed/non-http URL),
 * which also stops us from ever writing a junk-named keychain entry.
 */
export function hostSlugOf(baseUrl: string | undefined | null): string | null {
  const raw = (baseUrl ?? '').trim();
  if (!raw) return null;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  const protocol = parsed.protocol.toLowerCase();
  if (protocol !== 'https:' && protocol !== 'http:') return null;
  const host = parsed.hostname.toLowerCase();
  if (!host) return null;
  const slug = host.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return slug || null;
}

interface SecretStorageLike {
  getSecret?(id: string): string | null | Promise<string | null>;
  setSecret?(id: string, secret: string): void | Promise<void>;
}

/**
 * Returns the SecretStorage object only when it looks usable, so a partially
 * featured or future implementation cannot break the plugin.
 */
function storageOf(app: App | null | undefined): SecretStorageLike | null {
  const storage = (app as unknown as { secretStorage?: SecretStorageLike } | null | undefined)
    ?.secretStorage;
  if (!storage) return null;
  if (typeof storage.getSecret !== 'function') return null;
  if (typeof storage.setSecret !== 'function') return null;
  return storage;
}

/** Whether the system keychain can be used at all on this build. */
export function secretStorageAvailable(app: App | null | undefined): boolean {
  return storageOf(app) !== null;
}

/**
 * Resolves the backend that is actually in effect.
 *
 * `system` is only honoured when the keychain exists; anything else (explicit
 * `vault`, a missing setting, older Obsidian) falls back to `vault`, which
 * keeps the key in `data.json` rather than losing it.
 */
export function resolveBackend(app: App | null | undefined, mode: unknown): SecretBackend {
  if (mode === 'vault') return 'vault';
  return secretStorageAvailable(app) ? 'system' : 'vault';
}

/** Reads a secret from the keychain. Returns '' when unset or unavailable. */
export async function readSecret(app: App | null | undefined, id: string): Promise<string> {
  const storage = storageOf(app);
  if (!storage?.getSecret) return '';
  try {
    // The API is synchronous today; Promise.resolve keeps this future-proof.
    const value = await Promise.resolve(storage.getSecret(id));
    return typeof value === 'string' ? value : '';
  } catch {
    return '';
  }
}

/**
 * Writes a secret to the keychain and verifies it by reading it back.
 * Returns false when the write could not be confirmed.
 */
export async function writeSecret(
  app: App | null | undefined,
  id: string,
  value: string,
): Promise<boolean> {
  const storage = storageOf(app);
  if (!storage?.setSecret) return false;
  try {
    await Promise.resolve(storage.setSecret(id, value));
    const readBack = await readSecret(app, id);
    return readBack === value;
  } catch {
    return false;
  }
}

export interface HydrateSecretsResult {
  /** Whether the system keychain is usable on this build. */
  available: boolean;
  /** Backend actually in effect. */
  backend: SecretBackend;
  /** Fields that were still plain text and got moved into the keychain. */
  migrated: SecretField[];
  /** Fields that were restored from the keychain. */
  hydrated: SecretField[];
  /** Host slug the key is (or would be) bound to; `null` when baseUrl has no host. */
  currentHost: string | null;
  /**
   * True when the keychain holds keys for other hosts but none for the current
   * one — i.e. `baseUrl` moved to a host the user never bound. The key is left
   * empty in that case and the UI asks for it, instead of silently shipping an
   * existing key to the new address.
   */
  needsReEntry: boolean;
}

/** Normalise the persisted host list and register one host in it. */
function rememberHost(settings: Record<string, unknown>, slug: string): void {
  const list = Array.isArray(settings.boundKeyHosts) ? (settings.boundKeyHosts as unknown[]) : [];
  if (!list.includes(slug)) list.push(slug);
  settings.boundKeyHosts = list;
}

/**
 * Has host-binding already taken effect on this install?
 *
 * Once it has, a key is never promoted to a *new* host from whatever plaintext
 * happens to be in memory or on disk — that would be the exact bypass of the
 * binding (an attacker only needs `apiKey` sitting in `data.json`... which they
 * already have, so the meaningful case is the in-memory copy after a synced
 * `baseUrl` change).
 */
function bindingIsActive(settings: Record<string, unknown>): boolean {
  if (settings.keyHostMigrationDone === true) return true;
  return Array.isArray(settings.boundKeyHosts) && settings.boundKeyHosts.length > 0;
}

/**
 * Reconciles secrets across the keychain, the in-memory settings object and
 * whatever plain-text values are still on disk.
 *
 * On the keychain backend the keychain entry **for the current host** always
 * wins. Only while binding is not yet active (a pre-1.4.0 install, or a fresh
 * one) will the unscoped legacy entry or leftover plaintext be adopted — and
 * then it is adopted *into* the current host's bucket, one time.
 *
 * On the vault backend the file is the source of truth and nothing is written
 * to the keychain, so the plain-text value is simply kept in memory and will
 * be persisted again on the next save.
 *
 * @param settings In-memory settings object, mutated in place.
 * @param legacy   Raw persisted data, used to recover legacy copies.
 * @param backend  Backend in effect, see {@link resolveBackend}.
 */
export async function hydrateSecrets(
  app: App | null | undefined,
  settings: Record<string, unknown>,
  legacy?: Record<string, unknown> | null,
  backend: SecretBackend = 'system',
): Promise<HydrateSecretsResult> {
  const available = secretStorageAvailable(app);
  const keychainUsable = backend === 'system' && available;
  const migrated: SecretField[] = [];
  const hydrated: SecretField[] = [];
  const currentHost = hostSlugOf(settings.baseUrl as string | undefined);

  // Vault backend: the file is the truth, keychain is not involved at all.
  if (!keychainUsable) {
    return { available, backend, migrated, hydrated, currentHost, needsReEntry: false };
  }

  // No usable host means there is nothing to bind to — and nothing to send.
  if (!currentHost) {
    settings.apiKey = '';
    return { available, backend, migrated, hydrated, currentHost, needsReEntry: false };
  }

  // ① This host's own keychain entry wins.
  const stored = await readSecret(app, secretIdForHost(currentHost));
  if (stored) {
    settings.apiKey = stored;
    hydrated.push('apiKey');
    rememberHost(settings, currentHost);
    return { available, backend, migrated, hydrated, currentHost, needsReEntry: false };
  }

  // ② First run after the upgrade (or a fresh install): adopt the unscoped
  // legacy key, or leftover plaintext, into this host's bucket exactly once.
  if (!bindingIsActive(settings)) {
    const legacyKey = await readSecret(app, LEGACY_API_KEY_SECRET_ID);
    const inSettings = typeof settings.apiKey === 'string' ? (settings.apiKey as string) : '';
    const onDisk = typeof legacy?.apiKey === 'string' ? (legacy.apiKey as string) : '';
    const plain = legacyKey || inSettings || onDisk;

    if (plain) {
      settings.apiKey = plain;
      if (await writeSecret(app, secretIdForHost(currentHost), plain)) {
        migrated.push('apiKey');
        rememberHost(settings, currentHost);
        if (legacyKey) settings.keyHostMigrationDone = true;
      }
      return { available, backend, migrated, hydrated, currentHost, needsReEntry: false };
    }

    return { available, backend, migrated, hydrated, currentHost, needsReEntry: false };
  }

  // ③ Binding is active and this host was never bound: refuse to supply a key.
  settings.apiKey = '';
  return { available, backend, migrated, hydrated, currentHost, needsReEntry: true };
}

/**
 * Builds the object that will actually be written to `data.json`.
 *
 * On the keychain backend every secret is pushed to the keychain first and is
 * only blanked from the returned copy once the keychain confirms it holds the
 * value. When the keychain is unavailable the plain-text value is kept, so
 * downgrading Obsidian never loses a key.
 *
 * The keychain entry is the one **for the current host**. `keyHost` is the host
 * the in-memory value actually came from; when it is supplied and disagrees with
 * `baseUrl`'s host, the value is dropped instead of being rebound — otherwise
 * changing `baseUrl` in the settings page would quietly authorise the old host's
 * key for the new one, which is the bypass the whole per-host scheme exists to
 * prevent.
 *
 * On the vault backend the values are returned untouched — keeping them in
 * clear text is precisely what the user asked for.
 */
export async function scrubSecretsForPersistence(
  app: App | null | undefined,
  settings: Record<string, unknown>,
  backend: SecretBackend = 'system',
  keyHost?: string | null,
): Promise<Record<string, unknown>> {
  const persisted: Record<string, unknown> = { ...settings };

  if (backend === 'vault') return persisted;

  const slug = hostSlugOf(settings.baseUrl as string | undefined);

  const value = typeof settings.apiKey === 'string' ? (settings.apiKey as string) : '';
  if (!value) {
    persisted.apiKey = '';
    return persisted;
  }

  if (!slug) {
    // No host to bind to: never write a key that could not be addressed.
    persisted.apiKey = '';
    return persisted;
  }

  if (keyHost && keyHost !== slug) {
    // Key belongs to another host. Do not rebind it; blank it and let the UI ask.
    persisted.apiKey = '';
    settings.apiKey = '';
    return persisted;
  }

  const stored = await writeSecret(app, secretIdForHost(slug), value);
  if (stored) {
    rememberHost(settings, slug);
    persisted.boundKeyHosts = settings.boundKeyHosts;
    persisted.apiKey = '';
  } else {
    // Keychain refused a verified write — keep the plaintext rather than lose it.
    persisted.apiKey = value;
  }

  return persisted;
}

export interface SecretMigrationResult {
  /** True when every non-empty secret reached the target backend. */
  ok: boolean;
  /** Fields carried over successfully. */
  moved: SecretField[];
  /** Fields whose move could not be confirmed (keychain write failed). */
  failed: SecretField[];
}

/**
 * Carries the current secrets over to `target` when the user switches the
 * storage location.
 *
 * Moving to the keychain is verified write-by-write, into the entry for the
 * host currently configured; moving back to the file needs no extra work here
 * because the caller simply stops blanking the fields. Empty values are
 * skipped, which makes this safe to call repeatedly.
 */
export async function migrateSecrets(
  app: App | null | undefined,
  settings: Record<string, unknown>,
  target: SecretBackend,
): Promise<SecretMigrationResult> {
  const moved: SecretField[] = [];
  const failed: SecretField[] = [];

  const value = typeof settings.apiKey === 'string' ? (settings.apiKey as string) : '';
  if (!value) return { ok: true, moved, failed };

  if (target === 'vault') {
    // Nothing to write: persistence keeps the value as-is from here on.
    moved.push('apiKey');
    return { ok: true, moved, failed };
  }

  const slug = hostSlugOf(settings.baseUrl as string | undefined);
  if (!slug) return { ok: false, moved, failed: ['apiKey'] };

  const ok = await writeSecret(app, secretIdForHost(slug), value);
  if (ok) {
    rememberHost(settings, slug);
    settings.keyHostMigrationDone = true;
    moved.push('apiKey');
  } else {
    failed.push('apiKey');
  }

  return { ok: failed.length === 0, moved, failed };
}
