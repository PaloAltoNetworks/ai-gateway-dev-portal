# AI Developer Portal

Self-service portal for developers on the AI gateway. Developers sign in with SSO, create and rotate API keys, see their usage, and browse the approved models and MCP servers. Workspace managers also see all keys and per-member usage, and can create keys for members and service keys.

## Admin quickstart

You need Docker, an org admin API key for the management plane ([scopes](#admin-key-scopes)), and an OIDC app in your IdP.

**1. Get the code and a config file.**

```sh
git clone https://github.com/PaloAltoNetworks/ai-gateway-dev-portal.git
cd ai-gateway-dev-portal
cp .env.example .env
```

**2. Fill in the eight required values in `.env`.** Leave the rest as they are.

| Variable | What to put |
|---|---|
| `MGMT_PLANE_BASE_URL` | Management plane URL, including `/v1` |
| `MGMT_ADMIN_KEY` | Org admin API key |
| `GATEWAY_URL` | Gateway URL that developers call |
| `PUBLIC_URL` | URL where the portal will be reached, such as `https://portal.example.com` |
| `SESSION_SECRET` | Output of `openssl rand -base64 48` |
| `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` | From your IdP's OIDC app |

**3. In your IdP's OIDC app**, add the redirect URI `<PUBLIC_URL>/auth/callback` and allow the scopes `openid email profile`.

**4. Start it.**

```sh
docker build -t ai-developer-portal .
docker run -d --name ai-developer-portal -p 3000:3000 --env-file .env ai-developer-portal
curl localhost:3000/healthz    # {"ok":true}
```

**5. Put it behind HTTPS** at `PUBLIC_URL` (a reverse proxy, load balancer or ingress pointing at port 3000). Open `PUBLIC_URL` and sign in. You can sign in only if your SSO email is a user in the management plane.

If the container exits, `docker logs ai-developer-portal` names the missing or invalid variable.

## Try it without any setup

Needs [Bun](https://bun.sh) 1.4 or later. This runs the portal against a mock management plane and signs you in as a mock manager, with no IdP or keys:

```sh
bun run dev      # http://localhost:3000
bun test
```

`DEV_LOGIN_EMAIL=diane.kowalski@example.com bun run dev` signs in as a member. The mock data is in `dev/mock-mgmt-plane.js`.

---

## Reference

### All variables

`server.js` reads these from the environment, or from `.env` in its working directory.

| Variable | Required | Default | Use |
|---|---|---|---|
| `MGMT_PLANE_BASE_URL` | Yes | | Management plane URL, including `/v1`. Example: `https://mgmt.example.com/v1` |
| `MGMT_ADMIN_KEY` | Yes | | Org admin API key. Scopes below |
| `GATEWAY_URL` | Yes | | Gateway URL in the code samples |
| `SESSION_SECRET` | Yes | | At least 32 characters. Signs the session cookies |
| `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` | Yes | | OIDC app in your IdP (code flow with PKCE) |
| `PUBLIC_URL` | Yes, outside local dev | `http://localhost:<PORT>` | Public URL of the portal. Sets the SSO redirect URI; cookies are `Secure` when it starts with `https://` |
| `PORT` | No | `3000` | Listen port |
| `SESSION_HOURS` | No | `8` | Session length in hours |
| `PORTAL_NAME` | No | `AI Developer Portal` | Name in the sidebar and login screen |
| `ADMIN_CONSOLE_NAME` | No | `Admin Console` | Name of the admin console in the UI |
| `ADMIN_CONSOLE_URL` | No | none | Admin console link. Hidden when empty |
| `DOCS_URL` | No | none | Developer docs link on Get Started. Hidden when empty |
| `NODE_ENV` | No | `production` in the Docker image | With `production`, the server refuses to start if `DEV_LOGIN_EMAIL` is set |
| `DEV_LOGIN_EMAIL` | Dev only | | Skips SSO and signs everyone in as this email. `bun run dev` sets it to `sarah.chen@example.com` |

### Admin key scopes

| Scope | Use |
|---|---|
| `organisation_users.read`, `organisation_users.list` | Find the user at login |
| `workspaces.read`, `workspaces.list` | Workspace switcher |
| `workspace_users.read`, `workspace_users.list` | Roles, Members page |
| `workspace_user_api_keys.create/read/update/delete/list` | User keys |
| `workspace_service_api_keys.create/read/update/delete/list` | Service keys |
| `analytics.view` | Overview, Members, Get Started, key budgets |
| Read access to providers, integrations, MCP servers | Catalog. **Not yet verified** (see below) |

> **Not yet verified against a live tenant.** The API spec does not name the scopes for `GET /providers`, `/integrations`, `/integrations/{slug}/models` and `/mcp-servers`, and this list has not been tested end to end with a real SCM tenant yet (tracked in GATEWA-06). If the Catalog page shows an error, the server log has a line `management plane GET <path> -> 403`; add the scope for that path to the admin key.

### Other ways to run it

| Option | Commands |
|---|---|
| Binary | `bun run build:linux` makes `dist/ai-developer-portal-linux-x64` and `-linux-arm64` (about 80 MB each). Copy one to the host and run it next to the `.env`. The host needs no runtime |
| Source | `bun server.js`. Bun reads `.env` from the working directory |

Health check: `GET /healthz`. The Docker image checks it on its own every 30 seconds, so `docker ps` shows `healthy`. The image runs as the non-root user `portal` (UID 10001), and the build never copies `.env` into it. Sessions are signed cookies, so you can run more than one replica with no shared store, as long as they share `SESSION_SECRET`.

### Before production

- **Gateway version.** Per-member usage uses `metadata._user`, which the server sets on each user key. The key metadata must override request metadata, or a caller can bill another member. The gateway applies this order from v1.10.20.

## How it works

- **One server file, one HTML file.** `server.js` has no dependencies. `public/index.html` loads React and antd from a CDN, so the UI has no build step.
- **One binary.** `bun run build` compiles the server and the UI into one executable.
- **The browser never holds the admin key.** The server holds one management-plane admin key and checks the user's role before each management-plane call.

| Page | Who | Management-plane calls |
|---|---|---|
| Login | All | `GET /admin/users?email=`, `GET /admin/workspaces` (when the user has no `workspace_ids`), `GET /admin/workspaces/{id}`, `GET /admin/workspaces/{id}/users?email=` |
| Get Started, Overview | All | `GET /analytics/graphs/cost`, `/analytics/graphs/requests` (filtered by `_user` for members) |
| My API Keys | All | `GET /api-keys`, `POST /api-keys/workspace/user`, `POST /api-keys/{id}/rotate`, `DELETE /api-keys/{id}` |
| Workspace Keys | Managers | Same, plus `POST /api-keys/workspace/service` |
| Members | Managers | `GET /admin/workspaces/{id}/users`, then `GET /analytics/graphs/{cost,requests}` per member, filtered by `_user` |
| Catalog | All | `GET /providers`, `/integrations`, `/integrations/{slug}/models`, `/mcp-servers` |

Rules the server enforces:

- A member sees and changes only their own keys. A manager can act on any key in the workspace.
- Only managers create service keys, or keys for another member.
- The server sets `user_id` and `metadata._user` on each user key. The browser cannot set them.
- The full key value is passed to the browser once, on create or rotate. The server does not log or store it.

## Update

- **UI:** edit `public/index.html`. `bun run dev` restarts on save, so a reload shows the change. The binary contains the UI, so rebuild to ship it.
- **Server:** edit `server.js`, run `bun test`, then rebuild and redeploy.
- **Libraries:** the CDN versions are pinned in the `<script>` tags in `public/index.html`.
