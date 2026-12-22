import { readAntigravityToken } from './antigravity-store.js';
import { isEmail } from './credential-validation.js';
import { Discovery } from './discovery.js';
import { CliError, errorMessage, UsageError } from './errors.js';
import { ANTIGRAVITY_OAUTH_CLIENT, reusableRefreshToken } from './oauth-config.js';
import { RegistryManager } from './registry.js';
import { renewAccessToken } from './renew-token.js';
import { type Account, type KeychainPayload, needsSignIn } from './types.js';

interface ImportKeychainOAuthOptions {
  email?: string;
  alias?: string;
  project?: string;
  location?: string;
  model?: string;
  fetchFn?: typeof fetch;
  registry?: RegistryManager;
  /** Leave an account that already has a working sign-in as it is. */
  onlyIfNeeded?: boolean;
}

export type ImportKeychainOAuthResult =
  | {
      status: 'success';
      account: Account;
      isNew: boolean;
      derivedEmail: boolean;
      verifiedEmail: boolean;
    }
  | {
      status: 'needs_email';
      /** Why the identity is unknown: no answer at all, or a definite "not verified". */
      reason: 'unavailable' | 'unverified_identity';
    };

/**
 * The four distinguishable answers Google can give about a session.
 *
 * Collapsing them loses the difference between "this token is dead" and "we
 * could not ask right now", which decides whether it is safe to write anything.
 */
type GoogleIdentityOutcome =
  | { kind: 'verified'; email: string }
  | { kind: 'unverified'; email: string }
  | { kind: 'rejected'; status: number }
  | { kind: 'unavailable'; reason: string };

/**
 * Asks Google's userinfo endpoint who a given access token belongs to.
 * Does not require an OAuth client ID or client secret.
 */
async function fetchGoogleIdentity(
  accessToken: string,
  fetchFn: typeof fetch = fetch
): Promise<GoogleIdentityOutcome> {
  let res: Response;
  try {
    res = await fetchFn('https://www.googleapis.com/oauth2/v3/userinfo', {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(8000),
    });
  } catch (error: unknown) {
    return {
      kind: 'unavailable',
      reason: errorMessage(error),
    };
  }

  // 401/403 are decisive: the credential itself was refused.
  if (res.status === 401 || res.status === 403) {
    return { kind: 'rejected', status: res.status };
  }
  if (!res.ok) {
    return { kind: 'unavailable', reason: `userinfo responded with HTTP ${res.status}` };
  }

  let data: { email?: string; email_verified?: boolean };
  try {
    data = (await res.json()) as { email?: string; email_verified?: boolean };
  } catch {
    return { kind: 'unavailable', reason: 'userinfo returned a malformed response body' };
  }

  const email = typeof data.email === 'string' ? data.email.trim() : '';
  if (!isEmail(email)) {
    return { kind: 'unavailable', reason: 'userinfo returned no usable email address' };
  }

  return data.email_verified === true ? { kind: 'verified', email } : { kind: 'unverified', email };
}

/**
 * Imports an active Antigravity session from the composite token store into the local registry.
 * Safely preserves existing refresh tokens and stable metadata without mutating external state.
 */
