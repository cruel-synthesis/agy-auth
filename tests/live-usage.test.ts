import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runCli } from '../src/cli.js';
import { autoCommand } from '../src/commands/auto.js';
import { currentCommand } from '../src/commands/current.js';
import { detailsCommand } from '../src/commands/details.js';
import { listCommand } from '../src/commands/list.js';
import { removeCommand } from '../src/commands/remove.js';
import { switchCommand } from '../src/commands/switch.js';
import { RegistryManager } from '../src/core/registry.js';
import { Account } from '../src/core/types.js';
import { UsageFailures } from '../src/ui/format.js';
import { renderSelectMenu } from '../src/ui/table.js';
import {
  TestEnv,
  futureExpiry,
  installNativeStoreDouble,
  setupTestEnvironment,
} from './test-utils.js';

/** What the picker was opened with, and the account it should answer with. */
const picker = vi.hoisted(() => ({
  opened: [] as { accounts: Account[]; failures?: UsageFailures }[],
  choose: null as string | null,
}));

vi.mock('../src/ui/tui.js', () => ({
  promptSelectAccount: vi.fn(
    async (
      accounts: Account[],
      _activeId: string | null,
      _message: string,
      options: { failures?: UsageFailures } = {}
    ) => {
      picker.opened.push({ accounts, failures: options.failures });
      return accounts.find((a) => a.id === picker.choose) ?? null;
    }
  ),
}));

const HOUR = 3_600_000;

/** Saved a moment ago at 80% left; the live reading below says 35%. */
function saved(id: string, overrides: Partial<Account> = {}): Account {
  const now = Date.now();
  return {
    id,
    email: `${id}@example.com`,
    alias: id,
    authType: 'oauth',
    status: 'valid',
    credentialSource: 'antigravity',
    plan: 'Google AI Pro',
    gcpProject: 'project',
    credentials: {
      keychainPayload: {
        auth_method: 'consumer',
        token: {
          access_token: `token-${id}`,
          refresh_token: `refresh-${id}`,
          token_type: 'Bearer',
          expiry: futureExpiry(),
        },
      },
    },
    rateLimit: {
      gemini: {
        rate5h: {
          usedPercent: 20,
          windowMinutes: 300,
          resetsAt: Math.floor((now + HOUR) / 1000),
        },
      },
    },
    quotaCheckedAt: now - 1000,
    createdAt: now - 10_000,
    updatedAt: now - 10_000,
    ...overrides,
  };
}

/** Answers every account at 35% left, except the tokens named in `failing`. */
function usageFetch(calls: string[] = [], failing: Record<string, number> = {}): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const token = new Headers(init?.headers).get('Authorization')?.replace('Bearer ', '') ?? '';
    if (url.includes('oauth2.googleapis.com')) {
      return new Response('{"error":"invalid_grant"}', { status: 400 });
    }
    calls.push(token);
    const status = failing[token];
    if (status) return new Response('{}', { status });
    const body = url.includes('retrieveUserQuotaSummary')
      ? {
          groups: [
            {
              displayName: 'Gemini',
              buckets: [{ bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.35 }],
            },
          ],
        }
      : { paidTier: { name: 'Google AI Pro' } };
    return new Response(JSON.stringify(body), { status: 200 });
  }) as unknown as typeof fetch;
}

const usedPercent = (account: Account | undefined) =>
  account?.rateLimit?.gemini?.rate5h?.usedPercent;

