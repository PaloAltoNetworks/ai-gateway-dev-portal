# AI Developer Portal

Developers sign in with your SSO and see their AI Gateway workspaces, API keys, usage and models at `/`. Admins see every workspace, key and key holder at `/admin`. Both are read-only for now.

## Try it

Needs [Bun](https://bun.sh) 1.4+. Runs against a mock, no setup:

```sh
bun run dev    # http://localhost:3000 and /admin
bun test
```

## Deploy

Follow [docs/setup.html](docs/setup.html): create an SCM service account, create an OIDC app, set the variables in `.env`, then:

```sh
docker build -t ai-developer-portal .
docker run -p 3000:3000 --env-file .env ai-developer-portal
```

## Notes

- **Who sees what.** IdP groups decide it: `WORKSPACE_GROUPS` maps workspaces to groups, `ADMIN_GROUPS` names who may open `/admin`.
- **Service account.** It needs a role on each workspace the portal serves.
- **Keys.** A person sees their keys once the portal knows their SCM user ID, from the workspace's AI Gateway members or `USER_DIRECTORY`.
- **Live tenant.** `dev/live.js` runs the portal against a real tenant with dev login.
- **API behaviour.** What the management APIs actually do is recorded in [API-FINDINGS.md](API-FINDINGS.md).
