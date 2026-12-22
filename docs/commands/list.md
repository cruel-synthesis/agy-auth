# list

Show every account with its plan and latest quota.

```shell
agy-auth list [options]
agy-auth ls [options]
```

Options:

- `-a, --active`: Show only the active account
- `--offline`: Show saved usage; make no network request
- `-j, --json`: Output as JSON
- `-h, --help`: Show this help

`list` asks Google for the plan and quota of every OAuth account each time, so
the whole table is current. An account that could not be read shows the reason
and no numbers:

| Shown | Meaning | What to do |
|---|---|---|
| `expired`, `reauth` | Google refused the saved sign-in | Run `agy-auth login` and choose that account |
| `verify` | Google wants the account verified first | Open the link in `agy-auth details <account>` |
| `no data` | Google answered without quota data | Try again later |
| `no answer` | The request failed or took too long | Check your connection |

Saved readings appear only with `--offline`.

Live readings use undocumented Antigravity endpoints and Antigravity's own
client identity, which Google's Antigravity terms may treat as third-party
access. See [Responsible use](../../README.md#responsible-use).