describe('Live usage', () => {
  let testEnv: TestEnv;
  let output: string[];
  let errors: string[];
  let originalTty: { stdin: boolean; stdout: boolean };

  function seed(accounts: Account[], activeAccountId: string | null = accounts[0]?.id ?? null) {
    fs.writeFileSync(
      path.join(process.env.AGY_AUTH_HOME as string, 'registry.json'),
      JSON.stringify({
        schemaVersion: 3,
        activeAccountId,
        previousAccountId: null,
        accounts,
        settings: { defaultLocation: 'global' },
      }),
      { mode: 0o600 }
    );
  }

  const stdout = () => output.join('\n');
  const row = (name: string) =>
    stdout()
      .split('\n')
      .find((line) => line.includes(`${name}@`)) ?? '';

  beforeEach(() => {
    testEnv = setupTestEnvironment();
    process.env.COLUMNS = '160';
    originalTty = { stdin: process.stdin.isTTY, stdout: process.stdout.isTTY };
    output = [];
    errors = [];
    picker.opened = [];
    picker.choose = null;
    vi.spyOn(console, 'log').mockImplementation((...args) => {
      output.push(args.map(String).join(' '));
    });
    vi.spyOn(console, 'error').mockImplementation((...args) => {
      errors.push(args.map(String).join(' '));
    });
  });

  afterEach(() => {
    process.stdin.isTTY = originalTty.stdin;
    process.stdout.isTTY = originalTty.stdout;
    vi.restoreAllMocks();
    testEnv.cleanup();
  });

  const asTerminal = () => {
    process.stdin.isTTY = true;
    process.stdout.isTTY = true;
  };

  it('list reads every OAuth account live, however recent or broken its saved state is', async () => {
    seed([saved('one'), saved('two', { status: 'expired' })]);
    const calls: string[] = [];

    await listCommand({ quotaOptions: { fetchFn: usageFetch(calls) } });

    expect(new Set(calls)).toEqual(new Set(['token-one', 'token-two']));
    expect(row('one')).toContain('35%');
    expect(row('two')).toContain('35%');
    // An account marked expired by mistake recovers without a command of its own.
    expect(new RegistryManager().findAccount('two')?.status).toBe('valid');
  });

  it('shows why an account has no live reading instead of its old numbers', async () => {
    seed([saved('one'), saved('two'), saved('three')]);

    await listCommand({
      quotaOptions: { fetchFn: usageFetch([], { 'token-two': 500, 'token-three': 401 }) },
    });

    expect(row('one')).toContain('35%');
    expect(row('two')).toContain('no answer');
    expect(row('two')).not.toContain('80%');
    expect(row('three')).toContain('expired');
    expect(row('three')).not.toContain('80%');
    // The expired row carries its own hint, so only the other failure is explained.
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('two');
    expect(errors[0]).not.toContain('three');
    expect(stdout()).toContain('agy-auth login');
  });

  it('current and details read live, and never show an old number as the answer', async () => {
    seed([saved('one')]);
    for (const show of [
      (fetchFn: typeof fetch) => currentCommand({ quotaOptions: { fetchFn } }),
      (fetchFn: typeof fetch) => detailsCommand('one', { quotaOptions: { fetchFn } }),
    ]) {
      output = [];
      await show(usageFetch());
      expect(stdout()).toContain('35% remaining');

      output = [];
      await show(usageFetch([], { 'token-one': 500 }));
      expect(stdout()).not.toContain('% remaining');
      expect(stdout()).toContain('Gemini 5h:    -');
    }
  });

  it('leaves old usage out of JSON when the live reading failed', async () => {
    seed([saved('one'), saved('two')]);
    const quotaOptions = { fetchFn: usageFetch([], { 'token-one': 500 }) };
    const json = async (run: () => Promise<void>) => {
      output = [];
      await run();
      return JSON.parse(stdout()).data;
    };

    const { accounts, quotaRefresh } = await json(() => listCommand({ json: true, quotaOptions }));
    expect(accounts[0].rateLimit).toBeUndefined();
    expect(accounts[0].quotaCheckedAt).toBeUndefined();
    expect(usedPercent(accounts[1])).toBe(65);
    expect(quotaRefresh.accounts[0]).toMatchObject({ ok: false, reason: 'network-error' });

    const current = await json(() => currentCommand({ json: true, quotaOptions }));
    expect(current.account.rateLimit).toBeUndefined();
    const details = await json(() => detailsCommand('one', { json: true, quotaOptions }));
    expect(details.account.rateLimit).toBeUndefined();

    // The saved reading itself is kept for --offline.
    const saves = await json(() => listCommand({ json: true, offline: true }));
    expect(usedPercent(saves.accounts[0])).toBe(20);
  });

  it('never shows a saved number as live when something changes during the reading', async () => {
    const during = (change: () => void): typeof fetch => {
      const answer = usageFetch();
      let changed = false;
      return (async (...args: Parameters<typeof fetch>) => {
        if (!changed) change();
        changed = true;
        return answer(...args);
      }) as typeof fetch;
    };

    // Another terminal switches: the account that was asked about is shown.
    seed([saved('one'), saved('two')]);
    let fetchFn = during(() => new RegistryManager().setActiveAccount('two'));
    await currentCommand({ quotaOptions: { fetchFn } });
    expect(stdout()).toContain('one@example.com');
    expect(stdout()).toContain('35% remaining');

    // The account gets a new sign-in, so the reading is not saved for it.
    seed([saved('one')]);
    fetchFn = during(() => {
      const next = saved('one');
      const token = next.credentials?.keychainPayload?.token;
      if (token) token.refresh_token = 'another-sign-in';
      seed([{ ...next, updatedAt: Date.now() }]);
    });
    output = [];
    await listCommand({ json: true, quotaOptions: { fetchFn } });
    const { accounts, quotaRefresh } = JSON.parse(stdout()).data;
    expect(accounts[0].rateLimit).toBeUndefined();
    expect(quotaRefresh.accounts[0].ok).toBe(false);
  });

  it('--offline makes no request, shows saved usage and says so', async () => {
    seed([saved('one')]);
    const calls: string[] = [];
    const quotaOptions = { fetchFn: usageFetch(calls) };

    await listCommand({ offline: true, quotaOptions });
    expect(row('one')).toContain('80%');
    expect(stdout()).toContain('Saved usage');
    await currentCommand({ offline: true, quotaOptions });
    await detailsCommand('one', { offline: true, quotaOptions });
    output = [];
    await listCommand({ offline: true, json: true, quotaOptions });
    expect(JSON.parse(stdout()).data.quotaRefresh).toEqual({
      attempted: false,
      offline: true,
      accounts: [],
    });
    expect(calls).toEqual([]);
  });

  it('opens the switch picker on live usage for every account', async () => {
    seed([saved('one'), saved('two'), saved('three')]);
    asTerminal();

    await switchCommand(undefined, {
      quotaOptions: { fetchFn: usageFetch([], { 'token-three': 500 }) },
    });

    const [opened] = picker.opened;
    expect(opened.accounts.slice(0, 2).map(usedPercent)).toEqual([65, 65]);
    expect(opened.failures).toEqual(new Map([['three', 'network-error']]));
    const menu = renderSelectMenu(opened.accounts, 'one', 0, '', '', 160, opened.failures);
    expect(menu).toContain('no answer');
    expect(menu).not.toContain('80%');
  });

  it('opens every other picker on live usage too', async () => {
    seed([saved('one'), saved('two')]);
    asTerminal();
    const quotaOptions = { fetchFn: usageFetch() };

    await switchCommand('example.com', { quotaOptions });
    await detailsCommand(undefined, { quotaOptions });
    await removeCommand([], { quotaOptions });

    expect(picker.opened).toHaveLength(3);
    for (const { accounts } of picker.opened) {
      expect(accounts.map(usedPercent)).toEqual([65, 65]);
    }
  });

  it('details asks once, not again for the account picked from a live list', async () => {
    seed([saved('one'), saved('two')]);
    asTerminal();
    picker.choose = 'two';
    const calls: string[] = [];

    await detailsCommand(undefined, { quotaOptions: { fetchFn: usageFetch(calls) } });

    const asked = (token: string) => calls.filter((call) => call === token).length;
    expect(asked('token-two')).toBe(asked('token-one'));
    expect(stdout()).toContain('35% remaining');
  });

  it('switch to a named account goes straight there with no request', async () => {
    seed([saved('one'), saved('two')]);
    const store = installNativeStoreDouble();
    const calls: string[] = [];
    try {
      await switchCommand('two', { quotaOptions: { fetchFn: usageFetch(calls) } });
      expect(store.stored?.token.access_token).toBe('token-two');
    } finally {
      store.restore();
    }
    expect(calls).toEqual([]);
    expect(picker.opened).toEqual([]);
  });

  it('auto ranks on live readings however recent the saved ones are', async () => {
    seed([saved('one'), saved('two')]);
    const calls: string[] = [];
    await autoCommand({ dryRun: true, json: true, quotaOptions: { fetchFn: usageFetch(calls) } });
    expect(new Set(calls)).toEqual(new Set(['token-one', 'token-two']));
    expect(JSON.parse(stdout()).data.ranking[0].headroom).toBeCloseTo(0.35);
  });

  it('names an account Google wants verified, and links to the page that does it', async () => {
    seed([saved('one'), saved('two')]);
    const url = 'https://accounts.google.com/v3/signin/continue?plt=abc&authuser=0';
    const refusal = (link: string) => ({
      error: {
        code: 403,
        status: 'PERMISSION_DENIED',
        message: 'Verify your account to continue.',
        details: [
          {
            '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
            reason: 'VALIDATION_REQUIRED',
            metadata: { validation_url: link },
          },
        ],
      },
    });
    const calls: string[] = [];
    const answer = (link: string) =>
      (async (input: string | URL | Request, init?: RequestInit) => {
        const token = new Headers(init?.headers).get('Authorization');
        if (token !== 'Bearer token-two' || String(input).includes('loadCodeAssist')) {
          return usageFetch()(input, init);
        }
        calls.push(String(input));
        return new Response(JSON.stringify(refusal(link)), { status: 403 });
      }) as unknown as typeof fetch;

    await listCommand({ quotaOptions: { fetchFn: answer(url) } });
    expect(row('two')).toContain('verify');
    expect(row('two')).not.toContain('80%');
    expect(errors.join()).toContain('agy-auth details');
    // The refusal is final: no mirror and no second contract is asked.
    expect(calls).toHaveLength(1);
    // It says nothing about the credential.
    expect(new RegistryManager().findAccount('two')?.status).toBe('valid');

    output = [];
    await detailsCommand('two', { quotaOptions: { fetchFn: answer(url) } });
    expect(stdout()).toContain(url);

    // Only a Google sign-in page is ever offered as a link to open.
    for (const bad of ['https://evil.example/', 'http://accounts.google.com/', 'javascript:1']) {
      output = [];
      await detailsCommand('two', { quotaOptions: { fetchFn: answer(bad) } });
      expect(stdout()).not.toContain(bad);
    }

    output = [];
    await listCommand({ json: true, quotaOptions: { fetchFn: answer(url) } });
    expect(JSON.parse(stdout()).data.quotaRefresh.accounts[1].reason).toBe('verification-required');
    expect(stdout()).not.toContain('accounts.google.com');
  });

  it('no longer has a separate way to ask for fresh numbers', async () => {
    for (const argv of [
      ['list', '--refresh'],
      ['list', '--check'],
      ['current', '--refresh'],
      ['details', '--refresh'],
    ]) {
      expect(await runCli(['node', 'agy-auth', ...argv])).toBe(2);
    }
  });
});