export async function importKeychainOAuth(
  options: ImportKeychainOAuthOptions = {}
): Promise<ImportKeychainOAuthResult> {
  const tokenState = readAntigravityToken();
  if (tokenState.status === 'unsupported') {
    throw new CliError(
      "No Antigravity token-file session was found. This platform's native OS keyring is not supported by agy-auth; run `agy-auth login` instead.",
      'unsupported_platform',
      1
    );
  }
  if (tokenState.status === 'missing') {
    throw new CliError(
      'No active Antigravity sign-in was found. Sign in through Antigravity, then rerun this command.',
      'not_found',
      1
    );
  }
  if (tokenState.status === 'error' || !tokenState.payload) {
    throw new CliError(
      `Antigravity session store read error: ${tokenState.warning || 'Failed to read token payload.'}`,
      'session_store_error',
      1
    );
  }

  const payload = tokenState.payload;
  const fetchFn = options.fetchFn || fetch;

  // An access token lasts about an hour, so a refused one is the ordinary state
  // of a session at rest. Only a refusal to renew it means the sign-in is dead.
  let token = payload.token;
  let identity: GoogleIdentityOutcome = token.access_token
    ? await fetchGoogleIdentity(token.access_token, fetchFn)
    : { kind: 'unavailable', reason: 'the session carries no access token' };
  if (identity.kind === 'rejected') {
    const renewed = await renewAccessToken(token, ANTIGRAVITY_OAUTH_CLIENT, {
      fetchFn,
      timeoutMs: 8000,
    });
    if (renewed === 'unreachable') {
      identity = { kind: 'unavailable', reason: 'the sign-in could not be renewed right now' };
    } else if (renewed) {
      token = renewed;
      identity = await fetchGoogleIdentity(token.access_token, fetchFn);
    }
  }

  if (identity.kind === 'rejected') {
    throw new CliError(
      `Google rejected the active Antigravity session (HTTP ${identity.status}). ` +
        'Sign in again in Antigravity, then rerun this command.',
      'session_rejected',
      1,
      { status: identity.status }
    );
  }

  const liveEmail = identity.kind === 'unavailable' ? null : identity.email;
  const emailVerified = identity.kind === 'verified';

  let finalEmail: string | undefined;
  let isDerived = false;
  let isVerified = false;

  if (options.email) {
    const trimmed = options.email.trim();
    if (!isEmail(trimmed)) {
      throw new UsageError(`Invalid OAuth email address '${options.email}'.`);
    }
    // Google's answer is authoritative. A supplied email that contradicts it
    // would file this session under the wrong account, so stop before any write.
    if (liveEmail && liveEmail.toLowerCase() !== trimmed.toLowerCase()) {
      throw new CliError(
        `The active Antigravity session belongs to ${liveEmail}, not ${trimmed}. ` +
          'Rerun without --email to save the signed-in account, or sign in as ' +
          `${trimmed} in Antigravity first.`,
        'identity_mismatch',
        1,
        { supplied: trimmed, verified: liveEmail }
      );
    }
    finalEmail = trimmed;
    isVerified = Boolean(liveEmail) && emailVerified;
  } else if (liveEmail && emailVerified) {
    finalEmail = liveEmail;
    isDerived = true;
    isVerified = true;
  }

  const settings = Discovery.readAntigravitySettings();
  const defaultProject = settings?.gcp?.project;
  const defaultLocation = settings?.gcp?.location;

  if (!finalEmail) {
    return {
      status: 'needs_email',
      reason: identity.kind === 'unverified' ? 'unverified_identity' : 'unavailable',
    };
  }

  const registry = options.registry || new RegistryManager();
  const accounts = registry.getAccounts();
  const existing = accounts.find(
    (a) => a.authType === 'oauth' && a.email.toLowerCase() === finalEmail.toLowerCase()
  );

  if (options.onlyIfNeeded && existing && !needsSignIn(existing)) {
    return {
      status: 'success',
      account: existing,
      isNew: false,
      derivedEmail: isDerived,
      verifiedEmail: isVerified,
    };
  }

  // A native session is always Antigravity's own client.
  const refreshToken =
    token.refresh_token || reusableRefreshToken(existing, ANTIGRAVITY_OAUTH_CLIENT.clientId);

  const mergedPayload: KeychainPayload = {
    auth_method: payload.auth_method || 'consumer',
    token: {
      access_token: token.access_token,
      token_type: token.token_type || 'Bearer',
      refresh_token: refreshToken,
      expiry: token.expiry,
    },
  };

  if (existing && !isVerified) {
    const stored = existing.credentials?.keychainPayload;
    const unchanged =
      stored?.token?.access_token === mergedPayload.token.access_token &&
      stored?.token?.refresh_token === mergedPayload.token.refresh_token &&
      stored?.token?.expiry === mergedPayload.token.expiry;

    // Re-importing the very same session changes nothing, so let it through.
    // Anything else would file an unattributable session under this account and
    // leave the account's earlier 'valid' verdict standing over new credentials.
    if (!unchanged) {
      const cause =
        identity.kind === 'unavailable'
          ? `identity check unavailable: ${identity.reason}`
          : 'Google reports the address as unverified';

      throw new CliError(
        `Could not confirm that the active Antigravity session belongs to ${finalEmail}, ` +
          `so the saved account was left unchanged (${cause}). ` +
          'Retry when the identity can be checked.',
        'verification_required',
        1,
        { email: finalEmail, reason: identity.kind }
      );
    }

    return {
      status: 'success',
      account: existing,
      isNew: false,
      derivedEmail: isDerived,
      verifiedEmail: false,
    };
  }

  const status = isVerified ? 'valid' : 'unverified';
  const verification = isVerified ? { checkedAt: Date.now(), source: 'userinfo' } : undefined;

  const account = registry.addOrUpdateAccount({
    email: finalEmail,
    alias: options.alias !== undefined ? options.alias.trim() || undefined : existing?.alias,
    authType: 'oauth',
    // This session came out of the Antigravity store, so Antigravity issued it.
    credentialSource: 'antigravity',
    status,
    verification,
    gcpProject:
      options.project !== undefined
        ? options.project.trim() || undefined
        : existing?.gcpProject || defaultProject,
    gcpLocation:
      options.location !== undefined
        ? options.location.trim() || undefined
        : existing?.gcpLocation || defaultLocation,
    // The project belongs to this account, but the model selected in Antigravity
    // is the user's current choice: saving it would make every later switch
    // put this snapshot back over whatever they pick next.
    model: options.model !== undefined ? options.model.trim() || undefined : existing?.model,
    credentials: {
      keychainPayload: mergedPayload,
    },
  });

  return {
    status: 'success',
    account,
    isNew: !existing,
    derivedEmail: isDerived,
    verifiedEmail: isVerified,
  };
}

/**
 * Save the sign-in Antigravity holds before a switch overwrites it.
 *
 * The user may have signed in to another account inside Antigravity, and that
 * copy is then the only one. A session agy-auth already has costs no request.
 * Either way the account it belongs to becomes the one in use, so `switch -`
 * returns to where Antigravity really was. Returns a warning when the session
 * could not be saved.
 */
export async function saveLiveSession(
  registry: RegistryManager,
  fetchFn?: typeof fetch
): Promise<string | undefined> {
  const live = readAntigravityToken().payload?.token;
  if (!live) return undefined;

  const owner = registry.getAccounts().find((account) => {
    const saved = account.credentials?.keychainPayload?.token;
    return (
      saved !== undefined &&
      (saved.refresh_token || saved.access_token) === (live.refresh_token || live.access_token)
    );
  });
  if (owner) {
    registry.setActiveAccount(owner.id);
    return undefined;
  }

  try {
    const result = await importKeychainOAuth({ registry, fetchFn, onlyIfNeeded: true });
    if (result.status === 'success') {
      registry.setActiveAccount(result.account.id);
      return undefined;
    }
  } catch (error: unknown) {
    if (!(error instanceof CliError)) throw error;
  }
  return 'Could not save the sign-in Antigravity was using, because Google did not confirm which account it belongs to. Sign in to that account again to use it.';
}
