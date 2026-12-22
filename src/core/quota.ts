import {
  ANTIGRAVITY_OAUTH_CLIENT,
  type OAuthClientConfig,
  getOAuthClientConfig,
} from './oauth-config.js';
import { type StoredToken, nonEmptyString, renewAccessToken } from './renew-token.js';
import {
  Account,
  AccountStatus,
  ModelRateLimits,
  RateLimitSnapshot,
  RateLimitSnapshotSchema,
  RateLimitWindow,
  WINDOW_MINUTES_5H,
  WINDOW_MINUTES_WEEKLY,
  isRecord,
} from './types.js';

/**
 * Live plan and quota reporting against the Antigravity Cloud Code contracts.
 *
 * EXPERIMENTAL: these are undocumented `v1internal` endpoints observed from the
 * Antigravity client. They can change or disappear without notice; every failure
 * mode here ends in a reason rather than in a wrong number.
 *
 * Endpoint set and the `loadCodeAssist` project-discovery step were derived from
 * ag-multi-account-switchboard (MIT); see THIRD_PARTY_NOTICES.md, as are the
 * fallback project ID and Antigravity's client identity. Unlike that reference,
 * an unrecognized response shape is treated as a failure, not as no quota.
 */

const QUOTA_SUMMARY_ENDPOINTS = [
  'https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary',
  'https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary',
] as const;

const RETRIEVE_USER_QUOTA_ENDPOINTS = [
  'https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuota',
  'https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuota',
] as const;

const LOAD_CODE_ASSIST_ENDPOINTS = [
  'https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist',
  'https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist',
] as const;

/**
 * The client string Antigravity itself sends.
 *
 * These are Antigravity's private endpoints and they answer Antigravity alone.
 * Asked under any other name they report the individual tier as
 * `UNSUPPORTED_CLIENT`, name no plan and no project, and then refuse every
 * quota call with `SUBSCRIPTION_REQUIRED` - not because the account lacks a
 * subscription but because the caller is not the product it belongs to. These
 * are Antigravity's own credentials asking after their own account, so they ask
 * under Antigravity's name.
 */
const ANTIGRAVITY_USER_AGENT = 'Antigravity/4.1.29 Chrome/132.0.6834.160 Electron/39.2.3';

const DEFAULT_QUOTA_DEADLINE_MS = 15_000;
const DEFAULT_QUOTA_REQUEST_TIMEOUT_MS = 8_000;
export const QUOTA_REFRESH_CONCURRENCY = 8;
const TOKEN_REFRESH_BUFFER_SECONDS = 300;

export type QuotaFailureReason =
  | 'not-applicable'
  | 'token-expired'
  /** agy-auth holds no client authorised to refresh these credentials. */
  | 'native-refresh-required'
  | 'scope-insufficient'
  | 'auth-failed'
  /** Google wants the account verified in a browser before it answers for it. */
  | 'verification-required'
  | 'quota-unavailable'
  | 'network-error';

/**
 * Outcome of one account's quota refresh. Deliberately secret-free: safe to log,
 * serialize into the JSON envelope, or attach to a diagnostic.
 */
interface QuotaResult {
  accountId: string;
  /** `updatedAt` observed before any network activity, for optimistic concurrency. */
  observedUpdatedAt: number;
  ok: boolean;
  reason?: QuotaFailureReason;
  plan?: string;
  rateLimit?: RateLimitSnapshot;
  /** Epoch milliseconds of the last successful live quota fetch. */
  quotaCheckedAt?: number;
  /** Project discovered via loadCodeAssist when the account had none configured. */
  discoveredProject?: string;
  /** Set only when the outcome is decisive enough to assert a credential status. */
  status?: AccountStatus;
}

/**
 * Carrier for an OAuth token, kept out of {@link QuotaResult} so no code
 * path can serialize a credential by accident.
 */
export class TokenUpdate {
  constructor(public readonly token: StoredToken) {}

  public toJSON(): string {
    return '[redacted]';
  }

  public toString(): string {
    return '[redacted]';
  }
}

