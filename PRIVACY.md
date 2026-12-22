# Privacy and Security Model

`agy-auth` keeps account data local and includes no telemetry and installs no background service. Outbound requests are limited to the quota, verification, token-refresh, and diagnostic operations documented below.

`agy-auth` is an independent project. It is **not affiliated with, endorsed by, or supported by Google**.

---

## Core Privacy Principles

1. **No Telemetry or Analytics**:
   `agy-auth` does not include tracking scripts, usage telemetry, diagnostics uploaders, crash analytics, or phone-home beacons.

2. **Local Storage with Restricted Permissions**:
   All accounts, aliases, and credential references are stored on your local disk under `~/.agy-auth/` (configurable via `AGY_AUTH_HOME`).
   - On POSIX systems, `~/.agy-auth/` is created with mode `0700` (`rwx------`).
   - `~/.agy-auth/released-sessions.json` holds SHA-256 digests of sign-ins you removed or replaced, so that a later switch does not save them again. A digest cannot be used to sign in.
   - On POSIX systems, `~/.agy-auth/registry.json` and materialized credentials are created with mode `0600` (`rw-------`). Windows does not implement POSIX mode bits; protection there depends on the user's filesystem ACLs.

3. **Undocumented Endpoints Used Only for Live Plan and Quota (Experimental)**:
   Live plan and quota reporting calls undocumented Antigravity `v1internal` endpoints. Only this experimental feature uses those contracts, and reporting may stop working when they change.

   - Hosts contacted: `daily-cloudcode-pa.googleapis.com` and `cloudcode-pa.googleapis.com`.
   - Contracts used: `v1internal:retrieveUserQuotaSummary`, `v1internal:loadCodeAssist`, `v1internal:retrieveUserQuota`.
   - What is sent: your OAuth access token as a `Bearer` header, Antigravity's own user agent (and, for `loadCodeAssist`, `ideType: ANTIGRAVITY`), because these endpoints answer only Antigravity, and, for `retrieveUserQuotaSummary` and `retrieveUserQuota`, the GCP project ID associated with the account. These requests do not include local filenames, hostnames, or registry contents. Token renewal identifies itself as `agy-auth/<version>`.
   - Token refresh and browser OAuth login contact `accounts.google.com`, `oauth2.googleapis.com`, and `www.googleapis.com`, using Antigravity's client unless `AGY_OAUTH_CLIENT_ID` names your own. Antigravity session import contacts `www.googleapis.com` to verify the account email.

   `agy-auth` embeds the OAuth client ID and secret published in Antigravity's own binary, because Google's individual tier answers that client and refuses others. An installed application cannot keep a secret (RFC 8252 section 8.5), so that pair identifies the application, never you. See [SECURITY.md](./SECURITY.md#network-boundary).

   Signing in requests these five scopes, the set Antigravity's client is
   registered for and the quota endpoints expect:

   - `https://www.googleapis.com/auth/cloud-platform`
   - `https://www.googleapis.com/auth/userinfo.email`
   - `https://www.googleapis.com/auth/userinfo.profile`
   - `https://www.googleapis.com/auth/cclog`
   - `https://www.googleapis.com/auth/experimentsandconfigs`

   `cloud-platform` is broad. It reaches every Google Cloud resource the account
   can reach, not only the quota endpoints listed above. A stored refresh token
   carries that reach until you revoke it at
   [myaccount.google.com/permissions](https://myaccount.google.com/permissions),
   so keep it as you would keep your password.

4. **No Background Service**:
   `agy-auth` runs only when invoked from your terminal. It installs no background services, launch daemons, or cron jobs.

5. **Which Commands Use the Network**:

   | Command | Default behaviour |
   |---|---|
   | `agy-auth login` | Browser sign-in contacts Google's OAuth, token, and userinfo endpoints. |
   | `agy-auth add` | Contacts Google userinfo to confirm which account Antigravity is signed in to. If the session ran out, it is renewed first through Google's token endpoint. Adding an API key, service account, or ADC makes no request. |
   | `agy-auth list`, `agy-auth auto` | Reads live plan and quota for **every saved OAuth account** (at most 8 accounts at a time). |
   | `agy-auth switch`, `agy-auth details`, `agy-auth remove` without an account | Opens a picker, which reads live plan and quota for **every saved OAuth account** first. A name that matches several accounts opens a picker for those accounts. |
   | `agy-auth current`, `agy-auth details <account>` | Reads live plan and quota for that OAuth account. |
   | `agy-auth switch <account>`, `agy-auth -` | No quota request. If Antigravity holds a sign-in that `agy-auth` has not saved, contacts Google userinfo (and the token endpoint, if the sign-in ran out) to save it before the switch replaces it. If Google does not say whose it is, the switch stops. `agy-auth auto` does the same when it switches. |
   | `agy-auth doctor` | Optional reachability probe; suppressed with `--offline`. |
   | `agy-auth update` | Asks `registry.npmjs.org` for the latest version number, then runs `brew upgrade` or `npm install --global` when one is newer. `--check` and `--json` never install. |
   | every other command | No network request. |

   - With `--offline`, `list`, `current`, `details`, `auto`, and the pickers show saved readings, and no command makes a request. If a switch would have to save Antigravity's sign-in first, it stops instead.
   - Non-OAuth accounts (API key, service account, ADC) are never quota-probed.
   - A failed reading is non-fatal: `agy-auth` prints one warning and shows the reason in place of the numbers.

6. **Saved Readings Appear Only With `--offline`**:
   Each successful reading is saved in the registry. Saved readings are shown only when you pass `--offline`. An account that was never read shows `-`. A window whose reset time has passed is shown as `stale`, never as its old percentage and never as `100%`, because only a live reading can say what the new window holds.

   The quota endpoints may return `429 RESOURCE_EXHAUSTED` while `loadCodeAssist` returns HTTP 200 without a recognized quota window. When any related contract returns a valid HTTP 200 but no quota window can be parsed, `agy-auth` reports `quota-unavailable`, shows `no data` for the account, and keeps its saved reading and credential status in the registry. An explicit current plan or project returned by `loadCodeAssist` may still update that account metadata.

   Google can refuse an account until its owner verifies it. `agy-auth` reports `verification-required`, shows `verify` for the account, and shows Google's link in `agy-auth details <account>`. The link is shown only when it leads to `accounts.google.com`, and `agy-auth` never opens it.

7. **Recovering an Expired or Under-Scoped Account**:
   An imported Antigravity session is renewed with Antigravity's own OAuth client, so an access token that has merely expired is usually replaced without you doing anything. A refresh token that Google no longer honours, or a session missing the scopes the quota contracts want, cannot be repaired that way and needs a fresh sign-in.

   - A refresh token Google no longer honours leaves the account reported as `expired`. Run `agy-auth login` and choose that account.
   - A token that the quota service rejects for missing scopes is reported as `needs-reauth`. Run `agy-auth login` and choose that account.
   - If you have your own OAuth client, set `AGY_OAUTH_CLIENT_ID` (and `AGY_OAUTH_CLIENT_SECRET` if your client requires one) and `agy-auth` will refresh expired tokens itself or authenticate via `agy-auth login`, storing a rotated refresh token when Google issues one.
   - Quota refresh never writes Antigravity's token file or Apple Keychain. Only `agy-auth switch` applies stored credentials to external state.

8. **Safe Export and Sanitization**:
   - `agy-auth export` generates sanitized backups with all credentials redacted by default.
   - Plaintext credentials are included only when explicitly requested via `agy-auth export --include-secrets`.
   - Account and status JSON responses redact credentials. `agy-auth env` is the deliberate exception: its shell and JSON forms can emit the active API key so the caller can configure a shell. Do not log or share that output.

9. **Recovery Backups Retain Pre-Mutation State**:
   Switching, importing, and removing accounts, and upgrading or recovering a damaged registry, may create owner-readable recovery snapshots under `~/.agy-auth/backups/`. Registry, Antigravity token-file, ADC, and service-account snapshots can contain credentials; settings snapshots can contain other local Antigravity configuration. The 10 newest snapshots of each kind (switch, remove, import, and so on) are retained, so one busy operation cannot push out another's. Run `agy-auth clean --all` to delete them when recovery is no longer needed.

---

## Credential Handling

| Auth Type | Where It Originates | How It Is Stored |
|---|---|---|
| **OAuth (Google sign-in)** | The account Antigravity is signed in to (`agy-auth add`), or browser sign-in (`agy-auth login`) | Saved to `~/.agy-auth/registry.json`; `switch` writes Antigravity's token file and, on macOS, Apple Keychain |
| **API Key** | Google AI Studio (`GEMINI_API_KEY`) | Saved to `~/.agy-auth/registry.json` |
| **Service Account** | Google Cloud Console IAM service account JSON | Stored in the registry; switching to the account materializes `~/.agy-auth/accounts/<id>.json` (0600 on POSIX systems), which remains until that account is removed |
| **Application Default Credentials (ADC)** | `gcloud auth application-default login` | Path stored in the registry; switching a custom path copies its validated contents to the configured global ADC destination |

For manual API-key entry, use `agy-auth add --api-key` without a value to open a masked prompt. Supplying the key as `agy-auth add --api-key <key>` can leave it in shell history or expose it to local process inspection.

---

## Security Inquiries

If you discover a potential security issue, please review [SECURITY.md](./SECURITY.md) for reporting guidelines.
