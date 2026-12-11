# Management API reference

The Strata Cloud Manager and AI Gateway management calls the apps make, and the behaviour they rely on. Each one has been checked against a live tenant. Where this page and the published spec disagree, this page is what the API does.

The apps can make only the calls on the route lists in [src/shared/gateway.js](../src/shared/gateway.js). A new call goes on a list, with a case in `test/security.test.js` and a line here.

| List | Who uses it | Role behind the token |
|---|---|---|
| `PORTAL_ROUTES` | User portal | View Only Administrator |
| `CONSOLE_ROUTES` | Admin console: the portal's reads plus the tenant scan | View Only Administrator |
| `KEY_ADMIN_ROUTES` | Admin console's optional key admin account: key writes, JWT signing keys | Superuser |
| `ONBOARD_ROUTES` | Setup: directory sync, workspaces, the demo directory, the portal's own account | Superuser |

## Hosts

| Plane | Base |
|---|---|
| Token | `https://auth.apps.paloaltonetworks.com/oauth2/access_token` |
| `control` | `https://api.apps.paloaltonetworks.com/ai_gw/v2` |
| `admin` | `https://api.apps.paloaltonetworks.com/ai_gw/admin/v2` |
| `workspace` | `https://api.sase.paloaltonetworks.com/airs/workspace/v1` |
| `cie` | `https://api.sase.paloaltonetworks.com/cie` |
| `iam` | `https://api.sase.paloaltonetworks.com/iam/v1` |

## Authentication

- `POST` the token URL with basic auth `client_id:client_secret` and the body `grant_type=client_credentials&scope=tsg_id:<TSG>`. The token lasts 900 seconds.
- The client ID is `<name>@<tsg>.iam.panserviceaccount.com`, so the TSG can be read from it.
- Roles are per scope: the token's `access` claim maps each scope to roles. A role on one workspace's scope does not cover another workspace. IAM reads are checked at the tenant root.
- Two kinds of 403:
  - `{"error":{"code":"AUTHZ_DENIED"}}` comes from SCM's authorization layer. The request never reached AI Gateway, and the answer is the same for a route that does not exist.
  - `{"success":false,"data":{"errorCode":"AB0x"}}` comes from AI Gateway (AB01 invalid request, AB03 permission or validation).
- A backend `AB0x`, a 200, or Express's `Cannot GET` means the route reached AI Gateway.

## User portal reads (`PORTAL_ROUTES`)

View Only Administrator with no scopes (the tenant root) covers all of these.

| Call | Notes |
|---|---|
| `GET workspace /workspaces` | Every workspace in the tenant. Records have no slug: `id, name, scope_name, description, is_default, status, tsg_id, created_at, updated_at, created_by`. |
| `GET control /workspaces/{id}?workspace_id={id}` | `slug`, `organisation_id`, `scope_name`, `users[]`, and `settings` with the user-key controls (`user_api_key_count`, `user_api_key_rotation_period`, `user_api_key_ttl`, `user_api_key_max_ttl`, `user_key_metadata`, `user_api_key_auto_create`). `users[]` is often empty: SCM role holders and key holders are not workspace members. |
| `GET control /api-keys/{user\|service}?workspace_id=` | The key type must be in the path; `/api-keys` without it is refused. Keys are masked (`nI*****6RZ`); only create and rotate return the full 28-character value. |
| `GET control /providers`, `/providers/models`, `/mcp-servers` | `/providers/models` returns `{slug, provider_details: {id, …}}`. A model's gateway name is `@<provider slug>/<model slug>`. It has no pricing: `/integrations/{slug}/models` needs an organisation-level role. |
| `GET control /logs?workspace_id=&timeOfGenerationMin=&timeOfGenerationMax=` | Not in the spec, and its parameters are camelCase. Returns `{records, total, isQuotaExceeded, capturedTotal}`. `/analytics/*` does not exist on this plane. |
| `GET control /dp-members?workspace_id=&search=` | Directory-provisioned members: `id, email, first_name, last_name, cie_unique_identifier, workspace_role`. `id` is the `user_id` a user key needs. `search` is a case-insensitive substring match, so the portal keeps only the row whose email equals the person's. Paged with `page_size` (1000 is refused) and `current_page`. |

### Turning an email into a user ID

A user key's `user_id` must be a gateway user ID (a random UUID); an email gives AB03 "Invalid user_id". `/dp-members` is the only call View Only can make that returns one, and it lists only people synced from the Cloud Identity Engine into a workspace's mapped groups. No user or member route on IAM or the workspace planes answers to View Only. That is why the portal needs directory sync.

## Tenant scan (`SCAN_ROUTES`)

| Call | Notes |
|---|---|
| `GET admin /directory-sync` | `{status, domains: [<connected domain>], user_identity_attr, settings}`. Disconnected: `domains: []`. `PUT {}` alone makes the status "active" with no domain, so read `domains`, not `status`. |
| `GET admin /directory-sync/status` | `total_mapped_groups`, `total_synced_users`, and per-domain sync state. |
| `GET admin /directory-sync/domains` | Every Cloud Identity Engine directory with its group and user counts. |
| `GET admin /directory-sync/groups?page=&page_size=` | Groups of the connected domain, 50 a page. |
| `GET admin /directory-sync/group-workspace-mappings` | `{mappings: [{id, group, workspace, status}]}`. `workspace_id=` is ignored. |
| `GET admin /organisations/{org}/auth-settings` | JWT trust: static `jwks`, `jwks_url`, `jwt_settings`. It also returns registry credentials and the SCIM token, so only the trust fields leave `gateway.js`. `{org}` is the workspace's `organisation_id`. |
| `GET cie /directory-sync/v1/domains` | Directories with `status.description` (`waiting_initial_sync`, `cache_applied`) and per-resource cache timestamps. |
| `GET iam /access_policies` | Principals and their roles, by email or client ID. No per-user ID. |