export interface QuotaRefresh {
  result: QuotaResult;
  tokenUpdate?: TokenUpdate;
  /** The credential the reading was taken with, so it is only saved to that one. */
  observedToken?: TokenUpdate;
  /** Google's page for verifying the account. Shown to the user, never saved. */
  verifyUrl?: string;
}

export interface QuotaOptions {
  fetchFn?: typeof fetch;
  /** Current time in epoch milliseconds. */
  now?: () => number;
  /** Total bounded budget for one account across every request it makes. */
  deadlineMs?: number;
  /** Per-request ceiling, further clamped by the remaining total budget. */
  requestTimeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

export interface QuotaRefreshSummary {
  attempted: boolean;
  offline: boolean;
  accounts: { accountId: string; ok: boolean; reason?: QuotaFailureReason }[];
}

type QuotaFamily = 'gemini' | 'claude';
type QuotaWindow = '5h' | 'weekly';

type PostOutcome =
  | { kind: 'ok'; data: Record<string, unknown> }
  | { kind: 'auth' }
  | { kind: 'scope' }
  | { kind: 'verify'; url?: string }
  | { kind: 'transport' };

interface RequestContext {
  fetchFn: typeof fetch;
  now: () => number;
  endsAt: number;
  requestTimeoutMs: number;
}

interface WindowCandidate {
  family: QuotaFamily;
  window: QuotaWindow;
  usedPercent: number;
  resetsAt?: number;
}

interface CodeAssistInfo {
  outcome: PostOutcome['kind'];
  plan?: string;
  project?: string;
}

function remainingBudget(ctx: RequestContext): number {
  return ctx.endsAt - ctx.now();
}

function normalizedText(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

/** Server fractions are `remaining / total` and must land inside the unit interval. */
function validFraction(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
}

/**
 * The share left in a bucket. Google's JSON leaves out a number that is zero, so
 * a bucket that names its reset but no fraction is a spent one. With neither,
 * nothing was reported.
 */
function remainingFraction(fraction: unknown, resetTime: unknown): number | undefined {
  if (fraction === undefined) return parseResetTime(resetTime) === undefined ? undefined : 0;
  return validFraction(fraction) ? fraction : undefined;
}

function parseResetTime(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value > 0 ? value : undefined;
  }
  if (typeof value !== 'string' || !value.trim()) return undefined;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return undefined;
  return Math.floor(parsed / 1000);
}

function classifyWindowValue(value: unknown): QuotaWindow | undefined {
  const text = normalizedText(value);
  if (!text) return undefined;

  if (
    text === '5h' ||
    text === '5-hour' ||
    text === '5 hour' ||
    text === 'five-hour' ||
    text === 'five hour' ||
    /(?:^|[-_:])5h(?:$|[-_:])/.test(text)
  ) {
    return '5h';
  }
  if (
    text === 'weekly' ||
    text === 'week' ||
    text === '7d' ||
    /(?:^|[-_:])weekly(?:$|[-_:])/.test(text)
  ) {
    return 'weekly';
  }
  return undefined;
}

/** Conflicting labels across the fields of one bucket make the window unknowable. */
function classifyWindow(...values: unknown[]): QuotaWindow | undefined {
  let found: QuotaWindow | undefined;
  for (const value of values) {
    const current = classifyWindowValue(value);
    if (!current) continue;
    if (found && found !== current) return undefined;
    found = current;
  }
  return found;
}

/** An untouched window resets five hours from Google's now, which this clock may trail. */
const CLOCK_SLACK_MINUTES = 15;

function windowFromReset(resetsAt: number | undefined, nowMs: number): QuotaWindow | undefined {
  if (resetsAt === undefined) return undefined;
  const minutesLeft = resetsAt / 60 - nowMs / 60_000;
  return minutesLeft > WINDOW_MINUTES_5H + CLOCK_SLACK_MINUTES ? 'weekly' : '5h';
}

/** Only explicit Gemini and Claude/GPT families are accepted; anything else is dropped. */
function classifyFamily(...values: unknown[]): QuotaFamily | undefined {
  const families = new Set<QuotaFamily>();
  for (const value of values) {
    const text = normalizedText(value);
    if (!text) continue;
    if (/(?:^|[^a-z])gemini(?:[^a-z]|$)/.test(text)) families.add('gemini');
    if (/(?:^|[^a-z])(?:claude|gpt|3p)(?:[^a-z]|$)/.test(text)) families.add('claude');
  }
  return families.size === 1 ? [...families][0] : undefined;
}

function containsScopeError(value: unknown, depth = 0): boolean {
  if (depth > 6) return false;
  if (typeof value === 'string') {
    const normalized = value.toUpperCase();
    return (
      normalized.includes('ACCESS_TOKEN_SCOPE_INSUFFICIENT') ||
      normalized.includes('INSUFFICIENT AUTHENTICATION SCOPE')
    );
  }
  if (Array.isArray(value)) {
    return value.some((entry) => containsScopeError(entry, depth + 1));
  }
  if (isRecord(value)) {
    return Object.values(value).some((entry) => containsScopeError(entry, depth + 1));
  }
  return false;
}

/**
 * The refusal Google gives for an account it wants verified in a browser first.
 * Its link is passed on only when it is a Google sign-in page: it is text from
 * the network that the user is about to be told to open.
 */
function verificationDemand(body: unknown): { url?: string } | undefined {
  const error = isRecord(body) ? body.error : undefined;
  const details = isRecord(error) && Array.isArray(error.details) ? error.details : [];
  const demand = details.find((d) => isRecord(d) && d.reason === 'VALIDATION_REQUIRED');
  if (!isRecord(demand)) return undefined;

  const link = isRecord(demand.metadata) ? demand.metadata.validation_url : undefined;
  if (typeof link !== 'string' || !URL.canParse(link)) return {};
  const url = new URL(link);
  return url.origin === 'https://accounts.google.com' ? { url: url.href } : {};
}

function usedPercentFromFraction(fraction: number): number {
  const used = Math.round((1 - fraction) * 100);
  return Math.min(100, Math.max(0, used));
}

/**
 * When several buckets describe one family/window pair the most constrained
 * remaining quota wins, with the earliest valid reset time as tie-breaker.
 */
function moreConstrained(a: WindowCandidate, b: WindowCandidate): WindowCandidate {
  if (a.usedPercent !== b.usedPercent) return a.usedPercent > b.usedPercent ? a : b;
  if (a.resetsAt === undefined) return b.resetsAt === undefined ? a : b;
  if (b.resetsAt === undefined) return a;
  return b.resetsAt < a.resetsAt ? b : a;
}

/** Undefined when no window survives, so an empty reading never counts as a snapshot. */
function buildSnapshot(candidates: WindowCandidate[]): RateLimitSnapshot | undefined {
  const selected = new Map<string, WindowCandidate>();
  for (const candidate of candidates) {
    const key = `${candidate.family}:${candidate.window}`;
    const previous = selected.get(key);
    selected.set(key, previous ? moreConstrained(previous, candidate) : candidate);
  }
  if (selected.size === 0) return undefined;

  const snapshot: RateLimitSnapshot = {};
  for (const candidate of selected.values()) {
    const window: RateLimitWindow = {
      usedPercent: candidate.usedPercent,
      windowMinutes: candidate.window === '5h' ? WINDOW_MINUTES_5H : WINDOW_MINUTES_WEEKLY,
      ...(candidate.resetsAt !== undefined ? { resetsAt: candidate.resetsAt } : {}),
    };
    const family: ModelRateLimits = snapshot[candidate.family] ?? {};
    family[candidate.window === '5h' ? 'rate5h' : 'rateWeekly'] = window;
    snapshot[candidate.family] = family;
  }

  // A snapshot that cannot round-trip the strict schema is treated as unusable.
  const parsed = RateLimitSnapshotSchema.safeParse(snapshot);
  return parsed.success ? parsed.data : undefined;
}

/** Contract A: `retrieveUserQuotaSummary` returns `groups[].buckets[]`. */
export function collectFromSummary(payload: unknown): WindowCandidate[] {
  const candidates: WindowCandidate[] = [];
  if (!isRecord(payload) || !Array.isArray(payload.groups)) return candidates;

  for (const group of payload.groups) {
    if (!isRecord(group) || !Array.isArray(group.buckets)) continue;
    const groupLabels = [group.displayName, group.description];

    for (const bucket of group.buckets) {
      if (!isRecord(bucket)) continue;
      const fraction = remainingFraction(bucket.remainingFraction, bucket.resetTime);
      if (fraction === undefined) continue;

      const window = classifyWindow(bucket.window, bucket.bucketId, bucket.displayName);
      if (!window) continue;

      const family = classifyFamily(
        ...groupLabels,
        bucket.bucketId,
        bucket.displayName,
        bucket.description
      );
      if (!family) continue;

      candidates.push({
        family,
        window,
        usedPercent: usedPercentFromFraction(fraction),
        resetsAt: parseResetTime(bucket.resetTime),
      });
    }
  }

  return candidates;
}

/**
 * Contract B: `retrieveUserQuota` returns a flat `buckets[]` keyed by model.
 *
 * Its buckets may not name their window. The reset time then decides: one more
 * than five hours away can only be the week's. A nearer one is taken for the
 * 5-hour window, which it is except in the last hours of a week.
 */
export function collectFromBuckets(
  payload: unknown,
  nowMs: number = Date.now()
): WindowCandidate[] {
  const candidates: WindowCandidate[] = [];
  const buckets = isRecord(payload) ? payload.buckets : payload;
  if (!Array.isArray(buckets)) return candidates;

  for (const bucket of buckets) {
    if (!isRecord(bucket)) continue;
    const resetTime = bucket.resetTime ?? bucket.reset_time;
    const fraction = remainingFraction(
      bucket.remainingFraction ?? bucket.remaining_fraction,
      resetTime
    );
    if (fraction === undefined) continue;

    const resetsAt = parseResetTime(resetTime);
    const labels = [bucket.tokenType, bucket.token_type, bucket.modelId, bucket.model_id];
    const window = labels.some(classifyWindowValue)
      ? classifyWindow(...labels)
      : windowFromReset(resetsAt, nowMs);
    if (!window) continue;

    const family = classifyFamily(
      bucket.modelId,
      bucket.model_id,
      bucket.tokenType,
      bucket.token_type
    );
    if (!family) continue;

    candidates.push({
      family,
      window,
      usedPercent: usedPercentFromFraction(fraction),
      resetsAt,
    });
  }

  return candidates;
}

export function summarizeQuotaRefresh(
  offline: boolean,
  refreshes: QuotaRefresh[]
): QuotaRefreshSummary {
  return {
    attempted: !offline && refreshes.length > 0,
    offline,
    accounts: refreshes.map(({ result }) => ({
      accountId: result.accountId,
      ok: result.ok,
      ...(result.reason ? { reason: result.reason } : {}),
    })),
  };
}

interface UsageReading {
  info: CodeAssistInfo;
  summary: PostOutcome;
  quota: PostOutcome;
  rateLimit?: RateLimitSnapshot;
  /** The access token was not accepted, and nothing could be read with it. */
  refused: boolean;
}

export class QuotaClient {
  private static async post(
    url: string,
    body: unknown,
    accessToken: string,
    ctx: RequestContext
  ): Promise<PostOutcome> {
    const budget = Math.min(ctx.requestTimeoutMs, remainingBudget(ctx));
    if (budget <= 0) return { kind: 'transport' };

    try {
      const response = await ctx.fetchFn(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'User-Agent': ANTIGRAVITY_USER_AGENT,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(budget),
      });

      if (response.status === 401) return { kind: 'auth' };

      if (response.status === 403) {
        const errorBody = await this.readJson(response);
        const demand = verificationDemand(errorBody);
        if (demand) return { kind: 'verify', ...demand };
        // A generic 403 is IAM or policy denial, not evidence of a missing scope.
        return containsScopeError(errorBody) ? { kind: 'scope' } : { kind: 'transport' };
      }

      if (!response.ok) return { kind: 'transport' };

      const data = await this.readJson(response);
      if (!isRecord(data)) return { kind: 'transport' };
      return { kind: 'ok', data };
    } catch {
      return { kind: 'transport' };
    }
  }

