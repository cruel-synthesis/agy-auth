import { describe, expect, it } from 'vitest';
import { applyQuotaResult } from '../src/core/quota-apply.js';
import { QuotaClient } from '../src/core/quota.js';
import { Account, Registry } from '../src/core/types.js';

const NOW = Date.parse('2026-12-22T05:00:00Z');

function account(expiry = '2026-12-22T06:00:00Z', refreshToken = 'refresh'): Account {
  return {
    id: 'acc',
    email: 'user@example.com',
    authType: 'oauth',
    status: 'valid',
    credentialSource: 'antigravity',
    credentials: {
      keychainPayload: {
        auth_method: 'consumer',
        token: {
          access_token: 'access',
          refresh_token: refreshToken,
          token_type: 'Bearer',
          expiry,
        },
      },
    },
    createdAt: 1,
    updatedAt: 1,
  };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const CODE_ASSIST = { paidTier: { name: 'Google AI Pro' }, cloudaicompanionProject: 'project' };
/** What the summary answers today: the Claude group alone, untouched windows without a reset. */
const CLAUDE_ONLY = {
  groups: [
    {
      displayName: 'Claude and GPT models',
      buckets: [
        { bucketId: '3p-weekly', window: 'weekly', remainingFraction: 1 },
        { bucketId: '3p-5h', window: '5h', remainingFraction: 1 },
      ],
    },
  ],
};

type Answers = Record<string, (init?: RequestInit) => Response | Promise<Response>>;

async function read(answers: Answers, target = account()) {
  const calls: string[] = [];
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const name = String(input).split(/[:/]/).at(-1) ?? '';
    calls.push(name);
    return answers[name]?.(init) ?? json({}, 500);
  }) as unknown as typeof fetch;
  const refresh = await QuotaClient.refreshAccountQuota(target, { fetchFn, now: () => NOW });
  return { ...refresh, calls };
}

describe('Usage readings', () => {
  it('fills in a family the summary leaves out from the per-model buckets', async () => {
    const { result } = await read({
      loadCodeAssist: () => json(CODE_ASSIST),
      retrieveUserQuotaSummary: () => json(CLAUDE_ONLY),
      retrieveUserQuota: () =>
        json({
          buckets: [
            {
              modelId: 'gemini-3-flash',
              tokenType: 'WTUS',
              remainingFraction: 0.21807793,
              resetTime: '2026-12-22T05:43:29Z',
            },
            {
              modelId: 'claude-sonnet-5-5-low',
              tokenType: 'WTUS',
              remainingFraction: 0.5,
              resetTime: '2026-12-22T07:08:15Z',
            },
          ],
        }),
    });
    expect(result.ok).toBe(true);
    // Resets within five hours, so it is shown as the 5-hour window.
    expect(result.rateLimit?.gemini?.rate5h).toEqual({
      usedPercent: 78,
      windowMinutes: 300,
      resetsAt: Date.parse('2026-12-22T05:43:29Z') / 1000,
    });
    // The summary names its windows, so what it does report is not replaced.
    expect(result.rateLimit?.claude?.rate5h?.usedPercent).toBe(0);
    expect(result.rateLimit?.claude?.rateWeekly?.usedPercent).toBe(0);
  });

  it('files an unlabelled bucket under the week when it resets later than a 5-hour window can', async () => {
    const { result } = await read({
      loadCodeAssist: () => json(CODE_ASSIST),
      retrieveUserQuotaSummary: () => json(CLAUDE_ONLY),
      retrieveUserQuota: () =>
        json({
          buckets: [
            {
              modelId: 'gemini-3-flash',
              remainingFraction: 0.4,
              resetTime: '2026-12-25T00:00:00Z',
            },
          ],
        }),
    });
    expect(result.rateLimit?.gemini?.rateWeekly?.usedPercent).toBe(60);
    expect(result.rateLimit?.gemini?.rate5h).toBeUndefined();
  });

  it('files an untouched 5-hour window as one, even when this clock runs a little behind', async () => {
    // Google reports such a window as resetting five hours from its own now.
    const resetTime = new Date(NOW + 5 * 3_600_000 + 90_000).toISOString();
    const { result } = await read({
      loadCodeAssist: () => json(CODE_ASSIST),
      retrieveUserQuotaSummary: () => json(CLAUDE_ONLY),
      retrieveUserQuota: () =>
        json({ buckets: [{ modelId: 'gemini-3-flash', remainingFraction: 1, resetTime }] }),
    });
    expect(result.rateLimit?.gemini?.rate5h?.usedPercent).toBe(0);
    expect(result.rateLimit?.gemini?.rateWeekly).toBeUndefined();
  });

  it('asks for buckets only when a family is missing', async () => {
    const { calls } = await read({
      loadCodeAssist: () => json(CODE_ASSIST),
      retrieveUserQuotaSummary: () =>
        json({
          groups: [
            ...CLAUDE_ONLY.groups,
            {
              displayName: 'Gemini',
              buckets: [{ bucketId: 'gemini-5h', window: '5h', remainingFraction: 1 }],
            },
          ],
        }),
    });
    expect(calls).toEqual(['loadCodeAssist', 'retrieveUserQuotaSummary']);
  });

  it('reads a window that names its reset but no fraction as spent', async () => {
    // Google's JSON leaves out a number that is zero.
    const { result } = await read({
      loadCodeAssist: () => json(CODE_ASSIST),
      retrieveUserQuotaSummary: () =>
        json({
          groups: [
            {
              displayName: 'Gemini',
              buckets: [
                { bucketId: 'gemini-5h', window: '5h', resetTime: '2026-12-22T06:00:00Z' },
                { bucketId: 'gemini-weekly', window: 'weekly' },
              ],
            },
          ],
        }),
    });
    expect(result.rateLimit?.gemini?.rate5h?.usedPercent).toBe(100);
    expect(result.rateLimit?.gemini?.rateWeekly).toBeUndefined();
  });
});

