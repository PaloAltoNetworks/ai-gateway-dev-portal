# AI Developer Portal

Developers sign in with your SSO and see their Prisma AIRS AI Gateway workspaces, their own API keys, their usage and the models they can use. The portal is read-only: it sends only GET requests to the management APIs.

## Install

```sh
curl -fsSL https://paloaltonetworks.github.io/ai-gateway-dev-portal/install.sh | sh
```

This downloads the binary for macOS or Linux, verifies its checksum and opens the admin console in your browser.

## Admin console and developer portal

| App | Runs on | Started with | Configured by |
|---|---|---|---|
| Admin console | Your machine, `127.0.0.1:4100` | `ai-developer-portal admin` | The setup wizard, saved in `~/.ai-developer-portal/config.json` |
| Developer portal | Your infrastructure, port 3000 | `ai-developer-portal` (or the container image) | Environment variables the admin console generates |

The admin console runs the setup wizard, then becomes the admin portal: it generates the developer portal's deployment files (Docker, Kubernetes, systemd), checks a deployed portal, and shows the workspaces, keys and members the service account can reach.

## Docs

- [Install](https://paloaltonetworks.github.io/ai-gateway-dev-portal/install.html): the installer, the config file, updates
- [Setup](https://paloaltonetworks.github.io/ai-gateway-dev-portal/setup.html): each wizard step and its errors
- [Deploy](https://paloaltonetworks.github.io/ai-gateway-dev-portal/deploy.html): Docker, Kubernetes, Linux, HTTPS and every environment variable
- [Scale](https://paloaltonetworks.github.io/ai-gateway-dev-portal/scale.html): replicas, autoscaling, secret rotation

The site's source is in [docs/](docs/). What the management APIs do on a live tenant is recorded in [API-FINDINGS.md](API-FINDINGS.md).

## Local development

Needs [Bun](https://bun.sh) 1.4+. Both commands run against a mock management plane and need no credentials:

```sh
bun run dev          # developer portal at http://localhost:3000, signed in without SSO
bun run dev:admin    # admin console at http://127.0.0.1:4100 with a stub SSO provider; prints the setup answers
bun test             # includes test/flow.test.js, the whole admin journey end to end
```

`dev/live.js` runs the developer portal against a real tenant with a development sign-in. `node .github/scripts/check-pages.mjs` checks the docs site.

## Releases

Every push to `main` that changes the app runs [release.yml](.github/workflows/release.yml):

1. `bun test`.
2. Builds `main.js` into binaries for `darwin-arm64`, `darwin-x64`, `linux-arm64` and `linux-x64` (macOS builds are ad-hoc signed).
3. Publishes GitHub release `v<major.minor>.<run number>` with the binaries and `SHA256SUMS`, marked latest. The installer downloads from it.
4. Pushes `ghcr.io/paloaltonetworks/ai-gateway-dev-portal` for `linux/amd64` and `linux/arm64`, tagged `latest` and with the version.

A manual run of the workflow from a branch other than `main` runs the tests and builds, and publishes nothing.

The first image push creates the `ai-gateway-dev-portal` package on GitHub, and new organization packages are private. An organization admin must set the package's visibility to Public once, in the package settings. Until then the last step of the image job fails, and `docker run` and Kubernetes cannot pull the image without credentials.

Major and minor come from `package.json`; change them there. The workflow writes the full version into `package.json` before it builds. Changes to `docs/` deploy the site through [pages.yml](.github/workflows/pages.yml).
