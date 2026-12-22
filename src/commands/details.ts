import { AccountNotFoundError, AmbiguousSelectorError, UsageError } from '../core/errors.js';
import { RegistryManager } from '../core/registry.js';
import { Account, sanitizeAccount } from '../core/types.js';
import {
  detailLine,
  formatAccountShort,
  formatAuthType,
  formatDay,
  formatStatus,
  formatTimeAgo,
  NO_ACCOUNTS,
  printJsonResult,
  quotaSummaryLines,
} from '../ui/format.js';
import { colors } from '../ui/theme.js';
import {
  UsageOptions,
  UsageRefresh,
  pickAccount,
  printWarning,
  refreshUsage,
  withCurrentUsage,
} from './refresh.js';

function renderAccountDetails(account: Account, isActive: boolean, usage: UsageRefresh): void {
  const activeBadge = isActive ? colors.green(' (Active Account)') : '';
  const lines = [
    detailLine('Account', `${colors.cyanBold(formatAccountShort(account))}${activeBadge}`),
    detailLine('Auth method', formatAuthType(account.authType)),
    detailLine('Status', formatStatus(account.status, isActive)),
    detailLine(
      'GCP project',
      `${account.gcpProject || colors.dim('Not set')}${account.gcpLocation ? ` (${account.gcpLocation})` : ''}`
    ),
    detailLine(
      'Model',
      `${account.model || colors.dim('Not set')}${account.reasoningEffort ? ` [Effort: ${account.reasoningEffort}]` : ''}`
    ),
    ...quotaSummaryLines(account, {
      failed: usage.failures.has(account.id),
      verifyUrl: usage.verifyUrls.get(account.id),
    }),
  ];
  if (account.lastUsedAt) lines.push(detailLine('Last active', formatTimeAgo(account.lastUsedAt)));
  lines.push(detailLine('Added', formatDay(new Date(account.createdAt))));
  console.log(lines.join('\n'));
}

export async function detailsCommand(query?: string, options: UsageOptions = {}): Promise<void> {
  const registry = new RegistryManager();
  const accounts = registry.getAccounts();
  const active = registry.getActiveAccount();

  if (accounts.length === 0) {
    if (options.json) {
      printJsonResult('details', {
        account: null,
        quotaRefresh: (await refreshUsage(registry, [], options)).summary,
      });
      return;
    }
    console.log(NO_ACCOUNTS);
    return;
  }

  let target: Account;
  // Set when a picker has already read the account's live usage.
  let usage: UsageRefresh | undefined;

  if (query?.trim()) {
    const matches = registry.findAccounts(query);
    if (matches.length === 0) {
      throw new AccountNotFoundError(query);
    }
    if (matches.length > 1) {
      if (!process.stdout.isTTY || options.json) {
        throw new AmbiguousSelectorError(
          query,
          matches.map((m) => m.alias || m.email)
        );
      }
      const picked = await pickAccount(
        registry,
        matches,
        `Multiple accounts matched '${query}'. Select one:`,
        options
      );
      if (!picked) return;
      ({ account: target, usage } = picked);
    } else {
      target = matches[0];
    }
  } else if (!process.stdout.isTTY || options.json) {
    if (!active) {
      throw new UsageError('No account is selected; provide an account selector.');
    }
    target = active;
  } else {
    const picked = await pickAccount(
      registry,
      accounts,
      'Select account to view details:',
      options
    );
    if (!picked) return;
    ({ account: target, usage } = picked);
  }

  if (!usage) {
    usage = await refreshUsage(registry, [target], options);
    printWarning(options.json ? undefined : usage.warning);
    target = registry.findAccount(target.id) || target;
  }

  const isActive = target.id === active?.id;

  if (options.json) {
    printJsonResult('details', {
      account: sanitizeAccount(withCurrentUsage(target, usage)),
      isActive,
      quotaRefresh: usage.summary,
    });
    return;
  }

  renderAccountDetails(target, isActive, usage);
}
