import fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { autoCommand } from '../src/commands/auto.js';
import { doctorCommand } from '../src/commands/doctor.js';
import { projectClearCommand } from '../src/commands/project.js';
import { removeCommand } from '../src/commands/remove.js';
import { switchCommand } from '../src/commands/switch.js';
import { importKeychainOAuth } from '../src/core/keychain-import.js';
import { Paths } from '../src/core/paths.js';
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
  const project = () =>
    JSON.parse(fs.readFileSync(Paths.antigravitySettingsFile, 'utf-8')).gcp?.project;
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
      ['dead', 'expired', 'refresh-dead-again'],
      // Revoked since its last reading, which is why the user signed in again.
      ['revoked', 'valid', 'refresh-revoked-again'],
      // Renewed with `login` while Antigravity still held the older sign-in.
      ['good', 'valid', 'refresh-good'],
      ['idle', 'valid', 'refresh-idle'],
    ] as const) {
      save(name, status);
      signIn(session(`${name}-again`));
      const email = `${name}@example.com`;
      const { fetchFn } = google(
        {
          [`access-${name}-again`]: email,
          'access-good': 'good@example.com',
          renewed: 'idle@example.com',
        },
        { 'refresh-idle': 'renewed' }
      );
      await switchCommand('target', { quotaOptions: { fetchFn } });
      expect([name, refreshTokenOf(name)]).toEqual([name, kept]);
    }
  });

  it('stops the switch, changing nothing, when Google cannot be asked whose it is', async () => {
    registry.setActiveAccount(save('work').id);
    save('home');
    signIn(session('new'));
    const calls: string[] = [];
    const down = (async (input: string | URL | Request) => {
      calls.push(String(input));
      throw new Error('getaddrinfo ENOTFOUND');
    }) as unknown as typeof fetch;

    await expect(switchCommand('home', { quotaOptions: { fetchFn: down } })).rejects.toThrow(
      /nothing was changed/i
    );
    expect(calls).toHaveLength(1);
    // --offline must not even try.
    for (const run of [
      () => switchCommand('home', { offline: true, quotaOptions: { fetchFn: down } }),
      () => switchCommand('-', { offline: true, quotaOptions: { fetchFn: down } }),
    ]) {
      registry.setActiveAccount(registry.findAccount('home')?.id ?? '');
      registry.setActiveAccount(registry.findAccount('work')?.id ?? '');
      await expect(run()).rejects.toThrow(/without --offline/);
    }
    expect(calls).toHaveLength(1);
    expect(store.stored?.token.refresh_token).toBe('refresh-new');
    expect(new RegistryManager().getActiveAccount()?.alias).toBe('work');
  });

  it('stops too when Google renews it but does not say whose it is', async () => {
    save('home');
    const answers = {
      // A proxy that blocks userinfo looks like a refusal; the renewal shows it is not.
      blocked: () => new Response('{}', { status: 403 }),
      unverified: () =>
        new Response(JSON.stringify({ email: 'new@example.com', email_verified: false })),
    };
    for (const userinfo of Object.values(answers)) {
      signIn(session('new'));
      const fetchFn = (async (input: string | URL | Request) =>
        String(input).includes('oauth2.googleapis.com')
          ? new Response(JSON.stringify({ access_token: 'renewed', expires_in: 3600 }))
          : userinfo()) as unknown as typeof fetch;
      await expect(switchCommand('home', { quotaOptions: { fetchFn } })).rejects.toThrow(
        /sign out in Antigravity/
      );
      expect(store.stored?.token.refresh_token).toBe('refresh-new');
    }
  });

  it('is not saved again after the user removed its account', async () => {
    const { calls, fetchFn } = google({ 'access-gone': 'gone@example.com' });
    save('gone');
    save('home');
    await switchCommand('gone', { quotaOptions: { fetchFn } });
    await removeCommand(['gone'], { yes: true, json: true });

    await switchCommand('home', { offline: true, quotaOptions: { fetchFn } });

    expect(new RegistryManager().getAccounts().map((a) => a.alias)).toEqual(['home']);
    expect(calls).toEqual([]);
    // Only a digest is kept of a sign-in the user let go of.
    const kept = fs.readFileSync(Paths.releasedSessionsFile, 'utf-8');
    expect(kept).not.toContain('refresh-gone');
  });

  it('still counts as its account after `login` renewed that account', async () => {
    const { calls, fetchFn } = google({});
    const { id } = save('work');
    save('home');
    await switchCommand('work', { quotaOptions: { fetchFn } });
    registry.addOrUpdateAccount({
      id,
      email: 'work@example.com',
      authType: 'oauth',
      credentials: { keychainPayload: session('renewed') },
    });

    await switchCommand('work', { offline: true, quotaOptions: { fetchFn } });

    expect(store.stored?.token.refresh_token).toBe('refresh-renewed');
    expect(calls).toEqual([]);
  });

  it('does not undo a change another terminal makes while Google is asked', async () => {
    save('home');
    save('both');
    signIn(session('live'));
    const answer = google({ 'access-live': 'both@example.com' }).fetchFn;
    const fetchFn = (async (...args: Parameters<typeof fetch>) => {
      const response = await answer(...args);
      if (String(args[0]).includes('oauth2.googleapis.com')) {
        const other = new RegistryManager();
        const both = other.findAccount('both');
        other.addOrUpdateAccount({
          id: both?.id,
          email: 'both@example.com',
          alias: 'renamed',
          authType: 'oauth',
          credentials: { keychainPayload: session('newest') },
        });
      }
      return response;
    }) as typeof fetch;

    await switchCommand('home', { quotaOptions: { fetchFn } });

    expect(refreshTokenOf('renamed')).toBe('refresh-newest');
  });

  it('is not filed under the project of the account used before it', async () => {
    const { fetchFn } = google({ 'access-new': 'new@example.com' });
    save('work', 'valid', 'work-project');
    save('home');
    await switchCommand('work', { quotaOptions: { fetchFn } });
    expect(project()).toBe('work-project');

    signIn(session('new'));
    await switchCommand('home', { quotaOptions: { fetchFn } });

    expect(new RegistryManager().findAccount('new@example.com')?.gcpProject).toBeUndefined();
    expect(project()).toBeUndefined();
  });

  it('is not filed under a project whose account has since dropped it', async () => {
    const { fetchFn } = google({ 'access-new': 'new@example.com' });
    const { id } = save('work', 'valid', 'work-project');
    save('home');
    await switchCommand('work', { quotaOptions: { fetchFn } });
    await projectClearCommand(id, { json: true });

    signIn(session('new'));
    await switchCommand('home', { quotaOptions: { fetchFn } });

    expect(new RegistryManager().findAccount('new@example.com')?.gcpProject).toBeUndefined();
  });

  it('takes the project along when it changed between saved accounts inside Antigravity', async () => {
    const { fetchFn } = google({});
    save('work', 'valid', 'work-project');
    save('other');
    save('home');
    await switchCommand('work', { quotaOptions: { fetchFn } });

    signIn(session('other'));
    await switchCommand('home', { quotaOptions: { fetchFn } });

    expect(project()).toBeUndefined();
  });

  it('decides what `switch -` goes back to', async () => {
    const { fetchFn } = google({});
    save('one');
    save('two');
    await switchCommand('two', { quotaOptions: { fetchFn } });
    await switchCommand('one', { quotaOptions: { fetchFn } });

    // Going back to `two` inside Antigravity makes `one` the previous account.
    signIn(session('two'));
    await switchCommand('-', { quotaOptions: { fetchFn } });

    expect(store.stored?.token.refresh_token).toBe('refresh-one');
  });

  it('is not the account in use while an API key is', async () => {
    const { fetchFn } = google({});
    const key = registry.addOrUpdateAccount({
      email: 'key@example.com',
      authType: 'api-key',
      credentials: { apiKey: 'FAKE' },
    });
    save('one');
    save('two');
    await switchCommand('one', { quotaOptions: { fetchFn } });
    await switchCommand(key.id, { quotaOptions: { fetchFn } });
    await switchCommand('two', { quotaOptions: { fetchFn } });

    expect(new RegistryManager().getPreviousAccount()?.id).toBe(key.id);
  });

  it('is what `auto` compares with, not the account agy-auth switched to last', async () => {
    const reading = (usedPercent: number) => ({
      gemini: {
        rate5h: { usedPercent, windowMinutes: 300, resetsAt: Math.floor(Date.now() / 1000) + 3600 },
        rateWeekly: {
          usedPercent,
          windowMinutes: 10_080,
          resetsAt: Math.floor(Date.now() / 1000) + 86_400,
        },
      },
    });
    for (const [name, used] of [
      ['best', 5],
      ['spent', 99],
    ] as const) {
      const id = save(name).id;
      await registry.mutate((draft) => {
        const target = draft.accounts.find((a) => a.id === id);
        if (target) Object.assign(target, { rateLimit: reading(used), quotaCheckedAt: Date.now() });
      });
    }
    registry.setActiveAccount(registry.findAccount('best')?.id ?? '');
    signIn(session('spent'));

    await autoCommand({ offline: true });

    expect(store.stored?.token.refresh_token).toBe('refresh-best');

    // On an account that is not saved, `auto` must not claim to stay on `best`.
    signIn(session('new'));
    await expect(autoCommand({ offline: true })).rejects.toThrow(/without --offline/);
    expect(store.stored?.token.refresh_token).toBe('refresh-new');
  });

  it('warns, and still switches, when Google no longer accepts it', async () => {
    save('work');
    signIn(session('unknown'));
    const { fetchFn } = google({});

    await switchCommand('work', { json: true, quotaOptions: { fetchFn } });

    expect(store.stored?.token.refresh_token).toBe('refresh-work');
    const envelope = JSON.parse(String(vi.mocked(console.log).mock.calls.at(-1)?.[0]));
    expect(envelope.data.warnings[0]).toMatch(/no longer accepts the sign-in/i);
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
