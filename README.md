# AI User Portal

Developers sign in with your SSO and see their Prisma AIRS AI Gateway workspaces, API keys, usage and models. It only reads from Strata Cloud Manager.

```sh
curl -fsSL https://paloaltonetworks.github.io/ai-user-portal/install.sh | sh
```

The command installs the `ai-user-portal` binary on macOS or Linux and opens the admin console.

To set up from the terminal instead, without a browser:

```sh
curl -fsSL https://paloaltonetworks.github.io/ai-user-portal/install.sh | sh -s -- up --creds sa.txt --gateway https://gateway.example.com/v1
```

## Disclaimer

AI User Portal is an open-source project maintained by its community. It is not an official Palo Alto Networks product, and Palo Alto Networks does not support it. It is updated from time to time and is not an actively supported product. Review the code fully before you run it. You are responsible for any security or other risks that come from running it.

## Two apps, one binary

| App | Runs on | Start it with |
|---|---|---|
| Admin console | Your machine, `127.0.0.1:4100` | `ai-user-portal admin` |
| User portal | Your infrastructure, port 3000 | `ai-user-portal`, or the image `ghcr.io/paloaltonetworks/ai-user-portal` |

The admin console runs Setup, saves it in `~/.ai-user-portal/config.json`, and generates the user portal's deployment files on its Deploy page.

## Docs

- [Install](https://paloaltonetworks.github.io/ai-user-portal/install.html)
- [Scale](https://paloaltonetworks.github.io/ai-user-portal/deploy.html)
- [Architecture](https://paloaltonetworks.github.io/ai-user-portal/architecture.html)

The site's source is in [docs/](docs/). `node .github/scripts/check-pages.mjs` checks it.

## Local development

Needs [Bun](https://bun.sh) 1.4+. Both apps run against a mock management plane and need no credentials.

```sh
bun run dev          # user portal at http://localhost:3000, signed in without SSO
bun run dev:admin    # admin console at http://127.0.0.1:4100 with a stub SSO provider
bun test
```

`dev/live.js` runs the user portal against a real tenant with a development sign-in. [API-FINDINGS.md](API-FINDINGS.md) records what the management APIs do on a live tenant.

## Releases

Every push to `main` that changes the app runs [release.yml](.github/workflows/release.yml). When `package.json` has a version not yet tagged, it runs the tests, the container scan and the builds, then waits for a person to approve the deployment to the `release` environment. Approved, it pushes tag `v<version>` with the environment's deploy key, and that tag's run builds and publishes: `ai-user-portal-<darwin|linux>-<arm64|x64>` with `SHA256SUMS` as release `v<version>`, and the image for `linux/amd64` and `linux/arm64`, tagged `v<version>` and `latest`. The admin console's deploy files use the `v<version>` tag of its own version. Each file and the image get build provenance signed as `release.yml@refs/tags/v<version>`. Each file's Sigstore bundle is published next to it as `<file>.sigstore.json`, so cosign checks it with no GitHub login. A CycloneDX SBOM for the binaries and one for the image (also stored next to it in GHCR) are attested and published the same way. [Install](https://paloaltonetworks.github.io/ai-user-portal/install.html#verify) gives the commands. The release runs those commands ([verify-release.sh](.github/scripts/verify-release.sh)) on its files before publishing them, and on the published downloads after.

Tags `v*` can be created only with a deploy key (ruleset `release tags`), and the only one is the `release` environment's secret `RELEASE_TAG_KEY`. To replace it: `ssh-keygen -t ed25519 -N '' -f key`, add `key.pub` as a deploy key with write access, store `key` as `RELEASE_TAG_KEY` in the `release` environment, and delete both files. A tag can't be moved or deleted, so if a build fails after tagging, raise the version again.

The container scan, in CI and before each release, fails on any CRITICAL vulnerability and any HIGH one with a fix. An exception goes in [.github/vulnerability-exceptions.json](.github/vulnerability-exceptions.json), through a pull request, with a reason and an expiry at most 90 days out.

A new image package on GitHub starts private. An organization admin must set it to Public once in the package settings, or pulls without credentials fail.

`main` is protected by a ruleset: pull requests only, signed commits only, squash merges only, the CI checks must pass, and nobody can bypass it. `v*` tags can be created only by the release workflow, and never moved or deleted. Releases are immutable.

Changes to `docs/` deploy the site through [pages.yml](.github/workflows/pages.yml).

Dependabot keeps the pinned actions and base images current ([dependabot.yml](.github/dependabot.yml)): one pull request a week per ecosystem, for releases at least 7 days old. [dependencies.yml](.github/workflows/dependencies.yml) merges it once CI passes. A base image update gets a patch version and changelog section first, so it ships as a release. Major updates, and anything else that will not merge, get a comment on the pull request saying so, and wait for a person.