Adding `?workspace_id=` to an admin `directory-sync` read gives 403 for every role.

## Key admin (`KEY_ADMIN_ROUTES`)

| Call | Notes |
|---|---|
| `POST control /api-keys/{user\|service}?workspace_id=` | Needs `workspace_id` in the body as well (without it: 404 "Invalid request"). User keys need `user_id` and `scopes` (the portal sends `["completions.write"]`). Returns the full value once. |
| `GET`, `PUT`, `DELETE control /api-keys/{type}/{id}?workspace_id=` | A `PUT` of only `description` keeps every other field. `description` holds up to 200 characters. `expires_at` can be set on create and moved by `PUT` to any future time. |
| `POST control /api-keys/{type}/{id}/rotate?workspace_id=` | Body `{"key_transition_period_ms": 1800000}`; less than 30 minutes is refused. Returns `{id, key, key_transition_expires_at}`. The old value works until then, and a second rotate in that window is refused, so only a delete cuts off a leaked key at once. |
| `PUT admin /organisations/{org}/auth-settings` | Only `{"settings": {"jwks": {"keys": [...]}}}` changes the static keys. Other shapes answer 200 and change nothing, so every write is read back. `settings.jwks_url` must be on the organisation's allowed hosts. |

A create with an empty body tells the roles apart without making anything: Superuser gets 404 "Invalid request", View Only gets 403. Setup's key admin check uses it.

### What AI Gateway checks on a JWT

- An RS256 signature by a known `kid`, from the static keys or the JWKS URL (both are tried).
- `exp`, `organisation_id`, and `scope` or `scopes` holding `completions.write` (a space-separated string or a list).
- Not `iss` or `aud`.
- Workspace: a `workspace_slug` claim lets the token into that workspace. Without one, `email_id` must be a member, and the header `x-portkey-workspace` (slug or ID) picks among their workspaces.
- A newly added static key can take a while to reach the hosted gateway. Retry with a fresh token rather than fail.

## Setup's changes (`ONBOARD_ROUTES`)

### Directory sync (`admin /directory-sync`)

| Call | Notes |
|---|---|
| `PUT /directory-sync` | Partial update. `{domains: [<domain>], user_identity_attr}` connects a directory; `user_identity_attr` is `"User Principal Name"` or `"Mail"`. |
| `DELETE /directory-sync` | Disconnects and removes every mapping and synced person. Setup uses it only for a demo directory it connected. |
| `POST /directory-sync/group-workspace-mappings` | `{group_unique_identifier, workspace_id}`. The group is not checked, so setup checks it against `/groups` first. A group already mapped: 409. |
| `DELETE /directory-sync/group-workspace-mappings/{id}` | Archives the mapping and removes its people. |
| `POST /directory-sync/force-sync` | `{}` starts a full sync. Reconnecting the same directory and mappings brings people back with the same IDs. |

### Workspaces and scopes

- A workspace needs a scope: `POST iam /scopes` `{name, description}` (letters, digits and underscores), then `POST workspace /workspaces` `{name, description, scope_name}`. One workspace per scope.
- A mapping made right after a workspace create can answer 404 "Workspace not found" for a short while; setup retries it for up to a minute.
- There is no API to delete a workspace, so setup reuses workspaces by name.

### The console's demo directory (`cie /directory-sync/v1/cie-directory`)

The API validates bodies strictly but accepts unknown keys.

| Call | Notes |
|---|---|
| `POST /cie-directory` | `{name}` makes a directory with an "Everyone" group. |
| `GET`, `POST`, `DELETE /cie-directory/users` | SCIM. `GET` pages with `startIndex` (from 1) and `count`. `DELETE` takes `{directoryId, users: [{id, email}]}`: each person needs both fields. |
| `POST /cie-directory/groups` | `displayName` must match `/^[a-zA-Z0-9]+$/`. `members` is ignored. |
| `GET /cie-directory/groupId?directoryId=&groupName=` | Finds a group by name. |
| `PATCH /cie-directory/groups/{id}` | The only way to set membership: `operations: [{op: "add"\|"remove", path: "members", value: [{value: <userId>}]}]`. |
| `DELETE /cie-directory/groups/{id}` | 204, also for an unknown ID. |

- There is no API to delete a directory or to start its first full sync. Someone clicks **Full Sync** once in Cloud Identity Engine.
- Later changes reach the directory's cache only with a full sync. Setup writes the people and groups first, asks for one Full Sync, and waits for a cache timestamp newer than its last write.

### The portal's View Only account (`iam`)

- `POST /service_accounts` `{name, description}` returns the client secret, only here.
- `POST /access_policies` `{principal: <client_id>, resource: "prn:<tsg>::::", role: "view_only_admin"}`.
- The new account's token works within seconds.
- `DELETE /service_accounts/{id}` removes the account and its access policies.