  private static async readJson(response: Response): Promise<unknown> {
    try {
      return await response.json();
    } catch {
      return undefined;
    }
  }

  /**
   * Try each host in order. A 401, a missing scope or a demand to verify the
   * account is conclusive, so it short-circuits instead of burning the remaining deadline on a mirror.
   */
  private static async postFirst(
    urls: readonly string[],
    body: unknown,
    accessToken: string,
    ctx: RequestContext
  ): Promise<PostOutcome> {
    let last: PostOutcome = { kind: 'transport' };
    for (const url of urls) {
      if (remainingBudget(ctx) <= 0) break;
      const outcome = await this.post(url, body, accessToken, ctx);
      if (outcome.kind !== 'transport') return outcome;
      last = outcome;
    }
    return last;
  }

  /** Plan name and, when the account has none, the Cloud Code companion project. */
  public static async loadCodeAssist(
    accessToken: string,
    ctx: RequestContext
  ): Promise<CodeAssistInfo> {
    const outcome = await this.postFirst(
      LOAD_CODE_ASSIST_ENDPOINTS,
      { metadata: { ideType: 'ANTIGRAVITY' } },
      accessToken,
      ctx
    );
    if (outcome.kind !== 'ok') return { outcome: outcome.kind };

    // Two different axes. `currentTier` is the Code Assist tier, which stays
    // free-tier for someone whose entitlement arrives through a Google One
    // subscription; `paidTier` is that subscription. The paid one, when the
    // account holds it, is the plan worth reporting.
    const currentTier = isRecord(outcome.data.currentTier) ? outcome.data.currentTier : undefined;
    const paidTier = isRecord(outcome.data.paidTier) ? outcome.data.paidTier : undefined;
    const tier = paidTier ?? currentTier;
    const tierId = nonEmptyString(tier?.id, 128);

    return {
      outcome: 'ok',
      // The free tier is named after the product, which distinguishes nothing in
      // a column of Antigravity accounts. Its id does.
      plan: tierId === 'free-tier' ? 'Free' : (nonEmptyString(tier?.name, 128) ?? tierId),
      project: nonEmptyString(outcome.data.cloudaicompanionProject, 128),
    };
  }

