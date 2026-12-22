import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { doctorCommand } from '../src/commands/doctor.js';
import { switchCommand } from '../src/commands/switch.js';
import { importKeychainOAuth } from '../src/core/keychain-import.js';
import { RegistryManager } from '../src/core/registry.js';
import { AccountStatus, KeychainPayload } from '../src/core/types.js';
import {
  NativeStoreDouble,
  TestEnv,
  futureExpiry,
  installNativeStoreDouble,
  pastExpiry,
  setupTestEnvironment,
} from './test-utils.js';

const session = (name: string, expiry = futureExpiry()): KeychainPayload => ({
  auth_method: 'consumer',
  token: {
    access_token: `access-${name}`,
    refresh_token: `refresh-${name}`,
    token_type: 'Bearer',
    expiry,
  },
});

/** userinfo answers for live tokens; the token endpoint renews `renewable` ones. */
function google(emails: Record<string, string>, renewable: Record<string, string> = {}) {
  const calls: string[] = [];
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push(url.hostname);
    if (url.hostname === 'oauth2.googleapis.com') {
      const next = renewable[new URLSearchParams(String(init?.body)).get('refresh_token') ?? ''];
      return next
        ? new Response(JSON.stringify({ access_token: next, expires_in: 3600 }))
        : new Response('{"error":"invalid_grant"}', { status: 400 });
    }
    const token = new Headers(init?.headers).get('Authorization')?.replace('Bearer ', '') ?? '';
    return emails[token]
      ? new Response(JSON.stringify({ email: emails[token], email_verified: true }))
      : new Response('{}', { status: 401 });
  }) as unknown as typeof fetch;
  return { calls, fetchFn };
}

describe('The session Antigravity holds', () => {
  let testEnv: TestEnv;
  let store: NativeStoreDouble;
  let registry: RegistryManager;

  const save = (name: string, status: AccountStatus = 'valid', project?: string) =>
    registry.addOrUpdateAccount({
      email: `${name}@example.com`,
      alias: name,
      authType: 'oauth',
      credentialSource: 'antigravity',
      status,
      gcpProject: project,
      credentials: { keychainPayload: session(name) },
    });
  const signIn = (payload: KeychainPayload) => {
    store.restore();
    store = installNativeStoreDouble({ initial: payload });
  };
  const refreshTokenOf = (name: string) =>
    new RegistryManager().findAccount(name)?.credentials?.keychainPayload?.token.refresh_token;

  beforeEach(() => {
    testEnv = setupTestEnvironment();
    store = installNativeStoreDouble();
    registry = new RegistryManager();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    store.restore();
    vi.restoreAllMocks();
    testEnv.cleanup();
  });

  it('is saved before a switch replaces it, when agy-auth does not have it', async () => {
    save('work');
    signIn(session('new'));
    const { fetchFn } = google({ 'access-new': 'new@example.com' });

    await switchCommand('work', { quotaOptions: { fetchFn } });

    expect(store.stored?.token.refresh_token).toBe('refresh-work');
    expect(refreshTokenOf('new@example.com')).toBe('refresh-new');
    // It was the account in use, so it is the one `switch -` returns to.
    expect(new RegistryManager().getPreviousAccount()?.email).toBe('new@example.com');
  });

  it('costs no request when agy-auth already has it, and corrects the account in use', async () => {
    registry.setActiveAccount(save('one').id);
    save('two');
    save('three');
    signIn(session('two'));
    const { calls, fetchFn } = google({});

    await switchCommand('three', { quotaOptions: { fetchFn } });

    expect(calls).toEqual([]);
    expect(new RegistryManager().getPreviousAccount()?.alias).toBe('two');
  });

  it('replaces a saved sign-in only when that one no longer works', async () => {
    save('target');
    for (const [name, status, kept] of [
      ['dead', 'expired', 'refresh-again'],
      ['good', 'valid', 'refresh-good'],
    ] as const) {
      save(name, status);
      signIn(session('again'));
      const { fetchFn } = google({ 'access-again': `${name}@example.com` });
      await switchCommand('target', { quotaOptions: { fetchFn } });
      expect(refreshTokenOf(name)).toBe(kept);
    }
  });

  it('warns, and still switches, when it cannot be identified', async () => {
    save('work');
    signIn(session('unknown'));
    const { fetchFn } = google({});

    await switchCommand('work', { json: true, quotaOptions: { fetchFn } });

    expect(store.stored?.token.refresh_token).toBe('refresh-work');
    const envelope = JSON.parse(String(vi.mocked(console.log).mock.calls.at(-1)?.[0]));
    expect(envelope.data.warnings[0]).toMatch(/could not save the sign-in/i);
  });

  it('can be added after its access token ran out, by renewing it', async () => {
    signIn(session('old', pastExpiry()));
    const { fetchFn } = google(
      { 'access-fresh': 'old@example.com' },
      { 'refresh-old': 'access-fresh' }
    );

    const result = await importKeychainOAuth({ fetchFn });

    expect(result).toMatchObject({ status: 'success', verifiedEmail: true });
    const saved = new RegistryManager().findAccount('old@example.com');
    expect(saved?.credentials?.keychainPayload?.token.access_token).toBe('access-fresh');
    expect(refreshTokenOf('old@example.com')).toBe('refresh-old');
  });

  it('is healthy for doctor while its refresh token can still renew it', async () => {
    signIn(session('old', pastExpiry()));
    await doctorCommand({ offline: true, json: true });
    const envelope = JSON.parse(String(vi.mocked(console.log).mock.calls.at(-1)?.[0]));
    const check = envelope.data.checks.find(
      (c: { name: string }) => c.name === 'Antigravity Session Store'
    );
    expect(check.status).toBe('ok');
  });
});
