import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { refreshUsage } from '../src/commands/refresh.js';
import { applyQuotaResults } from '../src/core/quota-apply.js';
import { QuotaClient, QuotaRefresh } from '../src/core/quota.js';
import { RegistryManager } from '../src/core/registry.js';
import { Account } from '../src/core/types.js';
import { setupTestEnvironment, TestEnv } from './test-utils.js';

const NOW = 1_700_000_000_000;
const NOW_SEC = Math.floor(NOW / 1000);

function oauthAccount(overrides: Partial<Account> = {}): Account {
  return {
    id: 'acc1',
    email: 'user@example.com',
    authType: 'oauth',
    status: 'valid',
    credentialSource: 'antigravity',
    credentials: {
      keychainPayload: {
        auth_method: 'consumer',
        token: {
          access_token: 'synthetic-access-token',
          refresh_token: 'synthetic-refresh-token',
          token_type: 'Bearer',
          expiry: new Date(NOW + 3_600_000).toISOString(),
        },
      },
    },
    createdAt: NOW - 86_400_000,
    updatedAt: NOW - 86_400_000,
    ...overrides,
  };
}

describe('Quota refresh outcomes', () => {
  let testEnv: TestEnv;

  beforeEach(() => {
    testEnv = setupTestEnvironment();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    testEnv.cleanup();
  });

  it('reports a failed refresh instead of presenting it as a reading', async () => {
    const account = oauthAccount({ alias: 'work' });
    vi.spyOn(QuotaClient, 'refreshAccountQuotas').mockResolvedValue(
      new Map<string, QuotaRefresh>([
        [
          account.id,
          {
            result: {
              accountId: account.id,
              observedUpdatedAt: account.updatedAt,
              ok: false,
              reason: 'network-error',
            },
          },
        ],
      ])
    );

    const outcome = await refreshUsage(new RegistryManager(), [account]);

    expect(outcome.summary.attempted).toBe(true);
    expect(outcome.summary.accounts).toEqual([
      { accountId: account.id, ok: false, reason: 'network-error' },
    ]);
    expect(outcome.warning).toMatch(/could not get live usage for work/i);
    expect(outcome.warning).toMatch(/network or service error/);
    expect(outcome.failures.get(account.id)).toBe('network-error');
  });

  it('does not let a failed refresh pass the cached reading off as current', async () => {
    const cached = {
      quotaCheckedAt: NOW - 3_600_000,
      rateLimit: {
        gemini: { rate5h: { usedPercent: 40, windowMinutes: 300, resetsAt: NOW_SEC - 60 } },
      },
    };
    const account = oauthAccount(cached);
    fs.writeFileSync(
      path.join(process.env.AGY_AUTH_HOME as string, 'registry.json'),
      `${JSON.stringify(
        {
          schemaVersion: 3,
          activeAccountId: account.id,
          previousAccountId: null,
          accounts: [account],
          settings: { defaultLocation: 'global' },
        },
        null,
        2
      )}\n`,
      { mode: 0o600 }
    );

    const registry = new RegistryManager();
    const applied = await applyQuotaResults(registry, [
      {
        result: {
          accountId: account.id,
          observedUpdatedAt: account.updatedAt,
          ok: false,
          reason: 'network-error',
        },
      },
    ]);

    expect(applied).toBe(0);
    const [stored] = new RegistryManager().getAccounts();
    expect(stored.quotaCheckedAt).toBe(cached.quotaCheckedAt);
    expect(stored.updatedAt).toBe(account.updatedAt);
  });
});
