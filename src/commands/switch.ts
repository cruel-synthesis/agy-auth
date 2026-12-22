import { applyEnvCommand } from '../core/env-vars.js';
import {
  AccountNotFoundError,
  AmbiguousSelectorError,
  CliError,
  UsageError,
} from '../core/errors.js';
import { saveLiveSession } from '../core/keychain-import.js';
import { RegistryManager } from '../core/registry.js';
import { Switcher } from '../core/switcher.js';
import { Account, needsSignIn } from '../core/types.js';
import { formatAccountShort, NO_ACCOUNTS, printJsonResult } from '../ui/format.js';
import { colors } from '../ui/theme.js';
import { UsageOptions, pickAccount } from './refresh.js';

export async function switchCommand(query?: string, options: UsageOptions = {}): Promise<void> {
  const registry = new RegistryManager();
  const accounts = registry.getAccounts();

  if (accounts.length === 0) {
    throw new CliError(NO_ACCOUNTS, 'no_accounts');
  }

  let target: Account | null = null;
  let unsaved: string | undefined;
  const saveLive = () =>
    saveLiveSession(registry, {
      offline: options.offline,
      fetchFn: options.quotaOptions?.fetchFn,
    });

  if (query === '-') {
    // "Back" depends on where Antigravity is now, which the user may have changed.
    if (registry.getActiveAccount()?.authType === 'oauth') unsaved = await saveLive();
    const prev = registry.getPreviousAccount();
    if (!prev) {
      throw new CliError('No previous account recorded.', 'no_previous_account');
    }
    target = prev;
  } else if (query?.trim()) {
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
      target = picked.account;
    } else {
      target = matches[0];
    }
  } else if (!process.stdout.isTTY || options.json) {
    throw new UsageError(
      'Account selector required in non-interactive mode. Usage: agy-auth switch <account>'
    );
  } else {
    const picked = await pickAccount(registry, accounts, 'Select account to activate:', options);
    if (!picked) return;
    target = picked.account;
  }

  // Only a Google account replaces Antigravity's sign-in.
  if (target.authType === 'oauth') unsaved ??= await saveLive();
  const result = Switcher.switchAccount(target);
  // Switching is still allowed: the user may be about to sign in again.
  const warnings = [...(unsaved ? [unsaved] : []), ...(result.warnings ?? [])];
  if (needsSignIn(result.currentAccount)) {
    warnings.push(
      result.currentAccount.authType === 'oauth'
        ? `${formatAccountShort(result.currentAccount)} needs a sign-in; run \`agy-auth login\` to renew it, then switch to it again.`
        : `${formatAccountShort(result.currentAccount)} was rejected; add it again with a working credential.`
    );
  }

  if (options.json) {
    printJsonResult('switch', {
      previousAccount: result.previousAccount,
      currentAccount: result.currentAccount,
      antigravityUpdated: result.antigravityUpdated,
      adcUpdated: result.adcUpdated,
      requiresShellUpdate: result.requiresShellUpdate,
      managedEnvVars: result.managedEnvVars,
      warnings: warnings.length > 0 ? warnings : undefined,
    });
    return;
  }

  for (const warning of warnings) {
    console.error(colors.yellow(`  Warning: ${warning}`));
  }

  console.log(`\n  Switched to ${colors.green(formatAccountShort(result.currentAccount))}`);
  if (result.requiresShellUpdate) {
    console.log(`  ${colors.dim('To apply environment changes to your current shell session:')}`);
    console.log(`    ${colors.cyan(applyEnvCommand())}\n`);
  }
}
