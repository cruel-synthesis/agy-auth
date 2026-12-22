import { VERSION } from '../version.js';
import { OAUTH_TOKEN_ENDPOINT, type OAuthClientConfig } from './oauth-config.js';
import { type KeychainPayload, isRecord } from './types.js';

export type StoredToken = KeychainPayload['token'];

export function nonEmptyString(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLength) return undefined;
  return trimmed;
}

/**
 * Exchange a refresh token for a fresh access token with the client that issued
 * it. Returns null when Google refuses, and 'unreachable' when nothing Google
 * said settles it: a proxy page or a stalled body is not a verdict on the
 * credential, and treating it as one would tell the user to sign in again.
 */
export async function renewAccessToken(
  stored: StoredToken,
  client: OAuthClientConfig,
  options: { fetchFn: typeof fetch; timeoutMs: number; now?: () => number }
): Promise<StoredToken | 'unreachable' | null> {
  const refreshToken = stored.refresh_token;
  if (!refreshToken) return null;
  if (options.timeoutMs <= 0) return 'unreachable';

  const params = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: client.clientId,
  });
  if (client.clientSecret) params.set('client_secret', client.clientSecret);

  try {
    const response = await options.fetchFn(OAUTH_TOKEN_ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
        'User-Agent': `agy-auth/${VERSION}`,
      },
      body: params.toString(),
      signal: AbortSignal.timeout(options.timeoutMs),
    });
    if (response.status === 400 || response.status === 401) return null;
    if (!response.ok) return 'unreachable';

    const data: unknown = await response.json();
    const accessToken = isRecord(data) ? nonEmptyString(data.access_token, 8192) : undefined;
    if (!isRecord(data) || !accessToken) return 'unreachable';

    const expiresIn =
      typeof data.expires_in === 'number' && Number.isFinite(data.expires_in) && data.expires_in > 0
        ? data.expires_in
        : 3600;

    return {
      access_token: accessToken,
      // Honour a rotated refresh token when Google returns one.
      refresh_token: nonEmptyString(data.refresh_token, 8192) ?? refreshToken,
      token_type: nonEmptyString(data.token_type, 64) ?? stored.token_type ?? 'Bearer',
      expiry: new Date((options.now ?? Date.now)() + expiresIn * 1000).toISOString(),
    };
  } catch {
    return 'unreachable';
  }
}
