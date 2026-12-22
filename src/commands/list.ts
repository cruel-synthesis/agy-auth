import { RegistryManager } from '../core/registry.js';
import { sanitizeAccounts } from '../core/types.js';
import { printJsonResult } from '../ui/format.js';
import { renderAccountsTable } from '../ui/table.js';
import { colors } from '../ui/theme.js';
import { UsageOptions, printWarning, refreshUsage, withCurrentUsage } from './refresh.js';

interface ListOptions extends UsageOptions {
  active?: boolean;
}

export async function listCommand(options: ListOptions): Promise<void> {
  const registry = new RegistryManager();
  const { accounts: saved, activeAccountId } = registry.getRegistry();
  const asked = options.active ? saved.filter((a) => a.id === activeAccountId) : saved;
  const usage = await refreshUsage(registry, asked, options);

  // Re-read: the refresh has just saved what it found. An account that appeared
  // meanwhile was not asked about, so it has nothing current to show.
  const fresh = registry.getRegistry();
  const accounts = fresh.accounts.filter((a) => asked.some(({ id }) => id === a.id));

  if (options.json) {
    printJsonResult('list', {
      activeAccountId: fresh.activeAccountId,
      total: accounts.length,
      accounts: sanitizeAccounts(accounts.map((a) => withCurrentUsage(a, usage))),
      quotaRefresh: usage.summary,
    });
    return;
  }

  // An --active filter matching nothing is not an empty registry, and the table
  // renderer sees only the filtered list, so it reports one as the other.
  if (options.active && accounts.length === 0 && fresh.accounts.length > 0) {
    console.log(
      `\n  No active account. Run ${colors.cyan('agy-auth switch <account>')} to select one.\n`
    );
    return;
  }

  printWarning(usage.warning);
  console.log(renderAccountsTable(accounts, fresh.activeAccountId, undefined, usage.failures));
  if (options.offline && accounts.length > 0) {
    console.log(colors.dim('  Saved usage. Run without --offline for the latest.\n'));
  }
}
