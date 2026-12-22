import { RegistryManager } from '../core/registry.js';
import { sanitizeAccount } from '../core/types.js';
import {
  detailLine,
  formatAccountShort,
  formatAuthType,
  formatStatus,
  formatTimeAgo,
  NO_ACCOUNTS,
  printJsonResult,
  quotaSummaryLines,
} from '../ui/format.js';
import { colors } from '../ui/theme.js';
import { UsageOptions, printWarning, refreshUsage, withCurrentUsage } from './refresh.js';

export async function currentCommand(options: UsageOptions = {}): Promise<void> {
  const registry = new RegistryManager();
  const saved = registry.getActiveAccount();
  const usage = await refreshUsage(registry, saved ? [saved] : [], options);
  // The account that was asked about, even if another terminal switched since.
  const active = saved && registry.findAccount(saved.id);

  if (options.json) {
    printJsonResult('current', {
      account: active ? sanitizeAccount(withCurrentUsage(active, usage)) : null,
      quotaRefresh: usage.summary,
    });
    return;
  }

  if (!active) {
    console.log(
      registry.getAccounts().length === 0
        ? NO_ACCOUNTS
        : 'No active account. Run `agy-auth switch` to choose one.'
    );
    return;
  }

  printWarning(usage.warning);
  const lines = [
    detailLine('Account', colors.bold(colors.green(formatAccountShort(active)))),
    detailLine('Auth method', formatAuthType(active.authType)),
    detailLine('Status', formatStatus(active.status, true)),
    ...quotaSummaryLines(active, {
      failed: usage.failures.has(active.id),
      verifyUrl: usage.verifyUrls.get(active.id),
    }),
  ];
  if (active.lastUsedAt) lines.push(detailLine('Last active', formatTimeAgo(active.lastUsedAt)));
  console.log(lines.join('\n'));

  // Project and model are configuration rather than
  // status, so they live in `details`. Point there only when this account
  // actually carries some, otherwise the hint is noise.
  if (active.gcpProject || active.model) {
    console.log(colors.dim('\nRun `agy-auth details` for project and model.'));
  }
}