  /** Renew with the client entitled to; null when there is none or Google refuses. */
  private static async refreshAccessToken(
    stored: StoredToken,
    ctx: RequestContext,
    env: NodeJS.ProcessEnv,
    account: Account
  ): Promise<StoredToken | 'unreachable' | null> {
    const client = this.clientFor(account, env);
    if (!client) return null;
    return renewAccessToken(stored, client, {
      fetchFn: ctx.fetchFn,
      timeoutMs: Math.min(ctx.requestTimeoutMs, remainingBudget(ctx)),
      now: ctx.now,
    });
  }

  /**
   * The only OAuth client entitled to refresh this account, if any.
   *
   * Google binds a refresh token to the client that issued it, so offering one
   * to a different client both fails and discloses the credential to an
   * application that was never involved in issuing it. A session imported from
   * Antigravity therefore goes to Antigravity's client, a browser sign-in goes
   * to the client that performed it, and an account of unrecorded origin goes to
   * Antigravity's client only if it holds an imported session.
   */
  private static clientFor(account: Account, env: NodeJS.ProcessEnv): OAuthClientConfig | null {
    if (account.credentialSource === 'custom-client') {
      const client = getOAuthClientConfig(env);
      if (!client) return null;
      if (account.oauthClientId && account.oauthClientId !== client.clientId) return null;
      return client;
    }

    // 'antigravity', and the 'unknown' left by registries written before
    // provenance was recorded: a stored session payload only ever came from the
    // Antigravity import, and a refresh offered to the wrong client is refused
    // without consequence. Refusing to try strands the account instead.
    return account.credentials?.keychainPayload ? ANTIGRAVITY_OAUTH_CLIENT : null;
  }

