# Dev tools

Everything here is for working on the apps. None of it ships in the binary or the image.

## Run the apps locally

| Command | What it does |
|---|---|
| `bun run dev` | User portal at http://localhost:3000, against the mock management plane, signed in without SSO ([dev.js](dev.js)). |
| `bun run dev:admin` | Admin console against the mock, with a stub SSO provider ([admin-dev.js](admin-dev.js)). `SETUP=done` finishes setup at start; `TENANT=finish-sync\|sync-off\|demo\|activate-cie` starts the stand-in tenant in another state. |
| `bun dev/live.js` | User portal against a real tenant, with a development sign-in. The header says which variables it needs. |
| `bun --watch dev/kit.js` | Every UI component in every state, on the real styles, at http://localhost:3030 ([kit.html](kit.html)). |
| `bun dev/shoot.js OUT_DIR URL…` | Screenshots of the dev servers in light and dark, at desktop and phone width. |
| `node dev/diagrams.js` | Redraws the diagrams in `docs/architecture.html`. |
| `dev/check-release.sh [vX.Y.Z]` | Checks a published release as someone installing it would: downloads it without a token, verifies it with cosign, then runs this computer's binary and the image and checks their version. Needs curl, jq, cosign and docker. |

## Stand-ins the tests use

| File | Stands in for |
|---|---|
| [mock-mgmt-plane.js](mock-mgmt-plane.js) | Strata Cloud Manager auth, the AI Gateway management APIs and AI Gateway itself, with the behaviour in [management-api.md](management-api.md). |
| [fake-keycloak.js](fake-keycloak.js) | The demo sign-in provider (Keycloak's admin API and OpenID endpoints) and the docker CLI. |
| [fake-kube.js](fake-kube.js) | The Kubernetes API, with RBAC, conflicts and server-side apply. |
| [keycloak/](keycloak/) | A realm for a local Keycloak. Its client secret and passwords are public: local testing only. |

## End to end against a real tenant

Each run in [e2e/](e2e/) drives the real apps against a real tenant and prints no secrets, tokens or hostnames. Its header lists the variables it needs and what it changes. Credentials files hold `Client ID: …` and `Client Secret: …`, as Strata Cloud Manager shows them.

| Run | What it covers | Changes the tenant |
|---|---|---|
| [scan.js](e2e/scan.js) | The tenant scan and plan, with a View Only account | No |
| [account.js](e2e/account.js) | A Superuser in the first step makes the portal its own View Only account | Makes and deletes a service account |
| [keycloak.js](e2e/keycloak.js) | Setup, sign-in for four test users through Keycloak, the portal's pages, the deploy check | One key, deleted at the end |
| [jwt.js](e2e/jwt.js) | Turning JWT on, and AI Gateway taking the portal's tokens | Signing keys, restored at the end |
| [demo.js](e2e/demo.js) | Demo mode with Keycloak in Docker | Signing keys, restored at the end |
| [onboard.js](e2e/onboard.js) | Finishing directory sync | Disconnects and reconnects directory sync |
| [demo-tenant.js](e2e/demo-tenant.js) | Building a demo tenant | Makes a demo directory, people and workspaces |

[keycloak.js](e2e/keycloak.js) and [jwt.js](e2e/jwt.js) need a local Keycloak with the realm here:

```sh
docker run -d --name aiup-keycloak -p 127.0.0.1:8080:8080 \
  -e KC_BOOTSTRAP_ADMIN_USERNAME=admin -e KC_BOOTSTRAP_ADMIN_PASSWORD=admin \
  -v "$PWD/dev/keycloak:/opt/keycloak/data/import:ro" \
  quay.io/keycloak/keycloak:26.0.7 start-dev --import-realm
SCM_CREDS_FILE=path/to/creds GATEWAY_URL=https://your-gateway/v1 WORKSPACE=YourWorkspace bun dev/e2e/keycloak.js
```
