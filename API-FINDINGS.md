# Prisma AIRS management API: what works on a live tenant

Tested live against one tenant and one test workspace, starting 2026-12-09. The caller is an SCM service account with `superuser` on that workspace's scope and `base` at the TSG root.

Where this file and the published spec (PaloAltoNetworks/openapi) disagree, this file is what the API actually does.

## Authentication

- Token: `POST https://auth.apps.paloaltonetworks.com/oauth2/access_token` with basic auth `client_id:client_secret` and body `grant_type=client_credentials&scope=tsg_id:<TSG>`. Lasts 900 s.
- The client ID is `<name>@<tsg>.iam.panserviceaccount.com`, so the TSG can be read from it.
- The token's `access` claim maps each scope to roles, for example `{"prn:<tsg>::::<scope_name>": ["superuser"], "prn:<tsg>::::": ["base"]}`. **Roles are per workspace scope.** A service account with `superuser` only on another workspace gets `AUTHZ_DENIED` on everything here, and the Workspace Service lists 0 workspaces for it.
- There are two kinds of 403, and they mean different things:
  - `{"error":{"code":"AUTHZ_DENIED"}}` is **SCM's authorization layer**. The request never reached AI Gateway. It also comes back for routes that may not exist, so it hides whether a route exists.
  - `{"success":false,"data":{"errorCode":"AB0x"}}` is **the AI Gateway backend** (AB01 = invalid request, AB03 = permission or validation, for example "Invalid user_id").

## API keys: put the key type in the path

The spec says `/api-keys`, `/api-keys/{id}` and `/api-keys/{id}/rotate`. With a workspace-scoped role, SCM refuses all of those (`AUTHZ_DENIED`). **The same operations work when the type (`service` or `user`) sits in the path:**

| Operation | Works | Refused (AUTHZ_DENIED) |
|---|---|---|
| List | `GET /ai_gw/v2/api-keys/{service\|user}?workspace_id=<uuid>` | `GET /api-keys`, `/v1/api-keys`, `/admin/v2/api-keys`, `/workspaces/{id}/api-keys` |
| Create | `POST /ai_gw/v2/api-keys/{service\|user}?workspace_id=<uuid>` | `POST /api-keys/workspace/{type}` (legacy path) |
| Get | `GET /ai_gw/v2/api-keys/{type}/{id}?workspace_id=<uuid>` | `GET /api-keys/{id}` |
| Update | `PUT /ai_gw/v2/api-keys/{type}/{id}?workspace_id=<uuid>`, returns `{}` | `PUT /api-keys/{id}` |
| Rotate | `POST /ai_gw/v2/api-keys/{type}/{id}/rotate?workspace_id=<uuid>`, body `{"key_transition_period_ms":1800000}`, returns `{id, key, key_transition_expires_at}` | `POST /api-keys/{id}/rotate` |
| Delete | `DELETE /ai_gw/v2/api-keys/{type}/{id}?workspace_id=<uuid>`, returns `{}` | `DELETE /api-keys/{id}` |

Other facts about keys:

- **Keys are masked on list and get** (`"key":"nI*****6RZ"`). The full key (28 characters) is returned only by create and rotate.
- A key on list or get has these fields: `id, key (masked), name, description, type (workspace-service|workspace-user), organisation_id, workspace_id, user_id, status, created_at, last_updated_at, creation_mode (api), rate_limits, usage_limits, reset_usage, expires_at, last_reset_at, last_rotated_at, alert_emails, expiry_enforced, allow_config_override, api_key_defaults_id, created_by (the caller's SCM sub), last_updated_by, scopes, defaults {metadata, config_id}, object`.
- **A user key's `user_id` is an SCM identity ID, not a gateway member ID.** `POST /api-keys/user` with `user_id` set to the service account's own token `sub` returned 200 and a real `workspace-user` key, even though the workspace's `users[]` is empty. A random UUID or an email gives AB03 ("Invalid user_id"); no `user_id` gives AB01. So the backend checks the ID against the tenant's SCM identities.
- **`scopes` is required** on user keys: without it, AB01 "Validation failed … param: scopes". The portal sends `["completions.write"]`.
- **The full user-key lifecycle works live**: create, get, rotate (`key_transition_expires_at` 30 minutes out) and delete on `/api-keys/user[/{id}[/rotate]]`. Verified on the test workspace on 2026-12-09; the probe key was deleted.
- **Every key write works on both types** (re-verified 2026-12-09 on `user` and `service`): create, get, update (`PUT` changes `name` and `usage_limits`; `defaults.metadata._user` is kept), rotate and delete. A deleted key's get returns 404.
- **Create needs `workspace_id` in the body as well as the query.** Without it the create answers 404 "Invalid request".
- **Rotate's `key_transition_period_ms` must be at least 30 minutes.** 300000, 600000 and 0 give 400 "Validation failed: Invalid value"; 1800000 works. Larger values were not tested.
- **One rotation per transition window.** While the previous key version is still valid, a second rotate gives 400 "Cannot rotate: a previous key version is still active". So rotate cannot cut off a leaked key at once; deleting the key can.
- Rotate returns the new full key (28 characters) and `key_transition_expires_at`; the old key keeps working until then.
- **`?user_id=` on `GET /api-keys/user` is ignored**: it returns every user key in the workspace. Filtering to a person's own keys has to happen in the portal, which it does.

## Policies

- `POST/GET/DELETE /ai_gw/v2/policies/usage-limits[/{id}]?workspace_id=<uuid>` and `/policies/rate-limits` work.
- `conditions: [{key: "metadata._user", value: "*"}]` with `group_by: [{key: "metadata._user"}]` is accepted.
- `GET /policies/usage-limits/{id}?include_usage=true` and `/entities` work.

## Analytics and logs

- `/ai_gw/v2/analytics/*` returns **404 `Cannot GET`**: the route doesn't exist at that path. `/ai_gw/analytics`, `/ai_gw/v1/analytics` and `/ai_gw/admin/v2/analytics` return `AUTHZ_DENIED`.
- **`GET /ai_gw/v2/logs?workspace_id=<uuid>&timeOfGenerationMin=<iso>&timeOfGenerationMax=<iso>` works.** It is not in the spec, and its parameters are **camelCase**. It returns `{"success":true,"data":{"records":[],"total":0,"isQuotaExceeded":false,"capturedTotal":0}}`. `GET /v2/logs/{generationId}` is the detail route: any segment after `/logs/` is read as a generation ID.
- `GET /ai_gw/v2/logs/exports?workspace_id=` works (lists exports).

## Workspaces