  /** The token can no longer be used at all. */
  private static isTokenExpired(expiry: string | undefined, nowMs: number): boolean {
    if (!expiry) return false;
    const expiryMs = Date.parse(expiry);
    if (!Number.isFinite(expiryMs)) return false;
    return nowMs >= expiryMs;
  }

  /**
   * The token is close enough to expiry to be worth replacing before use.
   *
   * This is an opportunity, not a verdict: a token inside the window is still
   * valid, so failing to replace it early is not the same as it having expired.
   */
  private static isRefreshDue(expiry: string | undefined, nowMs: number): boolean {
    if (!expiry) return false;
    const expiryMs = Date.parse(expiry);
    if (!Number.isFinite(expiryMs)) return false;
    return nowMs >= expiryMs - TOKEN_REFRESH_BUFFER_SECONDS * 1000;
  }

  /** Ask for the plan, the project and every usage window with one access token. */
  private static async readUsage(
    accessToken: string,
    savedProject: string | undefined,
    ctx: RequestContext
  ): Promise<UsageReading> {
    // loadCodeAssist first: it is the only call that names the project, both
    // quota contracts want one, and it carries the plan - so a reading that
    // finds no buckets still reports the tier instead of leaving it blank.
    const info = await this.loadCodeAssist(accessToken, ctx);
    const none: PostOutcome = { kind: 'transport' };
    if (info.outcome === 'auth') return { info, summary: none, quota: none, refused: true };
    const projectId = info.project ?? savedProject;

    // Contract A: one round trip, and the only one reporting the 5-hour and
    // weekly windows the table shows.
    const summary = await this.postFirst(
      QUOTA_SUMMARY_ENDPOINTS,
      projectId ? { project: projectId } : {},
      accessToken,
      ctx
    );
    let rateLimit =
      summary.kind === 'ok' ? buildSnapshot(collectFromSummary(summary.data)) : undefined;

    // Contract B: per-model buckets, for any family the summary leaves out. The
    // summary names its windows, so what it does report is never replaced.
    let quota: PostOutcome = none;
    const settled = summary.kind !== 'ok' && summary.kind !== 'transport';
    if (projectId && !settled && !(rateLimit?.gemini && rateLimit.claude)) {
      quota = await this.postFirst(
        RETRIEVE_USER_QUOTA_ENDPOINTS,
        { project: projectId },
        accessToken,
        ctx
      );
      if (quota.kind === 'ok') {
        const buckets = buildSnapshot(collectFromBuckets(quota.data, ctx.now()));
        if (buckets) rateLimit = { ...buckets, ...rateLimit };
      }
    }

    const refused = !rateLimit && (summary.kind === 'auth' || quota.kind === 'auth');
    return { info, summary, quota, rateLimit, refused };
  }

