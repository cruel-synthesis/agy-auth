# Changelog

All notable changes to `@cruel-synthesis/agy-auth` will be documented in this file.

## 0.2.0 - 2026-12-22

### Changed

- `list`, `current`, `details`, `auto` and the account pickers now read plan and quota from Google every time. A plain `list` used to show the last saved reading, however old it was.
- An account that cannot be read shows the reason (`expired`, `verify`, `no data` or `no answer`) in place of its old numbers. `--json` leaves `rateLimit` and `quotaCheckedAt` out for it.
- `agy-auth switch <account>` and `agy-auth -` still switch at once, with no quota request.
- Readings run for up to 8 accounts at a time, up from 4.
- An alias can no longer be only digits, because a number selects an account by its row.

### Added

- `--offline` on `list`, `current`, `details`, `switch` and `remove`, to see saved readings with no request. `auto` already had it.
- If Google wants an account verified before it answers, `agy-auth` says so, and `details` shows the link to Google's page.

### Removed

- `--refresh` on `list`, `current` and `details`, and `list --check`. Every reading is live now, so neither has a purpose. Scripts that pass them get a usage error (exit code 2).

### Fixed

- Gemini quota showed `-` for accounts where Google reports it only per model.
- A switch could discard a sign-in that Antigravity held and `agy-auth` had not saved. It is saved first now, and the switch stops if Google cannot be reached to do so.
- `switch -` and `auto` went by the last switch even if you had changed accounts inside Antigravity since.
- `add` failed about an hour after the Antigravity sign-in, when its access token had run out. The token is renewed now.
- A temporary error during token renewal, or a refusal from the quota service alone, marked an account as `expired`.
- A switch or a rename during a reading could discard the reading, and a reading could make a switch fail.
- Switching to an account without a Google Cloud project left another account's project in Antigravity's settings, and `add` could save that project for the wrong account.
- `import --overwrite` kept the old record of which OAuth client a sign-in belongs to, so the imported sign-in could not be renewed.
- `update` reported success when Homebrew did not have the new version yet.
- The account picker drew over itself in small terminals, and could not select a two-digit row reliably.
- `doctor` warned about an expired session that Antigravity renews by itself, and about an empty `settings.json`.

## 0.1.2 - 2026-10-14

### Added

- `agy-auth update` installs the latest version with whichever of Homebrew or npm installed agy-auth. `--check` only reports, and `--json` never installs.
- Homebrew install: `brew install cruel-synthesis/tap/agy-auth`.

### Fixed

- PRIVACY.md, SECURITY.md and several command pages described network behaviour and options from before 0.1.0. They now match the commands.

## 0.1.1 - 2026-10-14

### Changed

- Internal cleanup: about 880 fewer lines across commands, storage, quota and terminal UI code. Commands, output, stored data and security checks are unchanged.

## 0.1.0 - 2026-10-06

First release.

### Added

- Accounts for Google sign-in (OAuth). API-key, service-account and ADC accounts can be stored but are hidden from help until verified with agy.
- Direct Antigravity session import from Apple Keychain or the token file, with identity verification and no required client ID.
- Browser OAuth 2.0 PKCE onboarding via `agy-auth login`, and in-place renewal of stored tokens.
- Journaled account switching with rollback for Antigravity settings, session stores, service-account files, and ADC.
- Experimental live plan and quota reporting for OAuth accounts, fetched only on `--refresh` (and by `auto`), with bounded requests and cached fallback.
- `agy-auth auto` (alias `best`) ranks accounts by how much quota would otherwise go to waste and switches to the best one. `--dry-run` shows the ranking without switching.
- A responsive account table shared by `list` and the interactive picker, with Unicode-safe column widths.
- Versioned JSON output and exit codes for automation.
- Export, import, migration, diagnostics, and account configuration commands.

### Security

- Credentials are stored under restricted POSIX modes, redacted from account and status output, and read only through no-follow descriptors that reject symlinked, replaced, non-regular, or oversized paths.
- Registry mutations are locked across processes, validated fail-closed, and rolled back when a switch cannot complete.
- Sign-in and renewal use the OAuth client Antigravity publishes in its own binary, the only one Google's individual tier answers; `AGY_OAUTH_CLIENT_ID` selects your own. See [SECURITY.md](./SECURITY.md).
- The loopback OAuth callback binds to `127.0.0.1`, validates PKCE and state, and settles exactly once.
- No telemetry and no background process. [PRIVACY.md](./PRIVACY.md) lists the scopes sign-in requests and every host contacted.

### Compatibility

- Registry schema version 3, with automatic migration from schema 2. Any other schema version is refused with the registry left as it was found.
- Node.js 22 or later.
- On Linux and Windows, OAuth switching updates only Antigravity's token file, and `switch` warns that Antigravity may not follow.
