# Security Policy

## Supported Versions

Until the project reaches 1.0, security fixes are applied to the latest published 0.x release and the current default branch (`main`).

## Reporting a Vulnerability

Please use [GitHub Private Vulnerability Reporting](https://github.com/cruel-synthesis/agy-auth/security/advisories/new). Do not open public issues for security vulnerabilities involving credentials or privilege escalation. Never include real API keys, OAuth tokens, service-account private keys, ADC files, or secret-bearing exports in any report.

Please provide:
1. Affected version and Node.js version
2. Operating system and platform architecture
3. Detailed reproduction steps using synthetic/mock credentials
4. Observed vs expected security behavior

## Security Boundary & Threat Model

`agy-auth` manages local credentials for the current user:
- On POSIX systems, storage directories (`~/.agy-auth/`) are created with mode `0700` (`rwx------`).
- On POSIX systems, registry and credential files are created with mode `0600` (`rw-------`). Windows protection depends on the user's filesystem ACLs because POSIX mode bits are not enforced there.
- Registry and switch mutations use lock files to serialize concurrent `agy-auth` processes.
- Credential file readers strictly reject symlinks, irregular files, and files exceeding size limits (1 MiB for credentials, 5 MiB for imports).
- On macOS, `agy-auth switch` writes Antigravity's session to Apple Keychain through the system `security` tool, which takes the value as a command argument. Other processes on the same computer can read that argument for the moment the command runs.
- Account and status JSON redact credentials. `agy-auth env` deliberately emits shell values and its JSON form is marked `containsSecrets`; `agy-auth export --include-secrets` deliberately writes credentials to a file.
- Managed recovery snapshots can contain a pre-mutation registry, Antigravity token file, ADC file, service-account key, or Antigravity settings. `agy-auth clean --all` deletes all managed snapshots.

## Network Boundary

`agy-auth` signs in and renews tokens with **the OAuth client published in Antigravity's own binary** (`src/core/oauth-config.ts`). Google's individual tier answers that client and refuses others, so a client of your own registers and then reports no quota. An installed application cannot keep a secret (RFC 8252 section 8.5), which is why that pair ships readable in Antigravity's binary and here alike: it identifies the application, never you. Set `AGY_OAUTH_CLIENT_ID` (and `AGY_OAUTH_CLIENT_SECRET` if your client requires one) to use your own instead.

`agy-auth` performs no telemetry and installs no daemon.

Outbound requests are limited to:

| Host | Purpose | When |
|---|---|---|
| `accounts.google.com` | Browser OAuth user sign-in via PKCE | `agy-auth login` |
| `oauth2.googleapis.com` | Authorization code and refresh-token exchange | During browser OAuth login, and whenever a stored token needs renewing before a quota reading, an `add`, or a switch that saves Antigravity's current sign-in |
| `www.googleapis.com` | Verified userinfo lookup (`/oauth2/v3/userinfo`) | During Antigravity session import, browser OAuth login, and a switch away from a sign-in that `agy-auth` has not saved |
| `daily-cloudcode-pa.googleapis.com`, `cloudcode-pa.googleapis.com` | Live plan and quota via the undocumented `v1internal:retrieveUserQuotaSummary`, `v1internal:loadCodeAssist`, and `v1internal:retrieveUserQuota` contracts (**experimental**) | `list`, `current`, `details`, `auto`, and the account pickers, unless `--offline`, for OAuth accounts |
| `generativelanguage.googleapis.com` | Connectivity probe | `doctor` unless `--offline` |
| `registry.npmjs.org` | Latest published version | `agy-auth update` |

Browser OAuth callback servers bind strictly to `127.0.0.1` on an OS-assigned ephemeral port, enforce cryptographically random state parameters and PKCE (S256) challenges, serve generic error responses, apply no-store and no-referrer security headers, and close immediately upon completion or timeout.

Because the quota contracts are undocumented, they may change or be withdrawn without notice. A failure shows its reason in place of the numbers; it never produces a fabricated reading.

## Credential Handling During Quota Refresh

- No access token or refresh token appears in a quota result, a log line, an exception message, a `--json` envelope, or any persisted diagnostic. Rotated tokens travel in a dedicated carrier whose serialization is `[redacted]`.
- An access token that has merely expired is renewed with the same OAuth client the session was imported from, without any configuration from you. A refresh token Google no longer honours, or a session missing a scope the quota contracts want, cannot be repaired that way: the account is reported as `expired` or `needs-reauth`, and recovery is a fresh sign-in with `agy-auth login`.
- Quota refresh never writes Antigravity's token file or Apple Keychain. Applying credentials to external state is the sole responsibility of `agy-auth switch`.
- A quota transport or schema failure never overwrites a credential status; only a successful reading, explicit insufficient-scope evidence, or an authentication rejection may.