- **`GET /ai_gw/v2/workspaces/{id}?workspace_id=<same id>` works and is the most useful call here.** It returns `slug`, `organisation_id`, `scope_name`, `users[]` (the gateway's workspace members), `security_settings`, `data_plane_security_settings`, and **`settings`**, the admin's user-key self-service controls:
  `{"user_api_key_count":3,"user_api_key_rotation_period":30,"user_api_key_ttl":0,"user_api_key_max_ttl":0,"user_key_metadata":1,"user_key_metadata_override":1,"user_api_key_auto_create":false,"debug_log":0}`.
- `GET /ai_gw/v2/workspaces?workspace_id=<id>` lists the workspace with its slug. Without `workspace_id` it returns AB03.
- On the test workspace, `users` is `[]` even after users were added in SCM, and it stays empty after a user key exists. **SCM role assignments are not AI Gateway workspace members, and neither are key holders.**

- The Workspace Service, `GET https://api.sase.paloaltonetworks.com/airs/workspace/v1/workspaces[/{id}]`, also works. Records have no slug: the fields are `id, name, scope_name, description, is_default, status, tsg_id, created_at, updated_at, created_by`.
- `exact_name=` worked once the role was in place.

## Catalog

- These return 200 with `?workspace_id=`: `/ai_gw/v2/providers`, `/v2/providers/models`, `/v2/mcp-servers`, `/v2/mcp-integrations`, `/v2/configs`, `/v2/guardrails`, `/v2/policies/access`, and **`/ai_gw/v2/integrations`** (the control plane serves integrations as well).
- `/ai_gw/admin/v2/integrations`, `/v2/models` and `/v2/feedback` return `AUTHZ_DENIED` with a workspace-scoped role.
- The test workspace has no integrations, providers or MCP servers yet, so it cannot serve inference.
- The test tenant's gateway is on a private network, not the public internet.
- **With a provider in the workspace (2026-12-09):** `/providers` lists it (`slug`, `integration_id`, `integration_slug`, `status`), `/integrations` lists its integration, and `/mcp-servers` lists MCP servers with `url`, `auth_type`, `status`.
- **`GET /ai_gw/v2/providers/models?workspace_id=` lists the workspace's models**: `{object, total, data:[{slug, base_model_slug, provider_count, supported_providers, provider_details:{id, ai_provider_id, integration_id}}]}`. `provider_details.id` is the provider's `id`, so a model's gateway name is `@<provider slug>/<model slug>`. It carries no pricing.
- **`GET /integrations/{slug}/models` returns 403** ("You do not have enough permissions") for a workspace-scoped role: integrations are organisation-level. Pricing therefore needs an org-level role; the portal must list models from `/providers/models` and treat prices as optional.
- A service key created through the API served real requests through the gateway: `@vertex/anthropic.claude-haiku-5-5` and `@vertex/gemini-3.8-flash` both answered 200.

## Identity

- Every user and member path tried returns `AUTHZ_DENIED`: `/admin/users`, `/admin/workspaces/{id}/users`, `/users`, `/workspaces/{id}/users|members`, the same on the admin plane and the Workspace Service, and `/iam/v1/access_policies|service_accounts|sso_users`.
- Retried 2026-12-09 with `?workspace_id=`, plus `/v2/users/me`, `/v2/me`, `/v2/groups`, `/v2/teams`, `/v2/invites`, `/v2/audit-logs` and `/v1/*` variants: all `AUTHZ_DENIED`. IAM on its current host `https://api.strata.paloaltonetworks.com/iam/v1/access_policies|sso_users|users`: also `AUTHZ_DENIED`, because the service account holds only `base` on the tenant root.
- **There is no API this service account can call that turns an email into an SCM user ID.** Ways to get one:
  1. The workspace's `users[]`, when the gateway populates it. The portal reads it first.
  2. **`USER_DIRECTORY`** (portal config): an admin-maintained `{email: SCM user ID}` map. The portal's admin Members page lists any user key whose owner it can't name, with the SCM user ID to copy into the map. A key an admin makes for a person in SCM therefore reveals that person's ID.
  3. `GET /mcp-servers/{id}/user-access?search=`: the portal used it until 1.2.1; see Roles and identities below. It needs an MCP server in the workspace, and an MCP integration's URL must be on the organisation's allowed hosts (`AB01 … not in your organisation's allowed hosts` for example.com).
  4. IAM read access on the tenant root (`GET /iam/v1/access_policies` lists principals by email). It needs a tenant-level role for the portal's service account, which only an admin can grant.

## How to tell whether a route exists

SCM's authorization layer only passes routes on its allow-list. `AUTHZ_DENIED` means not allowed, or not there. A backend `AB0x`, a 200, or Express's `Cannot GET` means the route reached AI Gateway. `dev/probe-live.js` and a GET sweep against this rule found the routes above.

## Log

- 2026-12-09: the first probe ran with the role on the wrong workspace, so everything was refused. With the role on the test workspace: key create (service) worked, but list, get and delete were refused. Then the `{type}` path variants were found.
- 2026-12-09 (later): user keys bind to SCM identity IDs. A key bound to the service account's own `sub` was created, rotated and deleted. `scopes` is required. `?user_id=` is ignored. The workspace's `users[]` stays empty. Added `USER_DIRECTORY` to the portal, and unmapped key holders now show on Members.

## Roles and identities (verified 2026-12-09)

- **View Only Administrator with no scopes** (the tenant root) is enough for every user portal read: Workspace Service list (all workspaces in the tenant), workspace detail, `/providers`, `/providers/models`, `/integrations`, `/mcp-servers`, `/api-keys/user`, `/api-keys/service`, `/logs`. `/integrations/{slug}/models` (prices) still answers 403. Creating a key answers 403 "Access denied".
- A role scoped to workspaces never covers IAM: IAM reads are checked at the tenant root. With no scopes, `GET /iam/v1/access_policies` lists principals (users by email, service accounts by client ID), with no per-user ID field. `/iam/v1/users` answers 403 even for Superuser; `/iam/v1/sso_users` answers 404.
- A user key's `user_id` must be an SCM identity ID; an email is refused ("Invalid user_id"). A service account's ID equals its token `sub`.
- (Until 1.2.1; the portal now uses `/dp-members`, below.) **`GET /mcp-servers/{id}/user-access?search=<email>`** returns `user_id, first_name, last_name` for people the gateway knows (workspace members), searchable by email. Its `user_id` makes a valid user key. It needs an MCP server in the workspace.
- **People with no SCM identity at all** are listed there too: a person added to a workspace by an email that is not in SCM has a `user_id`, and a user key bound to it is created (200). The workspace detail's `users[]` was empty on the live tenant, so this search is how the portal finds a signed-in person.
- The search is SQL `ILIKE '%term%'` over email and names, unescaped, case-insensitive: `_` matches one character, `%` any run, `\` escapes; regex characters are literal. It does not return the email, and has no exact-match parameter (`email=`, `user_email=`, `filter=` are ignored). So `ana@example.com` also finds `dana@example.com`. The portal (`lookupUser` in gateway.js) keeps a row only when it matches the escaped email and matches neither `_` + email nor email + `_`, requires exactly one, and checks with `_` + the email without its first letter that wildcards still work, so it finds no one if the gateway ever escapes them. Each search took about 0.2 s; a lookup about 0.8 s.
- A key's `description` holds 200 characters (500 is refused), is returned by list, and can be changed with PUT.

## Key admin: what the console's Superuser account relies on (verified 2026-12-09)

- **A PUT of only `description` keeps every other field**: name, `defaults.metadata` and `expires_at` stay. The View Only list returns the new description at once.
- **`expires_at` can be set on create and moved by PUT** to any future time. A past time gives 400 "API key expiry date must be in the future".
- **A create with an empty body tells the roles apart without making anything.** `POST /api-keys/user?workspace_id=<id>` with `{}`: Superuser gets 404 "Invalid request" (AB02, no `workspace_id` in the body), View Only gets 403 "Access denied". Setup's key admin check uses it.
- **Sealed delivery works end to end.** A key made for a directory-synced person, its value sealed into the description (151 characters), opened by the user portal for that person: the value answers 200 at the gateway's `/models`, a made-up key 401. After a rotate the new value also answers 200, and a second rotate within 30 minutes is refused. The test key was revoked.
- **The key admin can make a service key (2026-12-10).** `POST /api-keys/service?workspace_id=<id>` with `{ name, workspace_id, scopes: ["completions.write"], description, defaults: { metadata }, expires_at }` answers 200 with the full value once. A PUT of `description` right after seals it, and the label, `expires_at` and scopes stay. The test key was deleted.

## Directory-provisioned members: email to user ID (verified 2026-12-09)

- **`GET /ai_gw/v2/dp-members?workspace_id=<id>`** answers 200 for View Only Administrator. Each row: `id, email, first_name, last_name, cie_unique_identifier, workspace_role, created_at, last_updated_at`. `id` is the `user_id` a user key needs, and the same ID MCP `user-access` returns for that person (3 of 3 on the test workspace).
- `search` is a case-insensitive substring match; `_` and `%` are literal. Because the row carries the email, an exact match is a plain comparison. `email=`, `user_email=` and `filter=` are ignored.
- Paging: `page_size` (1000 is refused) and `current_page`. Without `workspace_id` the route answers 404. `GET /ai_gw/v2/dp-members/{id}?workspace_id=` returns one row.
- **`GET /ai_gw/admin/v2/dp-members`** lists the whole organisation (optional `workspace_id`); it also answers View Only.
- IAM permissions: `airs_gw.dp_members.list|read` and `airs_gw.organisation_dp_members.list|read`, described as "directory-provisioned members". They looked like directory-sync settings, so an earlier sweep passed over them.
- Rows exist only for people synced from the Cloud Identity Engine into a workspace's mapped groups: 2 of 27 test workspaces had any. An empty list means directory sync is off, or no group is mapped for that workspace. The person added by an email unknown to SCM was a synced directory user.
- `POST /api-keys/user` accepts only this UUID; an email or SCM login answers 403, which reads like a permissions problem.
- Gateway user IDs are random UUID v4, not the Cloud Identity Engine's unique identifier (that is a separate field on the row).
- The portal uses it from 1.2.1 (`lookupUser` in gateway.js): one search for the email, then only a row whose own email equals it, and exactly one ID. Live with View Only: about 0.8 s including the token; a partial or unknown email matches no one.

## Organisation auth settings: JWT signing keys (verified 2026-12-10)

- **`GET /ai_gw/admin/v2/organisations/{org}/auth-settings`** answers Superuser with `data.auth_settings` (`jwks`, `jwks_url`, `jwt_settings` and more) and other organisation settings. It also returns registry credentials and the SCIM token, so the console passes on only the static keys and whether a JWKS URL is set. `{org}` is the workspace detail's `organisation_id`.
- **Only `PUT … /auth-settings` with `{ "settings": { "jwks": { "keys": [...] } } }` changes the static keys.** POST, the whole settings object, `{ "auth_settings": … }`, top-level `jwks`, and `jwks` as a string are all answered 200 `{"success":true,"data":{}}` and change nothing, so a write must be read back. `{ "settings": { "jwks": null } }` clears them.
- `settings.jwks_url` is checked against the organisation's allowed hosts (400 "Invalid or unsafe custom host"). `settings.jwt_settings` is validated strictly. `PUT /admin/v2/organisations/{org}` refuses any `auth_settings` (400 AB01).
- **A key added to the static keys can take a while to reach the hosted gateway.** In one run (`dev/e2e-jwt.js` with `OUTSIDE=1`), tokens signed with a newly added key were refused with 401 "No matching key found for kid" for the whole run; in the next, the same key was taken at once. The script now gets a new token every 15 s until it is taken. Reading auth-settings back shows the key at once either way. View Only reads auth-settings too, so the console checks with its own account whether AI Gateway takes a provider's tokens already (verified 2026-12-10).
- **AI Gateway checks a token against the static keys and the JWKS URL both.** A token signed with a static key answered 200 while the JWKS URL pointed elsewhere. A Strata Cloud Manager service-account token is not signed by either (401 "No matching key found for kid").
- What the hosted gateway checks: an RS256 signature by a known `kid`, `exp` (401 "Token has expired"), `organisation_id`, and `scope` or `scopes` holding `completions.write` (403 "No valid scopes", a space-separated string or a list). It does not check `iss` or `aud`.
- Workspace: a `workspace_slug` claim lets the token into that workspace with no membership check. Without one, `email_id` must be a member: the header `x-portkey-workspace` (slug or ID) picks among their workspaces (403 for one they are not in), and without it the gateway picks one of theirs. Other header names are ignored. No workspace for a non-member: 403 "No workspace could be resolved".
- With a real provider (Keycloak, `dev/e2e-jwt.js`): an access token with `scope` as one space-separated string, `organisation_id` from a hardcoded claim and `email_id` from the email address is taken for chat completions. A token whose signature is changed: 401 "JWT verification failed: signature verification failed".
- Logs: a JWT call has `api_key_id` all zeros, `_user` at the top level set to the part of `email_id` before the @ (not `sub`), and metadata (as two arrays, `metadataKey` and `metadataValue`) with `auth_type: JWT`, `organisation_id` and `workspace_slug`.

## Gateway deployments (verified 2026-12-10)

- **`GET /ai_gw/admin/v2/deployments`** lists the organisation's gateway deployments for Superuser: `name, type, status, is_default, connection_status`, and more.
- **`POST /ai_gw/admin/v2/deployments`** with `{ name, slug, type: "non_production", organisation_id, is_default: false, auth_settings: { workspaces_allowed: [<slug>] } }` answers 200 with `id`, `client_auth`, registry `credentials` and `registry_properties.registry_url`. These are what a self-hosted gateway runs with.
- `GET /deployments/{id}` returns the deployment with `last_synced_at`. `GET /deployments/{id}/ping` answers 400 "Gateway base URL not configured" until `auth_settings.gateway_base_url` is set.
- A self-hosted gateway on that deployment's credentials syncs with the organisation every minute and takes the same tokens: it checks the signature against the organisation's keys (a changed signature: 401 "JWT verification failed"). With JWT just-in-time user access on, a token for someone in no workspace is taken as a workspace the deployment allows, where the hosted gateway answers 403 "No workspace could be resolved".
- Provider credentials are separate: on the self-hosted gateway, Vertex AI calls were refused by Google (401 "invalid authentication credentials") while the hosted gateway's answered.

## Directory sync: what onboarding reads and writes (verified 2026-12-10)

All under `/ai_gw/admin/v2/directory-sync`. The backend is Express: a route that does not exist answers 404 with an HTML page "Cannot <METHOD> <path>", so any other answer means the route is there. IAM lists the writes as `airs_gw.organisations.update` (`POST|PUT|DELETE /directory-sync/**`, `PUT|DELETE /directory-sync`).

| Call | What it does | View Only |
| --- | --- | --- |
| `GET /directory-sync` | `{status, tenant_id, region, domains: [<connected domain>], user_identity_attr, settings}` | yes |
| `GET /directory-sync/status` | `total_mapped_groups`, `total_synced_users`, and per domain `sync_types[]` with `sync_status` (e.g. `delta_sync_success`), last run times and `last_sync_stats` | yes |
| `GET /directory-sync/domains` | every Cloud Identity Engine directory: `{domain, provider, count: {group, user}}`, including one with no users yet | yes |
| `GET /directory-sync/groups` | groups of the connected domain: `{unique_identifier, name, domain}`, paged (`page`, `page_size` 50) | yes |
| **`GET /directory-sync/group-workspace-mappings`** | `{mappings: [{id, group: {id, unique_identifier, name}, workspace: {id, name}, status, created_at}]}`. `workspace_id=` is ignored. | **yes** |
| **`POST /directory-sync/group-workspace-mappings`** | `{group_unique_identifier, workspace_id}` → `{id, group, workspace_id}` | 403 |
| **`DELETE /directory-sync/group-workspace-mappings/{id}`** | → `{status: "archived", group, workspace_id, workspace_name, users_removed}`; an unknown ID: 404 "Mapping not found" | 403 |
| **`POST /directory-sync/force-sync`** | `{}` → `{"message": "Full sync enqueued", job_id}` | 403 |
| `PUT /directory-sync` | partial update: `{user_identity_attr}` alone answers 200 and keeps everything else; unknown keys are ignored. `{domains: [<domain>], user_identity_attr}` connects a directory. | 403 |
| `DELETE /directory-sync` | → `{"message": "Directory sync disabled and data archived", domain, groups_archived, users_removed}`. Every mapping and synced person goes. | 403 |

- **The gateway does not check the group.** A mapping with an all-zero `group_unique_identifier` was accepted for a real workspace (and then deleted). A missing workspace answers 404 "Workspace not found"; a group already mapped answers 409 "This group is already mapped to another workspace". A workspace with a mapping took a second one. So the console checks the group against `/groups` and the workspace against existing mappings itself.
- **Disconnected**, `GET /directory-sync` answers `status: "not_configured"` with `domains: []`, and `/status` has totals of 0 and `sync_types: []`. `PUT {}` alone makes the status "active" with no domains, so the console reads `domains`, not `status`.
- **Connecting the same directory again brings everyone back.** After a disconnect, connecting the same directory, mapping the same groups and a forced sync brought the members back in about 15 seconds, with the same dp-member IDs. The console's live run (`dev/e2e-onboard.js`): connect in 6 seconds with its checks, then mapping two groups and a full sync in 11.
- `PUT /directory-sync` validation: `user_identity_attr must be "User Principal Name" or "Mail"`, `domains must be an array`, `settings must be an object`.
- Names that do not exist (Cannot POST/PUT): `sync`, `full-sync`, `resync`, `mappings`, `group-mappings`, `groups/{id}`, `connect`, `disconnect`, `settings`, `auth-profile(s)`, `workspaces`, and 70 more.
- With `?workspace_id=` on `/groups` or `/status` the answer is 403 "You do not have enough permissions" for every role: the query is checked before routing, so it says nothing about a route.

## Cloud Identity Engine directory (verified 2026-12-10)

Host `https://api.sase.paloaltonetworks.com`, base `/cie/directory-sync/v1`. Hapi with Joi: a bad body answers 400 naming one field at a time (`validation.keys`). **Unknown keys are accepted**, so an extra key does not stop a create.

| Call | Body or query | Result |
| --- | --- | --- |
| `GET /domains` | | `{success, result: [{directoryId, domain, provider, status: {description, resource, warning[]}, sync_state, count, …}]}`. View Only reads it. |
| `POST /cie-directory` | `{name}` | 200 `{directoryId, tenantId, group: {displayName: "Everyone", id}}`. The new directory appears in `/domains` at once. |
| `POST /cie-directory/users` | `{directoryId, users: [{firstName, email, password, lastName?}]}` | 200 SCIM BulkResponse: a POST per user and a PATCH adding them to "Everyone". `groups` on a user is ignored. |
| `GET /cie-directory/users` | `?directoryId=&startIndex=&count=` | SCIM ListResponse (25 a page unless `count`; `startIndex` from 1; `page`, `pageSize`, `offset` and `limit` are ignored). Users carry `groups[]` with `value` and `display`, and a `password` field: the console's client drops it. The localdirectory extension has `forcePasswordChangeOnNextLogin: true`. |
| `DELETE /cie-directory/users` | `{directoryId, users: [{id, email}]}` | 200 SCIM BulkResponse. **Each person is an object with `id` and `email`**: a bare ID is 400 `"users[0]" must be of type object`, and `{id}` alone is 400 `"users[0].email" is required` (verified 2026-12-10; 1.13.0 sent bare IDs). |
| `POST /cie-directory/groups` | `{directoryId, displayName}` | 201 SCIM Group. **`displayName` must match `/^[a-zA-Z0-9]+$/`**. `members` is ignored. |
| `GET /cie-directory/groupId` | `?directoryId=&groupName=` | SCIM ListResponse of matching groups (`id`, `displayName`); `groupName` is required. |
| `PATCH /cie-directory/groups/{id}` | `{directoryId, operations: [{op: "add" or "remove", path: "members", value: [{value: <userId>}]}]}` | 204. Group membership is set only this way. An unknown group: 404 (a foreign-key error). |
| `DELETE /cie-directory/groups/{id}` | `{directoryId}` | 204, also for an unknown ID |

- **There is no API to delete a directory** (`DELETE /cie-directory` and `/cie-directory/{id}`: AUTHZ_DENIED) **or to start its first full sync.** A new directory stays at `status.description: "waiting_initial_sync"` with the warning "The initial full sync not completed" (action: "invoke full sync from the Actions dropdown", attention: customer, severity: blocker), and AI Gateway lists it with 0 users and 0 groups. Every sync-like route under `/cie/directory-sync/v1` tried is AUTHZ_DENIED, and no IAM permission lists one. Someone has to click **Full Sync** once in Cloud Identity Engine.
- A directory that has had its full sync shows `status.description: "cache_applied"` with per-resource timestamps (`status.resource.{user,group}.ts`, in seconds).
- **Changes to a CIE Directory reach its cache only with a full sync.** A person added over SCIM to a mapped, `cache_applied` directory was not in its cache (user count and timestamps unchanged) after 50 minutes, through several of AI Gateway's own syncs. So the console writes the demo people and groups first, asks for one Full Sync, and waits for a cache timestamp newer than its last write.
- The console's live run (`dev/e2e-demo-tenant.js`, part 1): made `ai-user-portal-demo`, wrote 4 people and 2 groups with their members, and a second write changed nothing.

## IAM: the portal's View Only account (verified 2026-12-10)

Host `https://api.sase.paloaltonetworks.com`.

- `POST /iam/v1/service_accounts` `{name, description}` → 201 `{id, name, tsg_id, description, client_id, client_secret, type}`. The secret is returned only here.
- `POST /iam/v1/access_policies` `{principal: <client_id>, resource: "prn:<tsg>::::", role: "view_only_admin"}` → 201. The View Only Administrator role's name is `view_only_admin`.
- The new account's token worked 7 seconds after it was made: it listed every workspace, read the directory-sync mappings, and was refused a key create (403).
- `DELETE /iam/v1/service_accounts/{id}` → 200, and its access policies go with it.
- Through the console (`dev/e2e-account.js`, 1.15.0): a Superuser in the first step made `ai-user-portal-<6 hex>`, granted it `view_only_admin` only, and the account listed all 28 workspaces 7 to 12 seconds after it was made. It was refused a key create, and checking again kept it.

## Workspaces and scopes (verified 2026-12-10)

- `GET /iam/v1/scopes` → `{count, items: [{id: "<name>:<tsg>", name, description, resources, tsg_id}]}`, every scope in the tenant on one page.
- **A workspace needs a scope first.** `POST /iam/v1/scopes` `{name, description}` → 201 `{id: "<name>:<tsg>", name, resources: []}`; the name takes only letters, digits and underscores. `DELETE /iam/v1/scopes/{name}` (the name, not the ID) deletes it, even with a workspace on it.
- `POST /airs/workspace/v1/workspaces` `{name, description, scope_name}` → 201. An unknown scope: 400 "scope_name does not exist in this tenant"; one workspace per scope (409). AI Gateway saw the new workspace 2 seconds later. On a live tenant (2026-12-11) a mapping made right after the create answered 404 "Workspace not found", so setup retries that answer for up to a minute.
- **There is no API to delete a workspace.** The Workspace Service answers 405 to DELETE, and `DELETE /ai_gw/admin/v2/workspaces/{id}` answers 403 "Workspaces are managed in Strata Cloud Manager". A `status` in a PUT is ignored. So the console reuses workspaces by name and never promises to remove them.

## Gateway URL (verified 2026-12-10)

- `GET /ai_gw/admin/v2/organisations/{org}/info` (View Only) has `settings.dashboard_gateway_url` and `settings.dashboard_mcp_gateway_url`, but they name an upstream host, not the URL customers call. The console keeps asking for the gateway URL and checks it (`/v1/models` answers 401 without a key).
- The same `settings` has the organisation's user key defaults: `user_api_key_ttl`, `user_api_key_max_ttl`, `user_api_key_rotation_period`, `user_api_key_auto_create`, `default_workspace_user_api_key_auto_create`, `user_key_metadata`.
