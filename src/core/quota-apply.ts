import { QuotaRefresh } from './quota.js';
import { RegistryManager, clone } from './registry.js';
import { Account, Registry } from './types.js';

/** Quota-derived state worth persisting for this account, if any. */
function hasApplicableQuotaState(refresh: QuotaRefresh): boolean {
  const { result, tokenUpdate } = refresh;
  return Boolean(
    result.rateLimit !== undefined ||
      result.quotaCheckedAt !== undefined ||
      result.plan !== undefined ||
      result.discoveredProject !== undefined ||
      result.status !== undefined ||
      tokenUpdate
  );
}

/**
 * Write only quota-derived fields onto an account. Credentials, aliases, models
 * and every other account setting are left exactly as the user configured them.
 */
function writeQuotaState(account: Account, refresh: QuotaRefresh): boolean {
  const { result, tokenUpdate } = refresh;
  let changed = false;

  if (result.rateLimit !== undefined) {
    account.rateLimit = clone(result.rateLimit);
    changed = true;
  }
  if (result.quotaCheckedAt !== undefined) {
    account.quotaCheckedAt = result.quotaCheckedAt;
    changed = true;
  }
  if (result.plan !== undefined && result.plan !== account.plan) {
    account.plan = result.plan;
    changed = true;
  }
  // Discovery fills a gap; it never overrides a project the user set.
  if (result.discoveredProject !== undefined && !account.gcpProject) {
    account.gcpProject = result.discoveredProject;
    changed = true;
  }
  if (result.status !== undefined && result.status !== account.status) {
    account.status = result.status;
    changed = true;
  }
  if (tokenUpdate && account.credentials?.keychainPayload) {
    account.credentials.keychainPayload.token = { ...tokenUpdate.token };
    changed = true;
  }

  return changed;
}

/**
 * True while the account still holds the sign-in the reading was taken with. A
 * rename or a switch in the meantime does not make the reading any less true.
 */
function sameSignIn(account: Account, { result, observedToken }: QuotaRefresh): boolean {
  const stored = account.credentials?.keychainPayload?.token;
  const observed = observedToken?.token;
  if (!stored || !observed) return account.updatedAt === result.observedUpdatedAt;
  return (
    (stored.refresh_token || stored.access_token) ===
    (observed.refresh_token || observed.access_token)
  );
}

/**
 * Apply one quota result to a registry draft. `updatedAt` is left alone: a
 * switch checks it to detect changes to the account, and a reading is not one.
 */
export function applyQuotaResult(draft: Registry, refresh: QuotaRefresh): boolean {
  const account = draft.accounts.find((a) => a.id === refresh.result.accountId);
  if (!account) return false;
  return sameSignIn(account, refresh) && writeQuotaState(account, refresh);
}

/**
 * Persist quota results in one locked batch. Routine cache refreshes take no
 * backup: they would otherwise rotate the managed backup set on every `list`.
 */
export async function applyQuotaResults(
  registry: RegistryManager,
  refreshes: QuotaRefresh[]
): Promise<number> {
  const pending = refreshes.filter(hasApplicableQuotaState);
  if (pending.length === 0) return 0;

  return registry.mutate((draft) =>
    pending.reduce((applied, refresh) => applied + (applyQuotaResult(draft, refresh) ? 1 : 0), 0)
  );
}
