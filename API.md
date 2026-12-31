# CrowdSec Web UI API

All HTTP API routes return JSON unless a route explicitly redirects for OIDC login/callback. Routes are served below `/api`, or below the configured `server.basePath` when set. `GET /api/health` and `GET /api/health/lapi` are always registered at the root path and below the configured base path.

API request bodies are limited to 1 MiB. Browser requests using state-changing methods must be same-origin; non-browser clients that do not send `Origin` or `Sec-Fetch-Site` remain supported. API responses are marked `private, no-store`.

The browser UI authenticates with the HTTP-only `crowdsec_web_ui_session` cookie. There is no bearer-token API in this codebase. Authentication is enabled for new installs by default; migrated databases from older unauthenticated versions retain their prior state until `auth.enabled` is explicitly configured. When auth is enabled, protected API routes return `401` without a valid session.

Responses to a valid session state its current role (`admin`, `operator`, or `read-only`) in the `X-Session-Role` header, also when the request is denied with `403`. A role can change while the session stays valid; the browser UI loads its sign-in state again when the header differs from the role it knows.

Protected application routes also ensure the backend can authenticate to CrowdSec LAPI. If LAPI login fails, they return `502`.

`ui.readOnly: true` or a read-only user role blocks enforcement and management writes. The operator role may delete single decisions (`DELETE /api/decisions/:id` and `DELETE /api/instances/:instanceId/decisions/:id`) and is otherwise blocked like a read-only user. `/api/config` reports the session's access in `permissions` (`mode`, `can_manage_enforcement`, `can_delete_decision`, `can_manage_settings`). Blocked requests return:

```json
{ "error": "Read-only mode is enabled", "code": "READ_ONLY" }
```

Read-only mode still allows user preferences and notification read-state writes.

### Instance scope

With several CrowdSec instances, an operator or read-only account can be limited to some of them (`instanceScope` in the user API below). Administrators always see every instance. For a limited session:

- `/api/config` and `/api/instances` list only its instances, and their status, sync and metrics fields cover only those.
- List, facet, session, statistics, dashboard, map, allowlist, metrics, and manual-lookup routes return only rows of its instances, including for `instance=all`.
- A request naming another instance, by query parameter or in the path, returns `404` with the same body as an unknown instance (`400` `Unknown instance` for `/api/statistics`).
- The public `/api/health/lapi` is not scoped: it lists every configured instance, with its ID, name, and connection status, to any caller.
- `/api/notifications` lists only notifications about its instances (`metadata.instance_id`, or `metadata.instance_ids` when all of them are its own); notifications without an instance are left out. Marking others as read returns `404`, and `bulk-read` skips them. `/api/notifications/settings` returns no channels, rules, or turned-off types.
- The cache-update WebSocket sends only updates that concern its instances, with `instance_ids` reduced to them. The scope is read when the socket connects.

An account whose scope names only instances that are no longer configured receives `403` from every protected API, and `/api/auth/status` reports `noInstanceAccess: true`:

```json
{ "error": "No CrowdSec instance is assigned to this account", "code": "NO_INSTANCE_ACCESS" }
```

## Common Behavior

### Pagination

Alert and decision list pagination uses `page` and `page_size` and is enabled only when `page` is present. Notification lists are always paginated and default to the first page.

- `page` defaults to `1` and is clamped to at least `1`.
- `page_size` defaults to `50` and is clamped from `10` to `200`.
- For high-volume alert and decision lists, `selectable_ids` contains IDs for the returned page only. Use additional pages to expand the loaded selection set.
- With multiple instances, responses also include `selectable_refs` entries containing both `instance_id` and the upstream record `id`.
- Paginated responses use:

```json
{
  "data": [],
  "pagination": {
    "page": 1,
    "page_size": 50,
    "total": 0,
    "total_pages": 0,
    "unfiltered_total": 0
  },
  "selectable_ids": [],
  "selectable_refs": []
}
```

`selectable_refs` is omitted for single-instance deployments.

### Search and Filters

`GET /api/alerts` and `GET /api/decisions` support a structured `q` search when paginated. Search supports free text, quoted phrases, `AND`, `OR`, `NOT`, `-`, grouping, field matching with `:`, exact matching with `=`, inequality with `<>`, and date comparisons with `<`, `<=`, `>`, `>=`.

`:` performs a case-insensitive contains match and `=` matches the complete normalized field value. The browser's Quick Filters use exact `=` predicates for selected facet values, so a selection such as `target=tausend.me` does not also match `bw.tausend.me`. Multiple selected values are joined with `OR`; exclusions use `<>`.

Alert search fields: `id`, `instance`, `scenario`, `kind`, `message`, `ip`/`source`, `country`, `region`, `city`, `as`, `target`, `date`/`created`/`created_at`/`time`, `sim`/`simulation`, `machine`, `origin`, `decision`/`decisions`.

Use a quoted empty value to match an empty field, such as `origin:""`. Use `origin<>""` or `-origin:""` to require a non-empty value.

Decision search fields: `id`, `instance`, `alert`/`alert_id`, `scenario`/`reason`, `kind`, `message`, `ip`/`value`, `country`, `region`, `city`, `as`, `target`, `date`/`created`/`created_at`/`time`, `action`, `type`, `status`, `duplicate`, `sim`/`simulation`, `machine`, `origin`. Decision `kind` and `message` are inherited from the linked alert. Decision free text also matches the linked alert's message.

Date range filters use `dateStart` and `dateEnd`. A day (`YYYY-MM-DD`) or hour (`YYYY-MM-DDTHH`) includes the entire final day or hour. A timestamp with minutes or seconds sets an exact, inclusive boundary. For example, `dateEnd=2026-12-21T22:00` includes 22:00:00.000 and excludes later events. Local times use the configured server timezone, then `browser_tz` (IANA timezone) or `tz_offset` (minutes). Timestamps with `Z` or an explicit offset identify absolute instants.

### Multiple Instances

- `instance=<instance-id>` selects one instance for paginated Alerts, Decisions, and Dashboard requests. `instance=all`, the default, selects the Combined scope.
- Single-record routes without an instance are available only when one instance is configured. Multi-instance deployments use the instance-qualified routes below.
- Bulk deletion uses `refs: [{ "instance_id": "primary", "id": 42 }]`. Plain `ids` requests are rejected when multiple instances are configured.
- Decision creation and cleanup accept `scope: "all"` or `scope: "instance"`. The latter also requires `instance_id`; omitting `scope` targets the primary instance.
- Multi-instance writes return per-instance `results`, `succeeded`, and `failed`. Partial success returns HTTP `207`.

### Saved and Recent Search Filters

Saved and recent filter queries are stored in SQLite for the current session user. When authentication is disabled, all clients share one installation-wide list. Read-only users may manage their own filters. Queries are validated against the alert or decision search syntax before storage; each page only applies queries compatible with its search.

| Method | Endpoint | Description |
| --- | --- | --- |
| GET | `/api/search-filters` | Return `{ saved, recent, shared }` for the current owner. |
| POST | `/api/search-filters/saved` | Create a named filter with `{ "name": string, "query": string }`; returns the entry. Names are unique per owner (case-insensitive). |
| PATCH | `/api/search-filters/saved/:id` | Rename an owned filter with `{ "name": string }`. |
| DELETE | `/api/search-filters/saved/:id` | Delete an owned filter. |
| POST | `/api/search-filters/recent` | Record a used query with `{ "query": string }`; returns the latest five distinct queries. |
| DELETE | `/api/search-filters/recent` | Clear the current owner's recent queries. |

Names are limited to 80 characters, queries to 4096 characters, and named filters to 100 per owner. Invalid input returns `400`, duplicate names or a full named list return `409`, and missing or unowned IDs return `404`.

## Health

| Method | Endpoint | Description |
| --- | --- | --- |
| GET | `/api/health` | Public liveness check. Always returns `200` with `{ "status": "ok", "lapi": { "status": "healthy" \| "partial" \| "offline", "connected": boolean } }`. `connected` is `true` only when every configured LAPI instance is connected. |
| GET | `/api/health/lapi` | Public LAPI readiness check. Returns `200` when every instance is connected and `503` otherwise, with `{ "status", "connected", "instances": [{ "id", "name", "connected", "last_check", "offline_since", "sync_state", "synced_through" }] }`. `sync_state` is the result of the instance's latest cache sync (`idle` before the first one, `syncing`, `complete`, `partial`, or `failed`), and `synced_through` is the end of the latest LAPI window committed to the cache, or `null`. Neither affects the status code. Optional `instance=<id>` checks one instance; an unknown ID returns `404`. |