describe('Renewing a sign-in', () => {
  const expired = account('2026-12-22T04:00:00Z');

  it('calls it expired only when Google refuses it', async () => {
    const refused = await read({ token: () => json({ error: 'invalid_grant' }, 400) }, expired);
    expect(refused.result.status).toBe('expired');

    for (const answer of [
      () => json({}, 403),
      () => json({}, 404),
      () => json({}, 503),
      () => new Response('<html>proxy</html>', { status: 200 }),
    ]) {
      const { result } = await read({ token: answer }, expired);
      expect(result.reason).toBe('network-error');
      expect(result.status).toBeUndefined();
    }
  });

  it('renews a token Google no longer accepts before giving up on it', async () => {
    const accepts = (init: RequestInit | undefined, body: unknown) =>
      new Headers(init?.headers).get('Authorization') === 'Bearer renewed'
        ? json(body)
        : json({}, 401);
    const answers: Answers = {
      loadCodeAssist: (init) => accepts(init, CODE_ASSIST),
      retrieveUserQuotaSummary: (init) => accepts(init, CLAUDE_ONLY),
      retrieveUserQuota: () => json({ buckets: [] }),
      token: () => json({ access_token: 'renewed', expires_in: 3600 }),
    };
    const { result, tokenUpdate } = await read(answers);
    expect(result.ok).toBe(true);
    expect(tokenUpdate?.token.access_token).toBe('renewed');

    const dead = await read({ ...answers, token: () => json({ error: 'invalid_grant' }, 400) });
    expect(dead.result).toMatchObject({ reason: 'auth-failed', status: 'expired' });
  });

  it('renews it too when only the quota service refuses it', async () => {
    const forRenewed = (init: RequestInit | undefined, body: unknown) =>
      new Headers(init?.headers).get('Authorization') === 'Bearer renewed'
        ? json(body)
        : json({}, 401);
    for (const loadCodeAssist of [() => json({}, 503), () => json(CODE_ASSIST)]) {
      const { result } = await read({
        loadCodeAssist,
        retrieveUserQuotaSummary: (init) => forRenewed(init, CLAUDE_ONLY),
        retrieveUserQuota: (init) => forRenewed(init, { buckets: [] }),
        token: () => json({ access_token: 'renewed', expires_in: 3600 }),
      });
      expect(result).toMatchObject({ ok: true, status: 'valid' });
    }
  });

  it('does not call a sign-in expired that Google has just renewed', async () => {
    for (const target of [account(), expired]) {
      const { result, calls } = await read(
        {
          loadCodeAssist: () => json(CODE_ASSIST),
          retrieveUserQuotaSummary: () => json({}, 401),
          token: () => json({ access_token: 'renewed', expires_in: 3600 }),
        },
        target
      );
      expect(result).toMatchObject({ ok: false, reason: 'quota-unavailable' });
      expect(result.status).toBeUndefined();
      expect(calls.filter((name) => name === 'token')).toHaveLength(1);
    }
  });
});

describe('Saving a reading', () => {
  const draftOf = (stored: Account): Registry => ({
    schemaVersion: 3,
    activeAccountId: null,
    previousAccountId: null,
    accounts: [stored],
    settings: {},
  });
  const reading = () =>
    read({
      loadCodeAssist: () => json(CODE_ASSIST),
      retrieveUserQuotaSummary: () => json(CLAUDE_ONLY),
      retrieveUserQuota: () => json({ buckets: [] }),
    });

  it('survives a rename or a switch made while it was in flight, and does not disturb either', async () => {
    const draft = draftOf({ ...account(), alias: 'renamed', updatedAt: 99 });
    expect(applyQuotaResult(draft, await reading())).toBe(true);
    expect(draft.accounts[0].plan).toBe('Google AI Pro');
    // A switch checks this stamp; a reading is not a change to the account.
    expect(draft.accounts[0].updatedAt).toBe(99);
  });

  it('is dropped when the account was signed in again meanwhile', async () => {
    const draft = draftOf({ ...account(undefined, 'newer-refresh'), updatedAt: 99 });
    expect(applyQuotaResult(draft, await reading())).toBe(false);
    expect(draft.accounts[0].plan).toBeUndefined();
  });
});