  /**
   * Refresh live plan and quota for one account under a single bounded deadline.
   * Never mutates the account: the caller applies the returned state through the
   * locked registry transaction.
   */
  public static async refreshAccountQuota(
    account: Account,
    options: QuotaOptions = {}
  ): Promise<QuotaRefresh> {
    const now = options.now ?? (() => Date.now());
    const base = { accountId: account.id, observedUpdatedAt: account.updatedAt };

    if (account.authType !== 'oauth') {
      return { result: { ...base, ok: false, reason: 'not-applicable' } };
    }

    const stored = account.credentials?.keychainPayload?.token;
    if (!stored?.access_token) {
      return { result: { ...base, ok: false, reason: 'not-applicable' } };
    }

    const ctx: RequestContext = {
      fetchFn: options.fetchFn ?? globalThis.fetch,
      now,
      endsAt: now() + (options.deadlineMs ?? DEFAULT_QUOTA_DEADLINE_MS),
      requestTimeoutMs: options.requestTimeoutMs ?? DEFAULT_QUOTA_REQUEST_TIMEOUT_MS,
    };

    let accessToken = stored.access_token;
    let tokenUpdate: TokenUpdate | undefined;
    const observedToken = new TokenUpdate(stored);

    if (this.isRefreshDue(stored.expiry, now())) {
      const refreshed = await this.refreshAccessToken(
        stored,
        ctx,
        options.env ?? process.env,
        account
      );
      if (refreshed === 'unreachable') {
        // No answer is not a refusal. The account keeps its status, and an
        // expired token simply cannot be read with this time.
        if (this.isTokenExpired(stored.expiry, now())) {
          return { result: { ...base, ok: false, reason: 'network-error' }, observedToken };
        }
      } else if (refreshed) {
        accessToken = refreshed.access_token;
        tokenUpdate = new TokenUpdate(refreshed);
      } else if (this.isTokenExpired(stored.expiry, now())) {
        // Nothing left to try: the token is spent and could not be replaced.
        // Say which, so the caller can point at Antigravity rather than at a
        // client configuration the user is not expected to have.
        const reason =
          account.credentialSource === 'antigravity' ? 'native-refresh-required' : 'token-expired';
        return {
          result: { ...base, ok: false, reason, status: 'expired' },
          observedToken,
        };
      }
      // Otherwise the stored token still has life in it; carry on with it.
    }

    let reading = await this.readUsage(accessToken, account.gcpProject, ctx);
    let signInDead = false;
    if (reading.refused && !tokenUpdate) {
      // Refused before its time, or saved without an expiry: a renewed token may
      // still be accepted, and only that settles whether the sign-in is dead.
      const refreshed = await this.refreshAccessToken(
        stored,
        ctx,
        options.env ?? process.env,
        account
      );
      if (refreshed === 'unreachable') {
        return { result: { ...base, ok: false, reason: 'network-error' }, observedToken };
      }
      if (refreshed) {
        tokenUpdate = new TokenUpdate(refreshed);
        reading = await this.readUsage(refreshed.access_token, account.gcpProject, ctx);
      } else {
        signInDead = true;
      }
    }
    const { info, summary, quota, rateLimit } = reading;
    const discoveredProject = info.project && !account.gcpProject ? info.project : undefined;
    const carried = {
      ...(info.plan ? { plan: info.plan } : {}),
      ...(discoveredProject ? { discoveredProject } : {}),
    };

    if (rateLimit) {
      return {
        result: {
          ...base,
          ok: true,
          status: 'valid',
          rateLimit,
          quotaCheckedAt: now(),
          ...carried,
        },
        tokenUpdate,
        observedToken,
      };
    }

    const fail = (reason: QuotaFailureReason, status?: AccountStatus): QuotaRefresh => ({
      result: { ...base, ok: false, reason, ...(status ? { status } : {}), ...carried },
      tokenUpdate,
      observedToken,
    });
    const outcomes = [summary.kind, info.outcome, quota.kind];

    // A demand to verify the account says nothing about the credential.
    const demand = [summary, quota].find((outcome) => outcome.kind === 'verify');
    if (demand?.kind === 'verify') {
      return {
        ...fail('verification-required'),
        ...(demand.url ? { verifyUrl: demand.url } : {}),
      };
    }

    if (outcomes.includes('scope')) return fail('scope-insufficient', 'needs-reauth');
    // A sign-in Google has just renewed works, whatever the quota service says.
    if (reading.refused) {
      return signInDead ? fail('auth-failed', 'expired') : fail('quota-unavailable');
    }

    // A syntactically valid response with no recognized window is not a success,
    // but it says nothing about the credential: keep status and cached quota.
    //
    // Any contract answering with HTTP 200 proves the service was reachable, so
    // the honest reason is that quota is unavailable rather than that the network
    // failed. Observed in the wild: `loadCodeAssist` answers 200 while both quota
    // contracts answer 429.
    return fail(outcomes.includes('ok') ? 'quota-unavailable' : 'network-error');
  }

  /**
   * Refresh several accounts with bounded concurrency. One account's failure
   * never aborts the batch, and a slow one holds up only its own slot.
   */
  public static async refreshAccountQuotas(
    accounts: Account[],
    options: QuotaOptions = {}
  ): Promise<Map<string, QuotaRefresh>> {
    // Seeded up front so results keep the order of the accounts.
    const results = new Map<string, QuotaRefresh>(
      accounts.map((account) => [
        account.id,
        {
          result: {
            accountId: account.id,
            observedUpdatedAt: account.updatedAt,
            ok: false,
            reason: 'network-error',
          },
        },
      ])
    );

    const queue = [...accounts];
    const worker = async (): Promise<void> => {
      for (let account = queue.shift(); account; account = queue.shift()) {
        try {
          results.set(account.id, await this.refreshAccountQuota(account, options));
        } catch {
          // The seeded failure stands.
        }
      }
    };
    await Promise.all(Array.from({ length: QUOTA_REFRESH_CONCURRENCY }, worker));
    return results;
  }
}
