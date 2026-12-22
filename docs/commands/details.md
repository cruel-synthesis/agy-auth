# details

Show everything stored for one account.

```shell
agy-auth details [options] [query]
agy-auth info [options] [query]
```

Arguments:

- `query`: Account selector (number, alias, email, ID)

Options:

- `--offline`: Show saved usage; make no network request
- `-j, --json`: Output as JSON
- `-h, --help`: Show this help

With no query, `details` opens the account picker in a terminal, and shows the
account in use otherwise.

Plan and quota are read from Google each time. If Google wants the account
verified before it answers, `details` shows the link to Google's page.
