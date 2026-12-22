import { applyQuotaResults } from '../core/quota-apply.js';
import {
  QuotaClient,
  QuotaFailureReason,
  QuotaOptions,
  QuotaRefresh,
  QuotaRefreshSummary,
  summarizeQuotaRefresh,
} from '../core/quota.js';
import { RegistryManager } from '../core/registry.js';
import { Account } from '../core/types.js';
import { UsageFailures } from '../ui/format.js';
import { colors } from '../ui/theme.js';
import { promptSelectAccount } from '../ui/tui.js';

const REASON_TEXT: Record<QuotaFailureReason, string> = {
  'not-applicable': 'no usable OAuth token on the account',
  'native-refresh-required': 'the sign-in expired; run `agy-auth login` to renew it',
  'token-expired': 'the sign-in expired; run `agy-auth login` to renew it',
  'scope-insufficient': 'the sign-in is missing required scopes; run `agy-auth login` to renew it',
  'auth-failed': 'the sign-in was rejected; run `agy-auth login` to renew it',
  'verification-required':
    'Google wants the account verified first; `agy-auth details <account>` shows the link',
  'quota-unavailable': 'the service did not return recognized quota data',
  'network-error': 'network or service error',
};

/** The flags every command that shows usage takes. */
export interface UsageOptions {
  json?: boolean;
  /** Show saved usage and make no request. */
  offline?: boolean;
  quotaOptions?: QuotaOptions;
}

export interface UsageRefresh {
  summary: QuotaRefreshSummary;
  /** Accounts with no current reading, which must not be shown with their old one. */
  failures: UsageFailures;
  /** Google's verification page, by account ID, for accounts it wants verified. */
  verifyUrls: ReadonlyMap<string, string>;
  /**
   * One concise warning, without a `Warning:` prefix. Accounts that need a new
   * sign-in are left out when several were read: their row already says so.
   */
  warning?: string;
}

function describeFailures(accounts: Account[], refreshes: QuotaRefresh[]): string | undefined {
  const failed = refreshes.filter(
    ({ result }) => !result.ok && (refreshes.length === 1 || result.status === undefined)
  );
  if (failed.length === 0) return undefined;

  const reasons = new Set(
    failed.map(({ result }) => REASON_TEXT[result.reason ?? 'network-error'])
  );
  const account = accounts.find((a) => a.id === failed[0].result.accountId);
  const who =
    failed.length === 1
      ? account?.alias || account?.email
      : `${failed.length} of ${refreshes.length} accounts`;
  return `Could not get live usage for ${who} (${[...reasons].join('; ')}).`;
}

/** A transient line on stderr, so a pause before the table is explained. */
function showProgress(count: number): () => void {
  if (!process.stderr.isTTY) return () => {};
  process.stderr.write(
    colors.dim(`  Fetching latest usage for ${count} account${count === 1 ? '' : 's'}...`)
  );
  return () => process.stderr.write('\r\x1b[2K');
}

/**
 * Read live usage for the given accounts and save it.
 *
 * Every command that shows usage goes through here first, so the numbers on
 * screen are always from now. Failures are reported, never thrown. Only OAuth
 * accounts have live usage; nothing else is contacted.
 */
export async function refreshUsage(
  registry: RegistryManager,
  accounts: Account[],
  options: UsageOptions = {}
): Promise<UsageRefresh> {
  const targets = options.offline ? [] : accounts.filter((a) => a.authType === 'oauth');
  if (targets.length === 0) {
    return {
      summary: summarizeQuotaRefresh(Boolean(options.offline), []),
      failures: new Map(),
      verifyUrls: new Map(),
    };
  }

  const clearProgress = options.json ? () => {} : showProgress(targets.length);
  let refreshes: QuotaRefresh[];
  try {
    refreshes = [
      ...(await QuotaClient.refreshAccountQuotas(targets, options.quotaOptions)).values(),
    ];
  } finally {
    clearProgress();
  }
  await applyQuotaResults(registry, refreshes);

  // A reading is not saved for an account that was signed in again meanwhile.
  // What is saved for it is then an old number, not the answer.
  const stored = new Map(registry.getAccounts().map((a) => [a.id, a.quotaCheckedAt ?? 0]));
  refreshes = refreshes.map((refresh) => {
    const { accountId, observedUpdatedAt, ok, quotaCheckedAt = 0 } = refresh.result;
    if (!ok || (stored.get(accountId) ?? 0) >= quotaCheckedAt) return refresh;
    return { result: { accountId, observedUpdatedAt, ok: false, reason: 'network-error' } };
  });

  const warning = describeFailures(targets, refreshes);
  return {
    summary: summarizeQuotaRefresh(false, refreshes),
    failures: new Map(
      refreshes
        .filter(({ result }) => !result.ok)
        .map(({ result }) => [result.accountId, result.reason ?? 'network-error'])
    ),
    verifyUrls: new Map(
      refreshes.flatMap(({ result, verifyUrl }) =>
        verifyUrl ? [[result.accountId, verifyUrl]] : []
      )
    ),
    ...(warning ? { warning } : {}),
  };
}

/**
 * The account without its saved usage when no live reading replaced it. A
 * script reading `rateLimit` must not take an old number for the current one.
 */
export function withCurrentUsage(account: Account, { failures }: UsageRefresh): Account {
  if (!failures.has(account.id)) return account;
  return { ...account, rateLimit: undefined, quotaCheckedAt: undefined };
}

export function printWarning(warning: string | undefined): void {
  if (warning) console.error(colors.yellow(`  Warning: ${warning}`));
}

/** Let the user pick one of `accounts` from a table of their live usage. */
export async function pickAccount(
  registry: RegistryManager,
  accounts: Account[],
  message: string,
  options: UsageOptions = {}
): Promise<{ account: Account; usage: UsageRefresh } | null> {
  const usage = await refreshUsage(registry, accounts, options);
  printWarning(usage.warning);

  const { accounts: fresh, activeAccountId } = registry.getRegistry();
  const ids = new Set(accounts.map((a) => a.id));
  const account = await promptSelectAccount(
    fresh.filter((a) => ids.has(a.id)),
    activeAccountId,
    message,
    { failures: usage.failures }
  );
  return account ? { account, usage } : null;
}
