# switch

Switch to a saved account, or pick one from a list with everyone's latest quota.

```shell
agy-auth switch [options] [query]
agy-auth sw [options] [query]
agy-auth -
```

Arguments:

- `query`: Account selector (number, alias, email, ID, or `-` for previous active account)

Options:

- `--offline`: Show saved usage in the account picker; make no network request
- `-j, --json`: Output as JSON
- `-h, --help`: Show this help

With no query, `switch` reads live plan and quota for every OAuth account, then
opens the picker. Move with the arrow keys, or type a number or part of a name.
With `-`, or a query that matches one account, it switches at once and reads no
quota. A query that matches several opens the picker for those accounts.

A switch replaces Antigravity's signed-in session. If Antigravity holds a sign-in
that agy-auth has not saved, agy-auth asks Google whose it is and saves it first.
If that account is saved already and its saved sign-in still works, that one is
kept. If Google does not say whose it is, or with `--offline`, the switch stops
and changes nothing. If Google no longer accepts the old sign-in, there is nothing
to save: the switch goes ahead with a warning. A sign-in that you removed from
agy-auth, or replaced with `login`, is not saved again. In Antigravity's settings it
writes only the account's own Google Cloud project and location, and a model if
one was saved with `model set`; every other setting stays as it is and is shared
by all accounts.

Switching to an account that needs a sign-in still goes ahead, with a warning
that says how to renew it.

On macOS, if Antigravity's Keychain item cannot be updated, the switch fails and
restores what it changed, so Antigravity stays on the previous account.

On Linux and Windows, agy-auth can update only Antigravity's token file, not the
system keyring, so switching to a Google sign-in account warns that Antigravity
may stay on the previous account.
