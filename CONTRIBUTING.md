# Contributing

Thanks for helping. Open an issue before a large change, so we can agree on the approach first.

## Set up

You need [Bun](https://bun.sh) 1.4 or later. Nothing else: both apps run against a mock of the management APIs.

```sh
bun run dev          # user portal at http://localhost:3000, signed in without SSO
bun run dev:admin    # admin console with a stub SSO provider; prints the link
bun test             # every test, including the full admin journey
```

## Where things are

| Path | What it is |
|---|---|
| `main.js` | Entry point. `admin` starts the admin console; no argument starts the user portal. |
| `admin.js`, `config.js` | Admin console: setup checks, the saved setup, generated deploy files. |
| `server.js`, `gateway.js` | User portal: sign-in and sessions; every call to the management APIs. |
| `public/` | Both apps' pages. |
| `docs/` | The documentation site and `install.sh`. |
| `dev/`, `test/` | The mock management plane, a stub SSO provider, and tests. |

## Rules for a change

- **Tests.** Add or change tests with every behaviour change. `bun test` must pass.
- **Management API calls.** Use only routes recorded as working in [API-FINDINGS.md](API-FINDINGS.md). If you verify a new one, add it there with what you saw.
- **No secrets or tenant data.** No keys, tokens, tenant or workspace IDs, internal hostnames or IP addresses in code, tests, docs or commits. Use `example.com` and placeholders.
- **User-facing text.** Short, plain sentences in the second person. Say what to do and what happens. No filler words, no exclamation marks.
- **Docs.** If you change what an admin sees or does, update the matching page in `docs/` in the same pull request.

## Pull requests

Keep each pull request to one change, say what it changes and why, and make sure the checks pass. A maintainer reviews and merges.

## License

By contributing, you agree that your contributions are licensed under the [MIT License](LICENSE).
