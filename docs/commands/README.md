# Command Reference

Overview of commands available in `agy-auth`.

---

## Core Commands

- [`add`](./add.md): Add the account signed in to Antigravity (`-y`, `-j`)
- [`login`](./login.md): Sign in to another Google account in a browser
- [`list`](./list.md) (`ls`): Show every account with its plan and latest quota (`-a`, `--offline`, `-j`)
- [`switch`](./switch.md) (`sw`): Switch to a saved account, or pick one from a list with the latest quota (`--offline`, `-j`)
- [`current`](./current.md) (`whoami`): Show the account in use (`--offline`, `-j`)
- [`auto`](./auto.md) (`best`): Switch to the account whose quota is most at risk of going to waste (`-n`, `--offline`, `-j`)
- [`details`](./details.md) (`info`): Show everything stored for one account (`--offline`, `-j`)
- [`remove`](./remove.md) (`rm`): Remove saved accounts (`--all`, `-y`, `--offline`, `-j`)

---

## Configuration and Maintenance

- [`alias`](./alias.md): Set or clear an account alias (`set`, `clear`)
- [`project`](./project.md): Set or clear the GCP project (`set`, `clear`)
- [`model`](./model.md): Set or clear the preferred model (`set`, `clear`)
- [`export`](./export.md): Write a backup of saved accounts (`--include-secrets`, `-y`, `-j`)
- [`import`](./import.md): Read a backup of saved accounts (`--overwrite`, `-j`)
- [`clean`](./clean.md): Delete old managed backup files (`--dry-run`, `--all`, `-j`)
- [`doctor`](./doctor.md): Check for problems (`--offline`, `-j`)
- [`update`](./update.md): Update agy-auth to the latest version (`--check`, `-j`)