Both health routes read the connection state the server already tracks from LAPI login, machine heartbeats, and synchronization; they never contact LAPI themselves and do not count as user activity for idle mode. LAPI error messages are not included. Instances report as not connected until their first successful check.

## Auth

These routes are mounted below `/api/auth`. Auth setup/login routes are available without a session so onboarding and login can work.

| Method | Endpoint | Description |
| --- | --- | --- |
| GET | `/api/auth/status` | Auth state, setup status, current user/session state, OIDC availability, passkey availability, and password-login state. `oidcAutoLogin` is `true` when the login page should redirect straight to the identity provider. `preferences` holds the `language` and `theme` the signed-in user saved. |
| POST | `/api/auth/setup` | Create the first admin user and start a session. Requires `username` and `password`; only works before any auth user exists. |
| POST | `/api/auth/login` | Password login with `username` and `password`. Accounts with TOTP enabled also require `totpCode`; missing or invalid codes return `requiresTotp: true`. |
| POST | `/api/auth/logout` | Clear the session cookie. SSO sessions may return a provider `redirectUrl` for RP-initiated logout. |
| GET | `/api/auth/me` | Current authenticated session user. |
| GET | `/api/auth/settings` | Auth settings visible to the current user. Non-admin sessions only receive their own `hasPassword`, `passkeysAvailable`, `totpEnabled`, and `authMethod`; administrators also receive the OIDC settings metadata and password-login state. `passwordLoginManaged` is `true` when `auth.passwordLogin.enabled` is set; `passwordLoginFallback` is `true` when the configuration disables password login but it stays enabled because neither OIDC nor an administrator passkey is configured. `oidcAutoLogin` is the saved auto-login setting; `oidcAutoLoginActive` is `false` while it lacks a configured OIDC provider or disabled password login. `managedSettings` maps each field that the application config locks, such as `oidcClientId` or `disablePasswordLogin`, to `{ path, env? }`: its config path and, when a `CONFIG_*` variable sets it, that variable's name. |
| PUT | `/api/auth/settings` | Admin-only auth settings update. Can disable password login and configure OIDC issuer, client ID, client secret, scopes, groups claim, admin groups, operator groups (`oidcOperatorGroups`), read-only groups, unmatched-user policy, whether logout also ends the identity provider session, back-channel logout, OIDC auto-login, and linking by username (`oidcAutoLinkUsername`). Returns `409` with `code: "MANAGED_BY_CONFIG"` when the body changes password login or an OIDC field that the application config sets. |
| POST | `/api/auth/change-password` | Change the current user's password. The user must be logged in with password auth. The new password must differ from the current one. Clears a pending password change. |
| GET | `/api/auth/users` | Admin-only list of users with `id`, `username`, `role`, `source` (`local` or `oidc`), `disabled`, `passwordChangeRequired`, `totpEnabled`, `passkeyCount`, `oidcLink` (the linked SSO identity and its role, which is `null` after the provider denied it, or `null`), `createdAt`, `lastLoginAt` and `lastLoginMethod` (`password`, `passkey`, or `oidc`; both `null` until a sign-in is recorded), and `current` (the signed-in user), and `instanceScope` (the instance IDs a local account is limited to, or `null` for every instance). |
| POST | `/api/auth/users` | Admin-only. Create a local user with `username`, `password`, `role` (`admin`, `operator`, or `read-only`), optional `requirePasswordChange` (default `true`), and optional `instanceScope` (a list of configured instance IDs, or `null` for every instance; the default). Returns `201`, or `409` when the username exists. |
| PATCH | `/api/auth/users/:id` | Admin-only. Change a local user's `role`, `disabled` state, and/or `instanceScope` (a list of configured instance IDs, or `null` for every instance). Disabling ends the user's sessions. A new scope applies from the user's next request. `instanceScope` returns `400` for an unknown instance or an empty list. A list stays a limit even when it names every configured instance; only `null` gives the account instances added later and the notifications and settings reserved for unlimited accounts. |
| POST | `/api/auth/users/:id/password` | Admin-only. Set a local user's password with `password` and optional `requirePasswordChange` (default `true`). Ends the user's sessions. |
| POST | `/api/auth/users/:id/reset-mfa` | Admin-only. Remove a local user's TOTP enrollment and passkeys and end their sessions. |
| POST | `/api/auth/users/:id/unlink-oidc` | Admin-only. Remove the user's linked SSO identity and end their sessions. Returns `400` for your own account and when this would remove the last administrator access. |
| POST | `/api/auth/users/:id/telegram-disconnect` | Admin-only. Disconnect the user's Telegram account. |
| DELETE | `/api/auth/users/:id` | Admin-only. Delete a local or OIDC user with their passkeys and saved search filters. |
| POST | `/api/auth/totp/setup` | Start TOTP enrollment for the current password-authenticated user. Returns a base32 secret and `otpauth://` URI for QR setup. |
| POST | `/api/auth/totp/enable` | Complete TOTP enrollment with `{ "code": "123456" }`. |
| DELETE | `/api/auth/totp` | Disable Settings-enrolled TOTP for the current password-authenticated user with `{ "currentPassword": "..." }`. TOTP supplied through `auth.totpSeed` remains deployment-managed and cannot be disabled through the API. |
| GET | `/api/auth/passkeys` | List passkeys for the current user. |
| PATCH | `/api/auth/passkeys/:id` | Rename a passkey with `{ "name": "..." }`. |
| DELETE | `/api/auth/passkeys/:id` | Delete one of the current user's passkeys. |
| POST | `/api/auth/webauthn/register/options` | Start passkey registration for the current password-backed user. OIDC-only accounts receive `403`. |
| POST | `/api/auth/webauthn/register/verify` | Complete passkey registration. Optional `name` is stored as the passkey label. OIDC-only accounts receive `403`. |
| POST | `/api/auth/webauthn/login/options` | Start passkey login. Optional `username` narrows allowed credentials. |
| POST | `/api/auth/webauthn/login/verify` | Complete passkey login and start a session. |
| GET | `/api/auth/oidc/login` | Redirect to the configured OIDC provider. |
| GET | `/api/auth/oidc/callback` | OIDC callback handler; creates or updates the OIDC user session and redirects to the UI. For a link started with `/api/auth/oidc/link/start` it holds the identity without changing anything and redirects to `/settings?oidcLink=<outcome>`. |
| GET | `/api/auth/oidc/link` | SSO link state of the current account: `available`, `canManage`, `username`, `totpEnabled`, `passwordLoginDisabled`, `link` (with `role`, `null` after the provider denied the identity, and `provider`: `current`, `changed`, or `unavailable`, from a discovery check with a 5-second timeout whose result is reused for 30 seconds), and `pending` (an identity waiting for confirmation, with the `id` to confirm it by). |
| POST | `/api/auth/oidc/link/start` | Start linking an SSO identity from a password or passkey session. Returns the provider `redirectUrl`, or `502` when the provider cannot be reached. |
| POST | `/api/auth/oidc/link/confirm` | Link the waiting identity after verifying `password` and, if enabled, `totpCode`. `confirmationId` must be the `pending.id` that was shown; otherwise, such as after a newer attempt in another tab, it returns `409` with `code: "OIDC_LINK_CHANGED"` and links nothing. Merges a separate SSO account of the identity. Password or passkey session only. |
| DELETE | `/api/auth/oidc/link` | Unlink the SSO identity after verifying `password` and, if enabled, `totpCode`. Password or passkey session only. |
| POST | `/api/auth/oidc/backchannel-logout` | OpenID Connect Back-Channel Logout endpoint for the identity provider. Accepts a form-encoded `logout_token`, ends the matching dashboard sessions (`sid` takes precedence over `sub`; with both, the user's sessions without a stored `sid` end too), and returns `200`. Duplicate issuer/`jti` notifications return `200` without repeating revocation; invalid tokens, or requests while `auth.oidc.backchannelLogout` is off (the default), return `400` with `error: "invalid_request"`. |

User management rejects changes to the signed-in user's own account and to OIDC users other than deletion with `400`, changes that would leave no active administrator with `400`, non-admin sessions with `403`, and writes in `ui.readOnly` mode with `403` and `code: "READ_ONLY"`. While a password session has a pending password change, `/api/auth/status` returns `passwordChangeRequired: true` and other protected APIs return `403` with `code: "PASSWORD_CHANGE_REQUIRED"` until `/api/auth/change-password` succeeds. An SSO session on an account with a linked identity uses the SSO role, reports `linkedSso: true` in `user`, and receives `403` from the password, TOTP, passkey, and SSO link management routes.

## Configuration

| Method | Endpoint | Description |
| --- | --- | --- |
| GET | `/api/config` | Runtime UI config, how far back the history goes (`lookback_period`, `lookback_hours` and `lookback_days`: the longest lookback of the instances the account can see; `lookback_hours` of each instance), LAPI status, sync status, simulation setting, time settings, manual refresh and IP Inspector availability, metrics availability, metrics sidebar preference, permissions, each instance's effective manual decision scenarios (`manual_decision_scenarios`), alert deletions its LAPI refuses (`blocked_alert_deletions` with `queued`, `reason` and `last_requested_at`, the time of the newest waiting deletion; only for users who can delete alerts), the configured and Settings-managed scenario lists (`manual_decision_scenario_settings`), the duration the Add Decision form starts with (`manual_decision_default_duration`), and the settings that the application config locks (`managed_settings`, mapping `refresh_interval`, `manual_refresh_enabled`, `ip_inspector_enabled` and `manual_decision_default_duration` to `{ path, env? }` like `/api/auth/settings`). |
| GET | `/api/instances` | Configured instance identities, LAPI and synchronization status, metrics endpoint identities, per-instance overrides, effective manual decision scenarios (`manual_decision_scenarios`), and aggregate availability. |
| PUT | `/api/config/metrics-sidebar` | Save the metrics sidebar preference. Body: `{ "visible": true }`. With dashboard authentication it is saved for the signed-in user; otherwise for the instance. |
| PUT | `/api/config/allowlists-sidebar` | Save the allowlists sidebar preference. Body: `{ "visible": true }`. With dashboard authentication it is saved for the signed-in user; otherwise for the instance. Editable in read-only mode. |
| PUT | `/api/config/statistics-sidebar` | Save the statistics sidebar preference. Body: `{ "visible": true }`. With dashboard authentication it is saved for the signed-in user; otherwise for the instance. Editable in read-only mode. |
| PUT | `/api/config/refresh-interval` | Update the refresh interval of all instances without their own `sync.refreshInterval`. Body: `{ "interval": "manual" \| "0" \| "5s" \| "30s" \| "1m" \| "5m" }`. Blocked in read-only mode. Returns `409` with `code: "MANAGED_BY_CONFIG"` when `crowdsec.sync.refreshInterval` is set. |
| PUT | `/api/config/manual-refresh` | Enable or disable manual cache refreshes. Body: `{ "enabled": true }`. Blocked in read-only mode. Returns `409` with `code: "MANAGED_BY_CONFIG"` when `crowdsec.sync.manualRefreshEnabled` is set. |
| PUT | `/api/config/ip-inspector` | Enable or disable the IP Inspector. Body: `{ "enabled": true }`. Blocked in read-only mode. Returns `409` with `code: "MANAGED_BY_CONFIG"` when `ui.ipInspectorEnabled` is set. |
| PUT | `/api/config/manual-decision-scenarios` | Replace the scenarios added in Settings. Body: `{ "scenarios": ["custom/scanner"] }`. Entries must look like `author/name`; `manual/web-ui` and configured scenarios are ignored; at most 100. They are offered for every instance on top of the configured list. Blocked in read-only mode. |
| PUT | `/api/config/manual-decision-default-duration` | Set the duration the Add Decision form starts with and that `POST /api/decisions` uses when the body has none. Body: `{ "duration": "24h" }`: a whole number above 0 followed by `s`, `m`, `h`, or `d`. Blocked in read-only mode. Returns `409` with `code: "MANAGED_BY_CONFIG"` when `crowdsec.manualDecisions.defaultDuration` is set. |
| PUT | `/api/config/language` | Save language preference. Body: `{ "language": "browser" }` or a supported locale code. With dashboard authentication it is saved for the signed-in user; administrators (and deployments without authentication) also set the instance language used for notification texts. |

## Branding

| Method | Endpoint | Description |
| --- | --- | --- |
| GET | `/api/branding` | Unauthenticated branding: `{ "appName", "defaultAppName", "logoUrl", "logoDarkUrl", "theme", "font" }`. `logoUrl` is `null` when the default logo is used; `logoDarkUrl` is `null` when no dark mode logo is set. |
| GET | `/api/branding/logo` | Unauthenticated custom logo image; `404` when none is configured. Versioned URLs (`?v=`) are cached as immutable. |
| GET | `/api/branding/logo/dark` | Unauthenticated dark mode logo image; `404` when none is configured. Versioned URLs (`?v=`) are cached as immutable. |
| PUT | `/api/branding` | Set the application name. Body: `{ "appName": "Acme SOC" }`. An empty name restores the default. Blocked in read-only mode. |
| PUT | `/api/branding/logo` | Upload a custom logo. Body: `{ "dataUrl": "data:image/png;base64,..." }`. Blocked in read-only mode. |
| DELETE | `/api/branding/logo` | Restore the default logo. Blocked in read-only mode. |
| PUT | `/api/branding/logo/dark` | Upload a logo used while the dark theme is active. Body: `{ "dataUrl": "data:image/png;base64,..." }`. Blocked in read-only mode. |
| DELETE | `/api/branding/logo/dark` | Remove the dark mode logo so the main logo is used in both themes. Blocked in read-only mode. |
| PUT | `/api/branding/theme` | Set the colors. Body: `{ "theme": { "light": { "accent": "#e11d48", "neutral": "slate", "sidebar": "light" }, "dark": { "accent": null, "neutral": null, "sidebar": null } } }`. Blocked in read-only mode. |
| PUT | `/api/branding/font` | Set the interface font for everyone. Body: `{ "font": "inter" }`. Blocked in read-only mode. |

Names are limited to 60 characters. Logos may be PNG, JPEG, GIF, WebP, or SVG images up to 512 KB; the image type is detected from the file content, and SVG logos are served with a sandboxed Content Security Policy.

Theme colors: `accent` is a `#rrggbb` (or `#rgb`) color from which the full accent palette is generated, and `neutral` is one of `gray`, `slate`, `zinc`, `neutral`, or `stone`. `null` uses the default; in `dark`, `null` uses the `light` setting instead. `sidebar` is `light` or a `#rrggbb` (or `#rgb`) background color; `null` keeps the default dark sidebar in either mode. Sending all values as `null` restores the default colors.

Fonts: `system` (default), `auto` (matches each user's interface language), `inter`, `ibm-plex-sans`, `ibm-plex-sans-kr`, `ibm-plex-sans-jp`, `ibm-plex-sans-arabic`, `ibm-plex-sans-devanagari`, `noto-sans-sc`, or `noto-sans-tc`.

## External Links

Links configured under **Settings → Links** that open alerts, decisions, and single values in other tools. See [External links](CONFIGURATION.md#external-links) for the places and placeholders.

| Method | Endpoint | Description |
| --- | --- | --- |
| GET | `/api/external-links` | Return `{ links }` in their configured order. Every signed-in user can read them; disabled links are only returned to users who can manage settings. Users limited to some instances only receive links for those instances, and `instance_ids` lists only those instances. |
| POST | `/api/external-links` | Create a link. Body: `{ "name": "Grafana", "url": "https://grafana.example.com/d/crowdsec?var-ip={{ip}}&from={{from_ms}}&to={{to_ms}}", "description": null, "places": ["alerts", "decisions"], "time_padding_minutes": 15, "instance_ids": null }`. `description`, `places` (any of `alerts`, `decisions`, `ip_inspector`, `source`, `location`, `as`, and `scenario`; default `alerts` and `decisions`), `time_padding_minutes` (default `15`), and `instance_ids` (`null` for every instance) are optional. Returns `201` with the link, which starts enabled. At most 50 links besides the default ones. Blocked in read-only mode. |
| PUT | `/api/external-links/:id` | Replace a link, keeping whether it is enabled. Same body as `POST`. Blocked in read-only mode. |
| PUT | `/api/external-links/:id/enabled` | Enable or disable a link. Body: `{ "enabled": false }`. Returns the link. Blocked in read-only mode. |
| DELETE | `/api/external-links/:id` | Delete a link. The default links, whose IDs start with `default-`, return `400`; disable them instead. Blocked in read-only mode. |
| PUT | `/api/external-links/order` | Reorder the links. Body: `{ "ids": ["...", "..."] }` naming every link once; `409` when the list does not match the stored links. Blocked in read-only mode. |

Each link has `id`, `name`, `url`, `description`, `enabled`, `places`, `time_padding_minutes`, `instance_ids`, `created_at`, and `updated_at`. `places` replaces the earlier `applies_to` (`all`, `alerts`, or `decisions`), which is still accepted in requests without `places` but no longer returned. An invalid link returns `400` with `{ "error", "code", "values" }`, where `code` is one of `nameRequired`, `nameTooLong`, `urlRequired`, `urlTooLong`, `schemeRequired`, `schemeNotAllowed`, `unknownPlaceholder`, `invalidUrl`, `descriptionTooLong`, `invalidPlaces`, `invalidTimePadding`, `instancesRequired`, or `unknownInstance`.

## Alerts

| Method | Endpoint | Description |
| --- | --- | --- |
| GET | `/api/alerts` | List synced alerts. Without `page`, returns an array. With `page`, returns a paginated response. |
| GET | `/api/alerts/facets` | Return one bounded quick-filter facet across the complete effective alert result set. |
| GET | `/api/alerts/export` | Download the alerts matching the list filters as CSV or JSON. See [Export](#export). |
| GET | `/api/alerts/sessions` | List alerts grouped into attack sessions, newest activity first. |
| GET | `/api/alerts/:id` | Fetch alert details, including CrowdSec `meta` context entries, from CrowdSec LAPI; hydrate with decisions; and apply simulation visibility. `:id` must be numeric. |
| GET | `/api/instances/:instanceId/alerts/:id` | Fetch an alert from a specific instance. |
| POST | `/api/alerts/bulk-delete` | Immediately hide multiple alerts and durably queue deletion of them and their linked decisions. Body: `{ "ids": [1, "2"] }`. Blocked in read-only mode. |
| DELETE | `/api/alerts/:id` | Immediately hide one alert and durably queue deletion of it and its linked decisions. `:id` must be numeric. Blocked in read-only mode. |
| DELETE | `/api/instances/:instanceId/alerts/:id` | Delete one alert from a specific instance and its local cache. Blocked in read-only mode. |

Supported paginated alert parameters: `instance`, `q`, `ip`, `country`, `scenario`, `as`, `date`, `dateStart`, `dateEnd`, `target`, `simulation`, `include_decisions`, `tz_offset`, `browser_tz`.

Free-text `q` searches include CrowdSec alert context values from `meta` in addition to the standard alert and event metadata fields.

Alert records expose the most frequent event target as `target` and the total number of distinct event targets as `target_count`. Decision list items carry the same values in `detail.target` and `detail.target_count`.

`simulation` accepts `all`, `live`, or `simulated`; unknown values behave like `all`.

Set `include_decisions=false` to omit decision hydration from paginated lists or single-instance alert details. Bulk deletion accepts `ids` in single-instance deployments or instance-qualified `refs` as described above.

`GET /api/alerts/sessions` accepts `page`, `page_size`, and the filters of the paginated alert endpoint. Filters apply first, then matching alerts from one instance, IP or range, and simulation state join a session until more than 30 minutes separate two consecutive alerts. Alerts with any other source stay in sessions of their own. Each row has `key`, `alert_count`, `first_seen`, `last_seen` (when its newest alert started), `ended_at` (when the last of its alerts ended, which an older, longer alert can make later than `last_seen`), `machine` (the machine that raised every alert, or `null` when they differ or none is known), `scenario_groups` (per kind, with up to 25 of the most frequent scenarios), `scenario_count`, `targets` (the three most frequent), `target_count`, `decision_alert_ids` (the newest 500 of its alerts that have decisions, for the `alert_id` decision filter), and `latest`, the session's newest alert with `decision_summary` totals for the session. When a session has more than 2,000 alerts those totals cover its newest 2,000 and `decision_summary_partial` is `true`. `pagination` carries `page`, `page_size`, `has_more`, `total_alerts`, and `unfiltered_total_alerts`; there is deliberately no session total, because counting sessions requires reading every matching alert.

Alert facets require `field=id|instance|scenario|kind|country|region|city|as|ip|target|machine|origin|decision`. The `decision` facet returns `active`, `expired`, and an empty value for alerts without decisions. Facets accept the same filters as the paginated alert endpoint, plus optional case-insensitive `search`, `offset` (clamped to `0–500`), and `limit` (default `10`, maximum `50`). A facet value can include a `label`; the browser displays that label while applying `value` as the exact `=` predicate. Instance and machine facets therefore retain stable IDs while showing configured names or aliases, and `search` matches both values and labels. Multi-origin and multi-target alerts contribute once to each distinct origin or target bucket. The requested field's own predicates are removed so counts remain disjunctive. Facet requests return `400` for unsupported fields and `504` when their isolated five-second query budget is exhausted.

## Decisions

| Method | Endpoint | Description |
| --- | --- | --- |
| GET | `/api/decisions` | List decisions. Without `page`, returns an array. With `page`, returns a paginated response. Active decisions are returned by default. |
| GET | `/api/decisions/export` | Download the decisions matching the list filters as CSV or JSON. See [Export](#export). |
| GET | `/api/decisions/facets` | Return one bounded quick-filter facet across the complete effective decision result set. |
| POST | `/api/decisions` | Add a manual CrowdSec decision through LAPI. Body: `{ "ip": "1.2.3.4", "duration": "4h", "reason": "manual", "type": "ban", "scenario": "manual/web-ui" }`. `duration` defaults to the default duration from Settings (`4h` unless changed); `type` defaults to `ban` and accepts `ban` or `captcha`; `scenario` defaults to `manual/web-ui` and must look like `author/name` (letters, digits, `_`, `.`, `-`; at most 256 characters); `crowdsec.manualDecisions` only limits the Web UI form, not this endpoint; optional `scope` and `instance_id` select targets. Returns `409` when a target instance allowlists the value, unless `bypass_allowlist: true` is sent. When CrowdSec added the decision but the cache could not be refreshed afterwards, the response (or the instance's entry in `results`) is still a success and has the reason in `sync_error`; the decision is listed after the next successful refresh. Blocked in read-only mode. |
| POST | `/api/decisions/bulk-add` | Add the same manual decision for up to 500 IPs or ranges in one LAPI request per target instance. Body: `{ "values": ["1.2.3.4", "198.51.100.0/24"], "duration": "4h" }` plus the optional fields of `POST /api/decisions` except `ip`. Duplicates are ignored. Allowlisted values are skipped instead of refusing the request: the response lists them in `allowlisted` (each with its matching instances) next to `added`, `results` (with `sync_error` as above), `succeeded`, and `failed`; resend them with `bypass_allowlist: true` to add them anyway. Blocked in read-only mode. |
| GET | `/api/ip-inspector` | Inspect a single IPv4 or IPv6 address with `ip=203.0.113.42` and optional `instance=all` or an instance ID. Returns `ip` and an `instances` array with active exact and CIDR matches from the cache, `synced_through`, `incomplete` and a live `allowlist` check per instance. Only trust `allowlisted` when `status` is `available`. Sync filters can exclude external lists. Simulations are flagged separately when enabled. A match does not establish bouncer enforcement. Returns `403` with `code: "IP_INSPECTOR_DISABLED"` when the IP Inspector is disabled. |
| POST | `/api/decisions/manual-lookup` | Find the active manual decisions (origins `cscli`, `cscli-import`, and `console`; this Web UI adds decisions as `cscli`) for up to 500 IPs or ranges. Body: `{ "values": ["1.2.3.4"] }`. Returns `{ "decisions": [{ "value": "1.2.3.4", "instance_id": "default", "stop_at": "..." }] }` with one entry per value and instance and the latest expiry. Values match exactly; a range decision does not cover the IPs inside it. Simulated decisions are ignored. The Statistics page uses it to mark values that already received a decision. |
| POST | `/api/decisions/bulk-delete` | Delete multiple decisions by numeric ID. Body: `{ "ids": [10, "11"] }`. Blocked in read-only mode. |
| DELETE | `/api/decisions/:id` | Delete one decision from CrowdSec LAPI and local cache. `:id` must be numeric. Allowed for administrators and operators; blocked in read-only mode. |
| DELETE | `/api/instances/:instanceId/decisions/:id` | Delete one decision from a specific instance and its local cache. Allowed for administrators and operators; blocked in read-only mode. |

Supported decision query parameters: `instance`, `include_expired`, `expires_within`, `page`, `page_size`, `q`, `alert_id`, `country`, `scenario`, `as`, `ip`, `target`, `dateStart`, `dateEnd`, `simulation`, `hide_duplicates`, `tz_offset`, `browser_tz`.

- `include_expired=true` includes expired decisions within the configured lookback window.
- Paginated lists, facets and filtered exports accept `expires_within=15m`, `1h`, `24h`, or `7d`. Only active decisions qualify, even with `include_expired=true`. The upper bound is inclusive and rounded down to the minute. For example, at 12:03:45, `expires_within=1h` matches decisions ending after 12:03:45 and through 13:03:00. Lists and exports show the earliest expiry first.
- With `expires_within`, `pagination.as_of` is the server time the page was evaluated at. Rows expire off the top of this order, so a client that loads page after page can use it to tell how far later rows have moved up.
- Reads a client repeats by itself can send `X-Background-Read: 1`. They do not count as activity for `crowdsec.sync.idleThreshold`, and do not start a synchronization when scheduled refreshes are disabled.
- With duplicates hidden, the expiry window applies to the longest active decision matching the other filters for each instance, value and simulation state. If bans on the same IP end in 10 minutes and 7 days, the IP stays out of `expires_within=15m`. With `hide_duplicates=false`, the shorter ban appears.
- Paginated rows include `message`, the linked alert's message, when it has one. The non-paginated list omits it.
- Duplicate decisions are hidden by default in paginated results. Deduplication is applied after all filters except `expires_within`, so the preferred matching row remains visible even when the globally preferred row does not match. Set `hide_duplicates=false` or filter by `alert_id` to show every row.
- `alert_id` accepts one alert ID or a comma-separated list. Combine it with `instance` when instances can share alert IDs.
- `simulation` accepts `all`, `live`, or `simulated`; unknown values behave like `all`.
- Bulk deletion accepts `ids` in single-instance deployments or instance-qualified `refs` as described above.
- LAPI does not check allowlists for decisions sent with an alert, so decision creation checks every target instance first. When any of them allowlists the value, nothing is added and the response is `409`:

  ```json
  {
    "error": "10.1.2.3 is allowlisted",
    "code": "ALLOWLISTED",
    "allowlisted": [{ "instance_id": "primary", "instance_name": "CrowdSec", "reason": "10.0.0.0/8 from office (VPN)" }]
  }
  ```

  Repeat the request with `"bypass_allowlist": true` to add the decision anyway; the audit log records the bypass. Instances that do not support allowlists or cannot be checked do not block the request.

Decision facets require `field=id|instance|alert|scenario|kind|country|region|city|as|ip|target|action|status|machine|origin` and support the same value/label, pagination, and search behavior as alert facets. Status faceting considers both active and expired values within the configured lookback window even when the list is currently active-only.

Both facet endpoints return at most the requested limit and use an empty string for missing raw values:

```json
{
  "field": "country",
  "values": [
    { "value": "DE", "count": 1234 },
    { "value": "", "count": 17 }
  ],
  "offset": 0,
  "has_more": true
}
```

## Allowlists

CrowdSec centralized allowlists cannot be changed through LAPI, so these routes are read-only and available to read-only users. They accept `instance=<instance-id>` or `instance=all` (the default); an unknown instance returns `404`. Allowlists with the same name on several instances are combined. Like alerts and decisions, allowlists are cached in SQLite: every refresh of an instance (scheduled, manual, or on demand) re-reads its allowlists from LAPI and writes only changed entries, and the list and entry routes read the cache. An instance that has never been synchronized is read once before the response. When LAPI cannot be read, the cached allowlists remain and the instance reports the failure. Checks always query LAPI so that range matching and the manual-decision guard use the current state.

| Method | Endpoint | Description |
| --- | --- | --- |
| GET | `/api/allowlists` | Instance statuses and allowlist summaries without entries. Optional `q` keeps only allowlists whose name, description, or entries contain the text. Always returns `200`; per-instance problems are reported in `status`. |
| GET | `/api/allowlists/:name/entries` | One page of an allowlist's active entries. Accepts `page`, `page_size` (10–200, default 50), and `q`. Returns `404` for an allowlist that does not exist in the scope. |
| GET | `/api/allowlists/check?value=<ip\|range>` | Check whether an IP address or CIDR range is covered by an allowlist on each instance. Returns `400` for an invalid value. |

Each instance has a `status` of `available`, `unsupported` (the LAPI predates allowlists, which require CrowdSec 1.6.5) or `unavailable` (with `error`). `partial` is `true` when any instance is `unavailable`.

```json
{
  "instances": [{ "instance_id": "primary", "instance_name": "CrowdSec", "status": "available" }],
  "allowlists": [{
    "name": "office",
    "description": "Office network",
    "created_at": "2026-01-01T00:00:00Z",
    "updated_at": "2026-01-02T00:00:00Z",
    "console_managed": false,
    "instance_ids": ["primary"],
    "entry_count": 2,
    "matching_entries": 2
  }],
  "partial": false
}
```

`instance_ids` lists the instances that have the allowlist, and `matching_entries` counts the entries matching `q` (all entries without it). A `q` that matches the allowlist's name or description keeps every entry.

Entry pages contain the `allowlist` summary, `data`, and the same `pagination` object as Alerts and Decisions, with `unfiltered_total` counting all entries:

```json
{
  "allowlist": { "name": "office", "entry_count": 2, "matching_entries": 2, "instance_ids": ["primary"], "console_managed": false },
  "data": [{ "value": "10.0.0.0/8", "description": "VPN", "created_at": "2026-01-01T00:00:00Z", "expiration": null, "instance_ids": ["primary"] }],
  "pagination": { "page": 1, "page_size": 50, "total": 2, "total_pages": 1, "unfiltered_total": 2 }
}
```

`expiration` is `null` for entries that never expire; expired entries are omitted by LAPI. An entry's `instance_ids` can be shorter than the allowlist's when an instance's copy lacks the entry. Check responses contain `value`, an overall `allowlisted` flag, and per-instance `results` with `status`, `allowlisted`, and CrowdSec's `reason`, for example `10.0.0.0/8 from office (VPN)`.

## Cleanup and Cache

| Method | Endpoint | Description |
| --- | --- | --- |
| POST | `/api/cleanup/by-ip` | Delete cached/LAPI alerts and decisions for one IP address or range. Body: `{ "ip": "1.2.3.4" }`; optional `scope` and `instance_id` select targets. Blocked in read-only mode. |
| POST | `/api/cache/refresh` | Run a manual refresh with `{ "mode": "delta" \| "latest" \| "full" }`. Requires manual refresh to be enabled; returns `409` while another manual refresh or a history sync is running. `delta` and `latest` refresh each instance the account can see in that mode, publish completion even when nothing changed, evaluate notification rules afterwards, and return `502` naming each instance that failed. `full` rebuilds every instance; an account limited to some instances gets a generic error when it fails. |
| POST | `/api/cache/clear` | Clear synced alert/decision data and run a bootstrap sync. Returns `409` with `code: "REFRESH_IN_PROGRESS"` while a manual refresh or a history sync is running. Blocked in read-only mode. |

Alert deletion, bulk deletion, and cleanup responses use:

```json
{
  "requested_alerts": 0,
  "requested_decisions": 0,
  "deleted_alerts": 0,
  "deleted_decisions": 0,
  "failed": [],
  "ip": "1.2.3.4"
}
```

Alert deletion requests return after a durable deletion tombstone is stored and the alert is removed from the visible cache. A backend worker expires linked decisions, waits for the configured bouncer propagation delay, and then deletes the owning alert. Pending work survives restarts, is processed before historical sync, and prevents sync from restoring the hidden alert. Failed work is retried until `crowdsec.sync.deletionQueueMaxAge` (24 hours by default). While LAPI refuses alert deletions with `403`, the worker pauses them for that instance for up to an hour between attempts, but no longer than half of `deletionQueueMaxAge`. The tombstone remains active after retries stop so historical sync cannot immediately restore the alert. `ip` is only included for cleanup-by-IP responses.

## Export

| Method | Endpoint | Description |
| --- | --- | --- |
| GET | `/api/export` | Download the cached alerts, decisions, or both as one JSON file. Select the contents with `alerts=true` and `decisions=true`; with neither, the request returns `400`. Requires settings permission: `403` for read-only users and in read-only mode. |

The response is sent as an attachment named `crowdsec-export-<yyyyMMdd-HHmmss>.json` and is streamed while the cache is read in batches, so its size is not limited by server memory. It is gzip-compressed when the client accepts `gzip`, and otherwise sent uncompressed; it is marked `Cache-Control: no-transform`. `HEAD` with the same parameters checks the session, permission, and selection without reading the cache.

The export holds every alert and decision in the cache for all configured instances; what the cache keeps is set by `crowdsec.sync.lookback` or `instances[].sync.lookback`, and `lookback` holds the longest of them. Simulated alerts and decisions are left out while simulations are disabled. Alerts are newest first and include their `events` and `meta` context, which can contain request details such as URLs and user agents. Decisions are separate items, newest first, and refer to their alert through `alert_id` and `instance_id`.

```json
{
  "exported_at": "2026-12-10T12:00:00.000Z",
  "lookback": "168h",
  "simulations_included": true,
  "instances": [{ "id": "default", "name": "CrowdSec" }],
  "alerts": [{ "id": 42, "instance_id": "default", "scenario": "crowdsecurity/ssh-bf", "events": [], "meta": [] }],
  "decisions": [{ "id": 1001, "instance_id": "default", "alert_id": 42, "type": "ban", "value": "192.0.2.10" }],
  "counts": { "alerts": 1, "decisions": 1 }
}
```

### Filtered export

`GET /api/alerts/export` and `GET /api/decisions/export` download the rows that match the filters of the paginated list endpoints (`q`, `instance`, `dateStart`, `dateEnd`, and so on; for decisions also `include_expired`, `expires_within`, `hide_duplicates`, and `alert_id`). Like in the list, expired and duplicate decisions are left out unless `include_expired=true` and `hide_duplicates=false` are sent. They are open to every signed-in user, including read-only users, and limited to the instances that user may see.

| Parameter | Description |
| --- | --- |
| `format` | `csv` (default) or `json`. |
| `fields` | Comma-separated fields, in output order. Defaults to every field except `events` and `meta`. Unknown fields return `400`. |

- Alert fields: `id`, `instance`, `instance_id`, `created_at`, `ended_at`, `scenario`, `message`, `kind`, `source`, `source_range`, `country`, `region`, `city`, `as_name`, `as_number`, `targets`, `machine`, `origins`, `events_count`, `active_decisions`, `expired_decisions`, `simulated`, and, for JSON only, `events` and `meta`.
- Decision fields: `id`, `instance`, `instance_id`, `created_at`, `scenario`, `message`, `kind`, `source`, `country`, `region`, `city`, `as_name`, `action`, `expires_at`, `expired`, `duplicate`, `targets`, `machine`, `origin`, `alert_id`, `simulated`.

The export selects matching rows at the start, in list order. Decisions with `expires_within` are ordered by earliest expiry. Other exports show the newest rows first. Rows added during the download are not included, and rows deleted during it are left out. Times are in UTC (ISO 8601). JSON files hold `exported_at`, `lookback`, `filters`, `fields`, the rows under `alerts` or `decisions`, and `count`. CSV files are UTF-8 with a byte order mark and a header row; lists are joined with ` | `, and text that a spreadsheet would run as a formula (starting with `=`, `+`, `-`, `@`, a tab, or a line break) gets a leading apostrophe. Compression and `HEAD` work as for `/api/export`.

```bash
curl -b cookie.txt -OJ 'http://localhost:3000/api/decisions/export?format=csv&fields=source,scenario,created_at&include_expired=true&q=scenario:ssh%20AND%20country:de'
```

### Audit entries

Each export writes a `data.export` audit entry when the download ends, with the exported `types`, their counts, and the outcome: `success` once the server has written the last part of the file to the connection, otherwise `failure` (cancelled or failed). Filtered exports also record the `format`, `fields`, and `filters`. A client that disconnects after that, while the operating system still holds data for it, cannot be detected.

## Stats and Dashboard

| Method | Endpoint | Description |
| --- | --- | --- |
| GET | `/api/stats/alerts` | Alert records shaped for chart/stat consumers within the configured lookback window. |
| GET | `/api/stats/decisions` | Decision records shaped for chart/stat consumers within the configured lookback window. |
| GET | `/api/dashboard/stats` | Aggregated dashboard totals, filtered totals, top targets/countries/scenarios/AS, world-map country data, bounded source-location clusters, and history series. |
| GET | `/api/dashboard/map-layers` | World-map layers that follow the instance scope only: allowlist entries active now grouped by location, with counts of entries that still have alerts or active decisions, and instances with a configured location and their local alert, decision, and allowlist counts. Optional query: `instance`. |

Supported dashboard filters: `instance`, `q`, `decision_q`, `country`, `scenario`, `as`, `ip`, `target`, `dateStart`, `dateEnd`, `simulation`, `granularity`, `tz_offset`, `browser_tz`.

- The optional `X-Dashboard-Client` request header names the calling tab or script (up to 64 characters). A request cancels unfinished statistics that only the same client asked for earlier. Send different values to load several filter combinations at the same time.
- `simulation` accepts `all`, `live`, or `simulated`.
- `granularity=hour` returns hourly buckets. Any other value uses daily buckets. The dashboard filters events before grouping them, so a partial day contributes only matching events. The `unfiltered*` slider series ignore the selected date range.
- Each `top*` list returns up to 50 entries, highest count first.
- `q` uses alert structured-search semantics and controls the filtered alert count, top lists, map data, and alert history.
- `decision_q` uses decision structured-search semantics and controls the filtered active-decision count and decision history. When omitted, it falls back to `q` for compatibility.
- The browser sends separate alert and decision queries from the same persisted Quick Filter state. Filtered Dashboard counts therefore match the corresponding paginated list totals, including default active-only and duplicate-hiding behavior on Decisions.
- The legacy scalar filters remain supported. If both a scalar filter and `q` are supplied, both must match.

## Long-term Statistics

| Method | Endpoint | Description |
| --- | --- | --- |
| GET | `/api/statistics` | Return archived totals, period comparisons, activity series, rankings, and coverage for the selected scope. `botDetection` summarizes AppSec bot detection (rejected and flagged challenge submissions and the bans of the `appsec-bot-challenge-too-many-*` scenarios) independently of `limit`; it is `null` without bot-detection activity in the range or the preceding period. |
| GET | `/api/statistics/details` | Return the IPs, ranges, or machines behind a finding. Accepts the same filters as `/api/statistics`. |
| GET | `/api/statistics/dismissed-findings` | Return `{ "dismissed": [{ "instance", "type", "subject", "dismissedAt", "expiresAt" }] }`, the findings the current user hid. `expiresAt` is `null` for findings dismissed for good; expired entries are left out. |
| PUT | `/api/statistics/dismissed-findings` | Hide a finding for the current user with `{ "instance": string, "type": string, "subject": string, "days": number \| null }`; returns the entry and replaces an existing one. |
| DELETE | `/api/statistics/dismissed-findings` | Show a finding again. Takes `instance`, `type`, and `subject` as query parameters and succeeds even when the finding is not dismissed. |
| DELETE | `/api/statistics` | Permanently delete all archived statistics. Enabled collection starts over with the alerts and decisions still in the cache. Returns `{ "success": true, "statistics": { ... } }`. Blocked in read-only mode. |
| PUT | `/api/config/statistics` | Update any of `enabled`, `retentionDays`, `jobInterval`, and `jobTimeBudget`. Returns `{ "success": true, "statistics": { ... } }`. Blocked in read-only mode. Returns `409` with `code: "MANAGED_BY_CONFIG"` when a changed field is set by the application configuration. |

- `from` and `to` are inclusive dates in `YYYY-MM-DD` format, as calendar days of the statistics time zone (`statistics.timeZone` in `GET /api/config`). They default to 29 days ago and today, respectively. The range can span up to 3,650 days. The API accepts an end date up to one day ahead of the current date for clock skew.
- `instance` defaults to `all` and accepts a configured instance ID. `simulation` accepts `live` (default), `simulated`, or `all`. When simulations are disabled, the API uses `live`. `limit` accepts `10` (default), `20`, or `50`.
- Optional filters include `ip` (an IP address or range), `machine` (a JSON array containing the instance ID and machine ID), `scenario`, `country` (two-letter code), `network` (AS name), `target`, and `endpoint` (a path starting with `/`, without query string). `endpoints` ranks the requested paths; an alert counts once for each of its paths, so the counts can add up to more than all alerts.
- Finding details require `kind=ips`, `kind=returned`, or `kind=machines`. Use `network` to scope IP results to an AS, `history=1` to include remediations (alert decisions of any type) before the selected range for returned IPs, or `machines` with a JSON array of 1–25 machine keys. IP and range lists accept a `size` of 1–500 and default to 25.
- Dismissed findings belong to the signed-in user, or are shared while dashboard authentication is disabled, and can be changed in read-only mode. They do not change the statistics responses; the Statistics page leaves them out. `instance` is `all` (default) or an instance ID. `type` is one of `quiet-machine`, `unremediated-scenario`, `returned-ips`, `machine-spike`, `in-band-scenario`, `bot-rejected`, `bot-bans-missing`, `new-scenario`, `network`, or `wide-scanners`.
- `subject` is the scenario, the network, or a machine key (a JSON array containing the instance ID and machine ID); it is empty for `returned-ips`, `bot-rejected`, `bot-bans-missing`, and `wide-scanners`. `*` covers every scenario of `in-band-scenario`. `days` accepts 1–365, or `null` (default) to dismiss for good, which `quiet-machine`, `returned-ips`, and `wide-scanners` do not allow. Invalid input returns `400`, and more than 500 entries per user return `409`.
- The statistics and details endpoints return `400` for invalid filters and `503` with `retryAfterMs` when the archive is unavailable. `GET /api/config` includes the statistics settings, managed fields, collection status, and time zone in its `statistics` object.

## CrowdSec Metrics

| Method | Endpoint | Description |
| --- | --- | --- |
| GET | `/api/metrics/crowdsec` | Fetch and normalize the primary instance's first metrics endpoint. Returns `404` when it is not configured and `502` when the metrics fetch fails. |
| GET | `/api/metrics/crowdsec/combined?instance=<id\|all>` | Fetch and normalize every metrics endpoint in one instance or all instances. Successful sources are aggregated concurrently; partial success returns `200` with source statuses, while total failure returns `502`. |
| GET | `/api/instances/:instanceId/metrics/:endpointId` | Fetch and normalize a specific instance metrics endpoint. Returns `404` for an unknown instance or endpoint and `502` when the fetch fails. |

The response includes `fetched_at`, `totals`, `bouncers`, `machines`, `parserSources`, `parserNodes`, `whitelists`, and `parserTimings`. It can also include runtime-only observability sections: `lapiRoutes`, `appsecEngines`, and `appsecChallenges` (the AppSec bot-detection challenge funnel per engine and source, from the `cs_appsec_challenge_*` counters of CrowdSec 1.8.2 and later). Combined responses add `aggregation.partial` and an `aggregation.sources` entry for each configured endpoint, including its optional `endpoint_icon`; detailed rows include `source_id` so matching labels remain attributable.

Parser node entries include `isChild`, which is `true` for CrowdSec child parser nodes emitted with the `child-` prefix.

Parser, LAPI latency, AppSec, bouncer, and machine values are derived from the current CrowdSec Prometheus scrape. The endpoint does not query Prometheus history or calculate Grafana-style `rate()`/`increase()` windows, so metrics that require time-window tracking are intentionally omitted.

## Cache Update WebSocket

Connect to `/api/cache-updates`, below `server.basePath` when configured, using `ws://` or `wss://`. The upgrade uses the normal session cookie, enforces same-origin browser requests, and returns `401` when authentication fails.

Server messages are JSON:

| Type | Fields | Purpose |
| --- | --- | --- |
| `ready` | `updated_at` | Initial cache timestamp after connection. |
| `cache-updated` | `updated_at`, `instance_ids` | Signals that one or more instance caches changed. |
| `config-changed` | `instance_ids` | Signals that `/api/config` changed for these instances, for example because LAPI started or stopped refusing alert deletions. |
| `heartbeat` | `sent_at` | Sent every 30 seconds alongside the WebSocket ping. |

## Notifications

Notification inbox routes operate on generated notification items.

| Method | Endpoint | Description |
| --- | --- | --- |
| GET | `/api/notifications` | List notification items. Supports `page` and `page_size`; defaults to page `1`, size `50` when omitted. |
| POST | `/api/notifications/:id/read` | Mark one notification as read. Allowed in read-only mode. |
| POST | `/api/notifications/bulk-read` | Mark multiple notifications as read. Body: `{ "ids": ["id-1", "id-2"] }`. Allowed in read-only mode. |
| POST | `/api/notifications/bulk-delete` | Delete multiple notifications. Body: `{ "ids": ["id-1", "id-2"] }`. Blocked in read-only mode. |
| POST | `/api/notifications/delete-read` | Delete all read notifications. Blocked in read-only mode. |
| DELETE | `/api/notifications/:id` | Delete one notification. Blocked in read-only mode. |
| GET | `/api/notifications/settings` | List notification channels and rules. |

Notification configuration routes manage destinations and rule definitions.

| Method | Endpoint | Description |
| --- | --- | --- |
| POST | `/api/notification-channels` | Create a notification channel. Blocked in read-only mode. |
| PUT | `/api/notification-channels/:id` | Update a notification channel. Blocked in read-only mode. |
| DELETE | `/api/notification-channels/:id` | Delete a notification channel. Blocked in read-only mode. |
| POST | `/api/notification-channels/:id/test` | Send a test notification through a saved channel and return its title, message, and delivery result. Blocked in read-only mode. |
| POST | `/api/notification-rules` | Create a notification rule. Blocked in read-only mode. |
| POST | `/api/notification-rules/:id/test` | Send one test notification through the saved rule's enabled destinations. Blocked in read-only mode. |
| PUT | `/api/notification-rules/:id` | Update a notification rule. Blocked in read-only mode. |
| DELETE | `/api/notification-rules/:id` | Delete a notification rule. Blocked in read-only mode. |

Destination tests return `success: true`, the sent `title` and `message`, and a `delivery` result. This lets the UI show the same result details as rule tests.

Rule tests return `source: "current"` when a rule matches current data, or `source: "sample"` when a synthetic example is used. The response includes the exact sent `title` and `message` and a `deliveries` result for each enabled destination. A sample checks rendering and delivery but does not verify filters or thresholds. Test sends are marked `[TEST]` and do not create notifications or incident state. A rule with no enabled outbound destinations cannot be tested.

Channel create/update body:

```json
{
  "name": "Security alerts",
  "type": "ntfy",
  "enabled": true,
  "config": {}
}
```

Supported channel types: `apprise`, `ntfy`, `gotify`, `email`, `mqtt`, `telegram`, `discord`, `webhook`.

An `mqtt` channel has the config `topic` and `retainEvents`. It uses the broker from `/api/mqtt/settings`; a `brokerUrl` is refused, and so is a topic of the published dashboard data.

A `discord` channel requires `discordChannelId` as a decimal **string** to preserve the full ID. It uses the installation bot from [Discord settings](#discord). Optional fields are `author`, `footer`, `dashboardUrl` (HTTPS), `mentionsInfo`, `mentionsWarning`, `mentionsCritical` and `hiddenFields`. The latter accepts an array of keys from `source`, `scenario`, `target`, `machine`, `events_count`, `value`, `type`, `country`, `created_at`, `stop_at`, `id` and `message`; anything else is refused. Hiding `source` also leaves out `message`. Each mentions field accepts a comma- or space-separated list of `@everyone`, `@here`, `<@userID>` and `<@&roleID>`. Tests suppress all mentions.

A `telegram` channel has the config `telegramChatId` (a numeric ID or `@name`), `telegramTopicId` (optional), and `telegramSilent`. It uses the bot from `/api/telegram/settings`.

Rule create/update body:

```json
{
  "name": "IP bans",
  "type": "ip-ban",
  "enabled": true,
  "severity": "warning",
  "channel_ids": ["channel-id"],
  "mark_read_on_delivery": false,
  "config": {}
}
```

`GET /api/notifications/settings` also lists in `turned_off_types` the types (`mqtt`, `telegram`, `discord`) whose integration is turned off. Their channels are treated like disabled ones, and tests report why nothing is sent.

`mark_read_on_delivery` is optional. When `true`, notifications are saved as read if every enabled destination accepted them; they stay unread when a delivery fails or no destination is enabled. If omitted, new rules use `false` and updates keep the saved value.

Supported rule types: `alert-spike`, `alert-threshold`, `new-alert-decision`, `new-cve`, `ip-ban`, `application-update`, `crowdsec-update`, `lapi-availability`. The `crowdsec-update` rule has an empty config and checks each configured Prometheus endpoint against the latest stable CrowdSec release.

Supported severities: `info`, `warning`, `critical`.

## Discord

Both routes require permission to manage settings.

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/discord/settings` | Return `settings.enabled`, `tokenConfigured`, `botUsername` (when verified in the UI) and `managed`. The token is never returned. |
| PUT | `/api/discord/settings` | Update `enabled` and/or `botToken` and return the same response as GET. Omit the token to keep it or send an empty string to remove it. |

The server checks a replacement token with Discord before saving it. A token supplied by configuration is locked (`409` on replacement or removal). The switch still works. Changes are audited as `discord.settings-update` without credentials.

## CrowdSec CTI

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/cti` | Look up `ip=203.0.113.42` in CrowdSec CTI. Returns `status`: `found` with `report` and `fetched_at`, `not_found` with `fetched_at`, `off` (no key, or turned off), `not_public` (private or reserved address, not sent), `rejected` (key refused), `limited` (quota or rate limit), or `failed`. Results are reused for the time set in `settings.cacheMinutes`; any other lookup uses the quota of the key. Returns `403` with `code: "IP_INSPECTOR_DISABLED"` when the IP Inspector is disabled. |
| GET | `/api/cti/hint` | Return `visible`: whether to tell the user that a key can be added. Only true without a key, for users who can manage settings and have not dismissed it. |
| DELETE | `/api/cti/hint` | Dismiss the hint for good, for the signed-in user or, without dashboard authentication, for the instance. Requires permission to manage settings. |
| GET | `/api/cti/settings` | Return `settings.enabled`, `settings.cacheMinutes`, `keyConfigured`, `plan` (when CrowdSec named it on saving) and `managed`. The key is never returned. Requires permission to manage settings. |
| PUT | `/api/cti/settings` | Update `enabled`, `apiKey` and/or `cacheMinutes` (how long results are reused, `1` to `10080`, default `60`) and return the same response as GET. Omit the key to keep it or send an empty string to remove it. Requires permission to manage settings. |

The server checks a replacement key with CrowdSec before saving it. A key supplied by configuration is locked (`409` on replacement or removal). The switch still works. Changes are audited as `cti.settings-update` without the key.

## MQTT

Only administrators can use these endpoints. All of them are blocked in read-only mode.

| Method | Path | Description |
| --- | --- | --- |
| GET | `/api/mqtt/settings` | `enabled`, `connection` (`null` without a broker, and otherwise with `passwordStored` instead of the password), `publishing`, `homeAssistant`, `status` (`connected`, `disconnected`, or `idle` while MQTT is turned off or nothing is published), and `error`. |
| PUT | `/api/mqtt/settings` | Save `connection` and, if given, `publishing` and `homeAssistant`. Returns the same as `GET`, before a changed connection is established. Does not change `enabled`. |
| PATCH | `/api/mqtt/settings` | Turn MQTT off or on with `{ "enabled": false }`. Everything stays set up, but nothing is sent while it is off, and the published data is removed from the broker. Returns `400` without a broker. |
| DELETE | `/api/mqtt/settings` | Remove the broker, stop publishing, and remove the published data from the broker. |
| POST | `/api/mqtt/test` | Try the connection in the body, which has the fields of `connection`, without saving it. Returns `success` and, if it failed, `error`. |

```json
{
  "connection": {
    "url": "mqtt://broker.example.com:1883",
    "username": "crowdsec",
    "password": "secret",
    "clientId": "",
    "keepaliveSeconds": 60,
    "connectTimeoutMs": 10000,
    "qos": 1
  },
  "publishing": {
    "enabled": true,
    "baseTopic": "crowdsec",
    "alerts": true,
    "decisions": true,
    "topLists": ["countries", "scenarios", "as", "ips", "targets", "machines"],
    "instanceIds": null,
    "perInstance": false
  },
  "homeAssistant": {
    "enabled": true,
    "name": "CrowdSec Web UI",
    "discoveryPrefix": "homeassistant"
  }
}
```

Without `password`, the stored one is kept; an empty one removes it. When `url` differs from the stored one, `password` is required, also for a test, so that the stored password is never sent to another broker. `instanceIds` is `null` for all instances. `homeAssistant.enabled` needs `publishing.enabled`.

## Telegram

Bot settings are admin-only. Users manage their own connection.

| Method | Endpoint | Description |
| --- | --- | --- |
| GET | `/api/telegram/settings` | `settings` (`enabled`, `actions`, `localExpiryDays`, `ssoExpiryDays`, `webUiUrl`), `managed` (fields the application config locks), `tokenConfigured`, `botUsername`, `authEnabled`, and `problem`: `token`, `conflict`, `webhook`, `network`, or `null`. Never returns the token. |
| PUT | `/api/telegram/settings` | Change any of `enabled` (while `false`, nothing is sent or received through Telegram, but everything stays set up), `botToken` (an empty string removes the bot), `webUiUrl`, `actions`, `localExpiryDays` (`null` for no limit), and `ssoExpiryDays`. A new token is checked with Telegram first. Returns `409` with `code: "MANAGED_BY_CONFIG"` for a locked field. Blocked in read-only mode. |
| POST | `/api/telegram/chats/connect` | Start finding a chat for a destination. Returns `id`, `expiresAt`, `privateUrl`, `groupUrl`, and the `command` to send in a chat or topic. |
| GET | `/api/telegram/chats/connect/:id` | `status`: `waiting`, `connected` (with `chat.id`, `chat.title`, and `chat.topicId`), or `expired`. |
| DELETE | `/api/telegram/chats/connect/:id` | Stop waiting for the chat. |
| GET | `/api/telegram/link` | The current user's connection with the sign-in type it was made with (`link.signIn`: `local` or `sso`) and whether that sign-in still exists (`link.valid`), the current sign-in type (`signIn`), whether connecting is `available`, the administrator's `limitDays`, and how to confirm changes (`reauth`: `none`, `password`, or `sso`). |
| POST | `/api/telegram/link/start` | Start connecting. Returns `id`, `url`, and `expiresAt`. Needs `password` (and `totpCode` if enabled), or a recent SSO sign-in. |
| GET | `/api/telegram/link/attempts/:id` | `status`: `waiting`, `confirm` (with the Telegram `account`), or `expired`. |
| POST | `/api/telegram/link/attempts/:id/confirm` | Connect the shown account. Body: `{ "accountId": "123456789" }`. Returns `409` when the attempt expired or another user has this account. |
| PATCH | `/api/telegram/link` | Change `allowChanges` or `maxDays` (`null` for the administrator's limit), or extend access with `renew: true`. Anything that gives more access needs the same confirmation as connecting. Returns `409` with `code: "SSO_REQUIRED"` or `"LOCAL_REQUIRED"` when it needs the sign-in type the connection was made with. |
| DELETE | `/api/telegram/link` | Disconnect. |

## Update Check

| Method | Endpoint | Description |
| --- | --- | --- |
| GET | `/api/update-check` | Check whether a newer application release is available. Response is not cached. |

Optional query parameters override the runtime version metadata used for the check: `version`, `branch`, `commit_hash`.

## Example Requests

List the first page of active decisions:

```bash
curl -b cookie.txt 'http://localhost:3000/api/decisions?page=1&page_size=50'
```

Search alerts with structured syntax:

```bash
curl -b cookie.txt 'http://localhost:3000/api/alerts?page=1&page_size=50&q=kind=waf%20AND%20-country:us'
```

Add a manual ban:

```bash
curl -b cookie.txt \
  -H 'Content-Type: application/json' \
  -d '{"ip":"1.2.3.4","duration":"4h","type":"ban","reason":"manual"}' \
  http://localhost:3000/api/decisions
```
