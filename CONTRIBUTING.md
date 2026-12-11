# Contributing

Thanks for helping. Open an issue before a large change, so we can agree on the approach first.

## Set up

You need [Bun](https://bun.sh) 1.4 or later. Nothing else: both apps run against a mock of the management APIs.

```sh
bun run dev          # user portal at http://localhost:3000, signed in without SSO
bun run dev:admin    # admin console with a stub SSO provider; prints the link
bun test             # every test, including the full admin journey
```

### End to end with a real SSO provider

`dev/e2e-keycloak.js` runs the whole journey against a real tenant and a local [Keycloak](https://www.keycloak.org): setup, sign-in for four test users, the user portal's pages and the deploy check. It needs Docker and a service account with access to one workspace, and it creates one key in that workspace and deletes it at the end.

```sh
docker run -d --name aiup-keycloak -p 127.0.0.1:8080:8080 \
  -e KC_BOOTSTRAP_ADMIN_USERNAME=admin -e KC_BOOTSTRAP_ADMIN_PASSWORD=admin \
  -v "$PWD/dev/keycloak:/opt/keycloak/data/import:ro" \
  quay.io/keycloak/keycloak:26.0.7 start-dev --import-realm
SCM_CREDS_FILE=path/to/creds GATEWAY_URL=https://your-gateway/v1 WORKSPACE=YourWorkspace bun dev/e2e-keycloak.js
```

The realm in `dev/keycloak/aiup-realm.json` is for local testing only: its client secret and passwords are public.

## Where things are

| Path | What it is |
|---|---|
| `main.js` | Entry point. `admin` starts the admin console; no argument starts the user portal. |
| `admin.js`, `config.js` | Admin console: setup checks, the saved setup, generated deploy files. |
| `server.js`, `gateway.js`, `seal.js` | User portal: sign-in and sessions; every call to the management APIs. |
| `public/` | Both apps' pages. |
| `docs/` | The documentation site and `install.sh`. |
| `dev/`, `test/` | The mock management plane, a stub SSO provider, and tests. |

## Rules for a change

- **Tests.** Add or change tests with every behaviour change. `bun test` must pass.
- **Management API calls.** Use only routes recorded as working in [API-FINDINGS.md](API-FINDINGS.md). If you verify a new one, add it there with what you saw. The user portal can make only the calls on `PORTAL_ROUTES` in `gateway.js`, and the admin console only those on `CONSOLE_ROUTES`. A new one goes on the list with a case in `test/security.test.js`, which also lists the routes by hand. Never return, log or forward the SCM token.
- **No secrets or tenant data.** No keys, tokens, tenant or workspace IDs, internal hostnames or IP addresses in code, tests, docs or commits. Use `example.com` and placeholders.
- **User-facing text.** Short, plain sentences in the second person. Say what to do and what happens. No filler words, no exclamation marks.
- **Docs.** If you change what an admin sees or does, update the matching page in `docs/` in the same pull request.
- **Version and changelog.** A change to the app (`main.js`, `server.js`, `admin.js`, `gateway.js`, `config.js`, `seal.js`, `public/`, `Dockerfile`) raises the version in `package.json` and adds its section at the top of [CHANGELOG.md](CHANGELOG.md): `## 1.2.0 · 9 December 2026`, a one-line summary, then bullets that start with a bold phrase and say what people will notice, not how it was built. Run `node .github/scripts/changelog.mjs build` to update the site's Changelog page. Merging publishes the release with that section as its notes. Several pull requests can share one version: add to its section instead of raising it again until it is released.

## Pull requests

Keep each pull request to one change, say what it changes and why, and make sure the checks pass. A maintainer reviews and merges.

`main` takes changes only through a pull request: no direct pushes, force pushes or deletion, for admins too. A pull request merges only once **Test and build**, **Secret scan** and **Container scan** pass, and only as a squash merge. Every commit in the pull request must be signed: set up [SSH or GPG commit signing](https://docs.github.com/authentication/managing-commit-signature-verification) and add the key to your GitHub account as a signing key. Tags `v*` are made only by the release workflow and can never be moved or deleted.

Every pull request runs `bun test` and a build, a secret scan of the git history with gitleaks, and a Trivy scan of the container image (`.github/workflows/ci.yml`), which fails on any CRITICAL vulnerability and any HIGH one that has a fix. A vulnerability that doesn't apply goes in `.github/vulnerability-exceptions.json` with a reason and an expiry; the release runs the same scan. If a test or dev tool needs a fake secret, start its value with `dev-only-` or `test-` so the secret scan allows it.

Each release's notes are generated from the pull requests merged since the previous release, so the pull request title is the changelog entry.

## License

By contributing, you agree that your contributions are licensed under the [MIT License](LICENSE).
