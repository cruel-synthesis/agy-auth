import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { Paths } from './paths.js';
import { Storage } from './storage.js';
import type { Account, KeychainPayload } from './types.js';

/**
 * Sign-ins the user let go of, by removing the account or replacing its sign-in.
 *
 * Antigravity can still hold such a sign-in. Without this record it would look
 * like one agy-auth has never seen, and the next switch would save it again.
 * Only digests are kept: they recognize a sign-in but cannot be used as one.
 */
const MAX_DIGESTS = 100;

/** What identifies a sign-in: its access token changes every hour. */
export function sessionSecret(token: KeychainPayload['token'] | undefined): string | undefined {
  return token?.refresh_token || token?.access_token || undefined;
}

function digest(secret: string): string {
  return createHash('sha256').update(secret).digest('hex');
}

export function sessionDigests(accounts: Account[]): Set<string> {
  const secrets = accounts.map((a) => sessionSecret(a.credentials?.keychainPayload?.token));
  return new Set(secrets.filter((secret) => secret !== undefined).map(digest));
}

function readReleased(): string[] {
  try {
    const saved: unknown = JSON.parse(fs.readFileSync(Paths.releasedSessionsFile, 'utf-8'));
    return Array.isArray(saved) ? saved.filter((entry) => typeof entry === 'string') : [];
  } catch {
    return [];
  }
}

/** Record every sign-in in `before` that `accounts` no longer holds. */
export function recordReleased(before: Set<string>, accounts: Account[]): void {
  const after = sessionDigests(accounts);
  const released = [...before].filter((entry) => !after.has(entry));
  if (released.length === 0) return;
  const all = new Set([...readReleased(), ...released]);
  Storage.writeJson(Paths.releasedSessionsFile, [...all].slice(-MAX_DIGESTS));
}

export function isReleased(secret: string): boolean {
  return readReleased().includes(digest(secret));
}
