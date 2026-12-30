# CrowdSec Web UI configuration

See the [quick start](README.md#quick-start) to connect your first instance or the [deployment guide](DEPLOYMENT.md) for certificates, reverse proxies, and storage.

| Task | Reference |
| --- | --- |
| Load settings | [Files](#configuration-files), [environment variables and secrets](#environment-overrides), [locked settings](#settings-managed-by-configuration) |
| Configure the application | [Server, storage, and display](#server-storage-ui-and-updates), [audit log](#audit-log), [branding](#branding) |
| Connect CrowdSec | [LAPI](#instances-and-lapi), [multiple instances](#multiple-crowdsec-instances), [Prometheus](#prometheus-metrics-page) |
| Control imports | [Synchronization](#global-synchronization), [per-instance overrides](#per-instance-synchronization-overrides), [alert sources](#alert-source-filtering), [manual decisions](#manual-decisions) |
| Manage access | [Authentication options](#authentication), [local accounts](#local-accounts), [instance access](#instance-access), [OIDC](#oidc), [SSO linking](#linking-local-and-sso-sign-in) |
| Track activity | [Long-term statistics](#long-term-statistics), [notification rules](#rules), [destinations](#destinations), [payloads](#payloads-and-security) |

## Configuration

### Configuration files

| Environment | Default path |
| --- | --- |
| Docker | `/app/data/config.yaml` |
| Local | `./data/config.yaml` |

Use `CONFIG_FILE` only to select another existing file. [`config.example.yaml`](config.example.yaml) contains the complete commented YAML reference.

### Configuration lifecycle

| Stage | Behavior |
| --- | --- |
| First start | Creates the missing default file. Supplied values become active YAML; defaults and optional examples remain comments. Generated mappings use block rows and the documented order. |
| Later starts | Treats the file as user-managed. `CONFIG_*` values override it in memory without rewriting it; generated explanations and defaults are not refreshed. |
| Persistent overrides | `CONFIG_PERSIST_OVERRIDES: "true"` writes validated merged values while preserving comments where possible. Removing a persisted non-secret override leaves its last value in YAML. |
| Precedence | Applies section variables, then field variables, then indexed array variables. Removing a non-persisted override reveals the file value. |
| Logging | Records applied paths and before/after values. Credentials are redacted; secret references show only their environment name or file path. |
| Reloading | Requires a restart after configuration changes or secret rotation. |

### Environment overrides

- Values are parsed as YAML and validated.
- `CONFIG_AUTH_OIDC_CLIENT_ID` parses YAML scalars as strings, preserving numeric identifiers and leading zeros. For example, `CONFIG_AUTH_OIDC_CLIENT_ID=123456789012345678901` keeps every digit; YAML-quoted values also work. In `config.yaml` or whole-section `CONFIG_AUTH` overrides, quote numeric client IDs (for example `clientId: "123456789012345678901"`).
- Arrays use zero-based contiguous indexes: `CONFIG_AUTH_OIDC_ADMIN_GROUPS_0`, `CONFIG_INSTANCES_0_ID`, `CONFIG_INSTANCES_0_METRICS_0_URL`.
- OIDC role groups require YAML arrays (for example `CONFIG_AUTH_OIDC_ADMIN_GROUPS='[crowdsec_admins]'` and `CONFIG_AUTH_OIDC_READ_ONLY_GROUPS='[crowdsec_users]'`) or indexed variables, even for a single group.
- Whole sections accept YAML through `CONFIG_STATISTICS`, `CONFIG_SERVER`, `CONFIG_STORAGE`, `CONFIG_UI`, `CONFIG_AUTH`, `CONFIG_NOTIFICATIONS`, `CONFIG_AUDIT`, `CONFIG_UPDATES`, `CONFIG_CROWDSEC`, or `CONFIG_INSTANCES`.
- `CONFIG_INSTANCE_*` addresses instance `0`: `CONFIG_INSTANCE_NAME` equals `CONFIG_INSTANCES_0_NAME`. Metrics index `0` may also be omitted: `CONFIG_INSTANCES_0_METRICS_URL` equals `CONFIG_INSTANCES_0_METRICS_0_URL`, and `CONFIG_INSTANCE_METRICS_URL` applies both shorthands. Do not set equivalent forms together.
- Secrets accept a direct string or exactly one `env: NAME` / `file: PATH` reference. Secret overrides also accept `_FILE`.
- Initial direct secret overrides are stored as environment references, never plaintext. Persisted secret references still require their environment variable.

### Settings managed by configuration

You can manage refresh settings, [statistics](#long-term-statistics), sidebar visibility, password login, OIDC, and the [Telegram bot](#telegram-bot) in Settings or in the application configuration. A value set in `config.yaml` or through its `CONFIG_*` variable takes precedence and is locked in Settings. Hover over the lock icon to see which variable or config path sets the value. Leave it unset to manage it in Settings. Manual decision scenarios from the config are always offered and can't be removed in Settings, but more can be added there.

To manage a locked value in Settings again, remove it from both the environment and `config.yaml`, then restart; the last value saved in Settings applies again. `CONFIG_*` values are written into `config.yaml` when the file is first created, and on every start with `CONFIG_PERSIST_OVERRIDES: "true"`, so removing the variable alone may not unlock the setting.

### Server, storage, UI, and updates

| YAML field | Default | Purpose | Environment override |
| --- | --- | --- | --- |
| `server.port` | `3000` | HTTP listen port. | `CONFIG_SERVER_PORT` |
| `server.basePath` | `""` | Optional URL prefix such as `/crowdsec`; no trailing slash. | `CONFIG_SERVER_BASE_PATH` |
| `server.hostname` | Unset (`localhost`) | Hostname or IP address this installation identifies itself with to remote services. Email destinations announce it in SMTP `EHLO`; set a FQDN for mail servers that reject `localhost`. It is not a listen address. | `CONFIG_SERVER_HOSTNAME` |
| `server.logLevel` | `info` | Lowest level written to the application log: `info`, `warn`, or `error`. `warn` hides routine messages such as the background refresh, but also the startup summary and notices that a problem is resolved. The few lines about loading the configuration are always written. [Audit entries](#audit-log) are controlled by `audit.enabled` only. | `CONFIG_SERVER_LOG_LEVEL` |
| `storage.dataDir` | `/app/data` | Location of `state.db` and optional `statistics.db`: users, passkeys, notification channels and rules, saved filters, dismissed findings, and UI settings. Back it up. | `CONFIG_STORAGE_DATA_DIR` |
| `storage.cacheDir` | `storage.dataDir` | Location of `cache.db`, the alert and decision cache. It is rebuilt from LAPI when lost, so it can live on fast local storage. | `CONFIG_STORAGE_CACHE_DIR` |
| `storage.geonamesDir` | `/app/geonames` in Docker; `./geonames` locally | Local GeoNames snapshot used for location labels. | `CONFIG_STORAGE_GEONAMES_DIR` |
| `storage.ipGeoDir` | `/app/ipgeo` in Docker; `./ipgeo` locally | IP geolocation databases (MMDB) that fill countries, coordinates, and AS names CrowdSec left empty, such as on manual and blocklist decisions. Data CrowdSec supplied always takes precedence: decisions of an alert CrowdSec located keep that location, and coordinates are never placed outside the country CrowdSec named. The image bundles [DB-IP](https://db-ip.com) Lite (CC BY 4.0). `GeoLite2-City.mmdb` and `GeoLite2-ASN.mmdb` take precedence, so you can mount CrowdSec's `/var/lib/crowdsec/data` here instead. [IP2Location LITE](#ip2location-lite-databases) files are supported as well. Set to `""` to turn it off. The databases are read from disk as needed and take only a few MB of memory; replace a file by moving the new one into place rather than overwriting it. | `CONFIG_STORAGE_IP_GEO_DIR` |
| `storage.walEnabled` | `true` | Enables SQLite write-ahead logging for `cache.db` and `statistics.db`. Set to `false` for filesystems that do not support WAL. `state.db` always uses a rollback journal. | `CONFIG_STORAGE_WAL_ENABLED` |
| `storage.incrementalVacuumEnabled` | `true` | Uses bounded incremental vacuum while idle. Applies when `cache.db` or `statistics.db` is created. | `CONFIG_STORAGE_INCREMENTAL_VACUUM_ENABLED` |
| `storage.journalSizeLimit` | `128MiB` | Retained WAL size after checkpoints. This does not cap transactions; use `unlimited` to disable trimming. Ignored when WAL is disabled. | `CONFIG_STORAGE_JOURNAL_SIZE_LIMIT` |
| `storage.queryTimeout` | `30s` | Maximum execution time for regular database queries, such as list pages and cache synchronization. Raise it for very large databases or slow storage. | `CONFIG_STORAGE_QUERY_TIMEOUT` |
| `storage.analyticsQueryTimeout` | `60s` | Maximum execution time for dashboard statistics queries. | `CONFIG_STORAGE_ANALYTICS_QUERY_TIMEOUT` |
| `storage.maintenanceTimeout` | `1h` | Maximum time for rebuilding the cache's indexes and search index after a full sync, and for the duplicate-decision pass that follows. Both scale with the size of the cache; raise it if a large cache logs `Database maintenance exceeded` during the initial sync. At most `24d`. | `CONFIG_STORAGE_MAINTENANCE_TIMEOUT` |
| `ui.timeZone` | `browser` | Browser timezone or an IANA zone such as `Europe/Berlin` or `UTC`. Statistics days use this zone, or the server's zone with `browser`. | `CONFIG_UI_TIME_ZONE` |
| `ui.timeFormat` | `browser` | Clock format: `browser`, `12h`, or `24h`. | `CONFIG_UI_TIME_FORMAT` |
| `ui.dateFormat` | `browser` | Browser date format or a custom pattern such as `dd/mm/yyyy`, `mm/dd/yyyy`, or `yyyy-MM-dd`. | `CONFIG_UI_DATE_FORMAT` |
| `ui.readOnly` | `false` | Hides management actions and rejects mutating API operations. | `CONFIG_UI_READ_ONLY` |
| `ui.allowlistsSidebarVisible` | `true` | Shows the Allowlists sidebar link. The `/allowlists` route remains available when hidden. Omit to let each user choose in Settings > Profile. | `CONFIG_UI_ALLOWLISTS_SIDEBAR_VISIBLE` |
| `ui.statisticsSidebarVisible` | `true` | Shows the Statistics sidebar link. The `/statistics` route remains available when hidden. Omit to let each user choose in Settings > Profile. | `CONFIG_UI_STATISTICS_SIDEBAR_VISIBLE` |
| `ui.metricsSidebarVisible` | `true` | Shows the Metrics sidebar link. The `/metrics` route remains available when Prometheus metrics are configured. Omit to let each user choose in Settings > Profile. | `CONFIG_UI_METRICS_SIDEBAR_VISIBLE` |
| `ui.ipInspectorEnabled` | `true` | Enables the IP Inspector. `false` removes its sidebar link, page, icons in Alerts and Decisions, and API. Omit to manage it in Settings > General. | `CONFIG_UI_IP_INSPECTOR_ENABLED` |
| `ui.syncWarningVisible` | `false` | Shows a warning on the Dashboard, Alerts, and Decisions pages when the selected instance's last sync ended partial or failed, because searches and counts may then miss records. | `CONFIG_UI_SYNC_WARNING_VISIBLE` |
| `updates.enabled` | `true` in packaged images | Enables the built-in update check. | `CONFIG_UPDATES_ENABLED` |

Date patterns require one day, month, and year token in any order: `d`/`dd` (day), `m`/`mm` (numeric month), `mmm`/`mmmm` (localized month name), and `yy`/`yyyy` (year). Punctuation and spaces are literal; wrap words in single quotes, for example `d 'of' mmmm yyyy`. Date patterns affect full dates and timestamps; compact chart labels keep their own display format. Set `ui.timeFormat` separately for a 12 or 24 hour clock.

#### IP2Location LITE databases

[IP2Location LITE](https://lite.ip2location.com) (CC BY-SA 4.0) can replace the bundled DB-IP data. The files are not part of the image: download the MMDB versions of DB11 and ASN with a free account, and mount them under these exact names:

```yaml
    volumes:
      - ./ipgeo/IP2LOCATION-LITE-DB11.MMDB:/app/ipgeo/IP2LOCATION-LITE-DB11.MMDB:ro
      - ./ipgeo/IP2LOCATION-LITE-ASN.MMDB:/app/ipgeo/IP2LOCATION-LITE-ASN.MMDB:ro
```

- The first file found is used, separately for locations and AS names: GeoLite2, then IP2Location LITE, then DB-IP. An address missing from that file is not looked up in the others.
- Mounting single files keeps the bundled DB-IP files available. A directory mounted over `/app/ipgeo` hides them, so it needs both files.
- Updates are manual. Restart the container after replacing a file that is mounted on its own.
- IP2Location LITE places addresses of unknown cities in the country's capital, so map markers can cluster there.

### Authentication

| YAML field | Default | Purpose | Environment override |
| --- | --- | --- | --- |
| `auth.enabled` | `auto` | Enables authentication; `auto` enables new databases while preserving migrated database state. | `CONFIG_AUTH_ENABLED` |
| `auth.sessionSecret` | Generated and stored | Signs sessions and encrypts saved authentication settings. | `CONFIG_AUTH_SESSION_SECRET` or `CONFIG_AUTH_SESSION_SECRET_FILE` |
| `auth.totpSecret` | `sessionSecret` | Encrypts stored per-account TOTP seeds. | `CONFIG_AUTH_TOTP_SECRET` or `CONFIG_AUTH_TOTP_SECRET_FILE` |
| `auth.totpSeed` | Unset | Optional base32 fallback TOTP seed for the password user; minimum 26 characters. | `CONFIG_AUTH_TOTP_SEED` or `CONFIG_AUTH_TOTP_SEED_FILE` |
| `auth.passwordLogin.enabled` | Unset (managed in Settings) | Enables or disables password login from deployment config and locks the Settings toggle. `false` keeps password login enabled until OIDC or an administrator passkey exists. | `CONFIG_AUTH_PASSWORD_LOGIN_ENABLED` |
| `auth.oidc.issuerUrl` | Unset | OIDC provider issuer URL. | `CONFIG_AUTH_OIDC_ISSUER_URL` |
| `auth.oidc.clientId` | Unset | OIDC client identifier. | `CONFIG_AUTH_OIDC_CLIENT_ID` |
| `auth.oidc.clientSecret` | Unset | OIDC client secret. | `CONFIG_AUTH_OIDC_CLIENT_SECRET` or `CONFIG_AUTH_OIDC_CLIENT_SECRET_FILE` |
| `auth.oidc.scope` | `openid profile email` | Requested OIDC scopes; must include `openid`. | `CONFIG_AUTH_OIDC_SCOPE` |
| `auth.oidc.groupsClaim` | `groups` | Claim containing role-mapping groups. | `CONFIG_AUTH_OIDC_GROUPS_CLAIM` |
| `auth.oidc.adminGroups` | `[]` | Groups granted administrator access. | `CONFIG_AUTH_OIDC_ADMIN_GROUPS` or `CONFIG_AUTH_OIDC_ADMIN_GROUPS_<INDEX>` |
| `auth.oidc.operatorGroups` | `[]` | Groups granted operator access: read-only access plus deleting single decisions. | `CONFIG_AUTH_OIDC_OPERATOR_GROUPS` or `CONFIG_AUTH_OIDC_OPERATOR_GROUPS_<INDEX>` |
| `auth.oidc.readOnlyGroups` | `[]` | Groups granted read-only access. | `CONFIG_AUTH_OIDC_READ_ONLY_GROUPS` or `CONFIG_AUTH_OIDC_READ_ONLY_GROUPS_<INDEX>` |
| `auth.oidc.unmatchedRole` | `deny` | Role for unmatched OIDC users: `deny`, `admin`, `operator`, or `read-only`. | `CONFIG_AUTH_OIDC_UNMATCHED_ROLE` |
| `auth.oidc.endSession` | `false` (`true` on installations that already used OIDC before it defaulted to off) | Also end the identity provider session when an SSO user logs out (RP-initiated logout). | `CONFIG_AUTH_OIDC_END_SESSION` |
| `auth.oidc.backchannelLogout` | `false` | Accept back-channel logout notifications, so signing out at the identity provider also ends dashboard sessions. | `CONFIG_AUTH_OIDC_BACKCHANNEL_LOGOUT` |
| `auth.oidc.autoLogin` | `false` | Redirect the login page straight to the identity provider. Only active while OIDC is configured and password login is disabled. | `CONFIG_AUTH_OIDC_AUTO_LOGIN` |
| `auth.oidc.autoLinkUsername` | `false` | Link SSO sign-ins to existing local accounts with the same username. See [Linking local and SSO sign-in](#linking-local-and-sso-sign-in). | `CONFIG_AUTH_OIDC_AUTO_LINK_USERNAME` |

### Notification settings

| YAML field | Default | Purpose | Environment override |
| --- | --- | --- | --- |
| `notifications.secretKey` | Generated and stored | Encrypts saved notification credentials. | `CONFIG_NOTIFICATIONS_SECRET_KEY` or `CONFIG_NOTIFICATIONS_SECRET_KEY_FILE` |
| `notifications.allowPrivateAddresses` | `true` | Allows private, loopback, and link-local notification destinations. | `CONFIG_NOTIFICATIONS_ALLOW_PRIVATE_ADDRESSES` |
| `notifications.debugPayloads` | `false` | Logs truncated rendered payloads after failed notification delivery. | `CONFIG_NOTIFICATIONS_DEBUG_PAYLOADS` |

### Discord settings

| YAML field | Default | Purpose | Environment override |
| --- | --- | --- | --- |
| `discord.botToken` | Unset | Credential for the [Discord bot](#discord-bot). Leave unset to manage it in **Settings → Integrations**. | `CONFIG_DISCORD_BOT_TOKEN` or `CONFIG_DISCORD_BOT_TOKEN_FILE` |

### CrowdSec CTI settings

| YAML field | Default | Purpose | Environment override |
| --- | --- | --- | --- |
| `cti.apiKey` | Unset | API key for [CrowdSec CTI](#crowdsec-cti) in the IP Inspector. Leave unset to manage it in **Settings → Integrations**. | `CONFIG_CTI_API_KEY` or `CONFIG_CTI_API_KEY_FILE` |

### Telegram settings

All of these except `telegram.serverUrl` can also be set under **Settings → Integrations**. See [Telegram bot](#telegram-bot).

| YAML field | Default | Purpose | Environment override |
| --- | --- | --- | --- |
| `telegram.botToken` | Unset | Token of your bot from [@BotFather](https://t.me/BotFather). | `CONFIG_TELEGRAM_BOT_TOKEN` or `CONFIG_TELEGRAM_BOT_TOKEN_FILE` |
| `telegram.serverUrl` | `https://api.telegram.org` | Bot API server. Change it only for a [self-hosted Bot API server](https://core.telegram.org/bots/api#using-a-local-bot-api-server) you trust: it receives the token and can act as every connected user. | `CONFIG_TELEGRAM_SERVER_URL` |
| `telegram.webUiUrl` | Unset | Address of this web UI. Adds a button to bot messages that opens it. | `CONFIG_TELEGRAM_WEB_UI_URL` |
| `telegram.actions.view` | `false` | Lets connected users list and search decisions and alerts. The other actions need it. | `CONFIG_TELEGRAM_ACTIONS_VIEW` |
| `telegram.actions.deleteDecisions` | `false` | Lets administrators and operators delete decisions. | `CONFIG_TELEGRAM_ACTIONS_DELETE_DECISIONS` |
| `telegram.actions.addDecisions` | `false` | Lets administrators add bans. | `CONFIG_TELEGRAM_ACTIONS_ADD_DECISIONS` |
| `telegram.actions.deleteAlerts` | `false` | Lets administrators delete alerts, including their decisions. | `CONFIG_TELEGRAM_ACTIONS_DELETE_ALERTS` |
| `telegram.linkExpiry.localDays` | `90` | Days after the last web UI sign-in until the Telegram access of a local account pauses, up to `3650`, or `never`. | `CONFIG_TELEGRAM_LINK_EXPIRY_LOCAL_DAYS` |
| `telegram.linkExpiry.ssoDays` | `90` | The same for SSO accounts, up to `365`. | `CONFIG_TELEGRAM_LINK_EXPIRY_SSO_DAYS` |

### Audit log

User actions that change CrowdSec state (adding decisions, deleting decisions and alerts, and per-IP cleanup), data exports (`data.export`, with the exported types and counts, and for filtered exports the format, fields, and filters), and user management changes (`user.create`, `user.update`, `user.password-reset`, `user.mfa-reset`, `user.oidc-link`, `user.oidc-unlink`, `user.telegram-link`, `user.telegram-update`, `user.telegram-unlink`, `user.delete`), and changes to Discord (`discord.settings-update`), Telegram (`telegram.settings-update`), MQTT (`mqtt.settings-update`) and CrowdSec CTI settings (`cti.settings-update`), without the token, password or key, are recorded as single `[audit]` lines in the application log, as are sign-ins (`user.login`). Each entry is a JSON object with the timestamp, acting user and role, action, target (IP, range, or entity IDs), and outcome:

```
[audit] {"time":"2026-08-17T01:30:00.000Z","user":"tommy","role":"admin","action":"decision.add","ip":"192.0.2.10","type":"ban","scenario":"manual/web-ui","duration":"4h","reason":"manual","instances":["CrowdSec"],"outcome":"success"}
```

`user.login` entries name the account that signed in, or the username that was tried, with the `method` (`password`, `passkey`, or `oidc`). Failed sign-ins have the outcome `failure` and a `reason`: `invalid-credentials`, `invalid-totp`, `throttled`, `disabled`, `verification-failed` (passkey), `oidc-only` (a passkey of an SSO-only account), `denied` (no configured OIDC group matched), or `failed` (the OIDC sign-in could not be completed). Asking for the authenticator code is not a failure, and session refreshes are not sign-ins:

```
[audit] {"time":"2026-08-17T01:29:12.000Z","user":"tommy","role":"admin","action":"user.login","outcome":"success","method":"oidc","target_user_id":3}
```

Actions made through the [Telegram bot](#telegram-bot) name the connected web UI user and have `"source":"telegram"`.

Outcomes are `success`, `partial`, `failure`, or `queued`. Alert deletions handled by the persistent deletion queue are recorded as `queued`, because CrowdSec may complete them after the HTTP request returns. Multi-target actions include `target_results` or `instance_results` so successful, failed, and queued targets remain distinguishable. The Alerts page sends large deletions in batches of 2,000 alerts, and each batch has its own audit entry.

| YAML field | Default | Purpose | Environment override |
| --- | --- | --- | --- |
| `audit.enabled` | `true` | Writes audit entries for user actions to the application log, whatever `server.logLevel` is. | `CONFIG_AUDIT_ENABLED` |
| `audit.logFile` | Unset | Also appends audit entries as JSON lines to this file. | `CONFIG_AUDIT_LOG_FILE` |

### Alert handling

Omitting `crowdsec.alertFilters` uses the standard non-CAPI feed. Setting any explicit filter field enables explicit filtering.

| YAML field | Default | Purpose | Environment override |
| --- | --- | --- | --- |
| `crowdsec.simulationsEnabled` | `false` | Includes simulation-mode alerts and decisions. | `CONFIG_CROWDSEC_SIMULATIONS_ENABLED` |
| `crowdsec.alertFilters.includeOrigins` | `[]` | Keeps alerts matching these exact origins. | `CONFIG_CROWDSEC_ALERT_FILTERS_INCLUDE_ORIGINS` or `CONFIG_CROWDSEC_ALERT_FILTERS_INCLUDE_ORIGINS_<INDEX>` |
| `crowdsec.alertFilters.excludeOrigins` | `[]` | Drops alerts matching these exact origins. | `CONFIG_CROWDSEC_ALERT_FILTERS_EXCLUDE_ORIGINS` or `CONFIG_CROWDSEC_ALERT_FILTERS_EXCLUDE_ORIGINS_<INDEX>` |
| `crowdsec.alertFilters.includeCapi` | `false` | Adds the Central API/community-blocklist feed. | `CONFIG_CROWDSEC_ALERT_FILTERS_INCLUDE_CAPI` |
| `crowdsec.alertFilters.includeOriginEmpty` | `false` | Keeps empty-origin alerts with explicit include filters. | `CONFIG_CROWDSEC_ALERT_FILTERS_INCLUDE_ORIGIN_EMPTY` |
| `crowdsec.alertFilters.excludeOriginEmpty` | `false` | Drops alerts whose effective origin is empty. | `CONFIG_CROWDSEC_ALERT_FILTERS_EXCLUDE_ORIGIN_EMPTY` |
| `crowdsec.alertFilters.legacy.origins` | `[]` | Compatibility origin allowlist; `CAPI` enables the CAPI feed. | `CONFIG_CROWDSEC_ALERT_FILTERS_LEGACY_ORIGINS` or `CONFIG_CROWDSEC_ALERT_FILTERS_LEGACY_ORIGINS_<INDEX>` |
| `crowdsec.alertFilters.legacy.extraScenarios` | `[]` | Compatibility list of additional scenarios. | `CONFIG_CROWDSEC_ALERT_FILTERS_LEGACY_EXTRA_SCENARIOS` or `CONFIG_CROWDSEC_ALERT_FILTERS_LEGACY_EXTRA_SCENARIOS_<INDEX>` |

### Manual decisions

The Add Decision form always offers `manual/web-ui` and selects it by default. With no other scenarios available, the scenario field is hidden and `manual/web-ui` is used; additional scenarios turn it into a dropdown. Admins can also add and remove scenarios under **Settings → General → Manual decisions**; those are stored in the database, offered for every instance on top of the configured list, and take effect without a restart. Scenarios from `config.yaml` or `CONFIG_` variables are shown there as read-only. When **All instances** targets instances with different lists, only `manual/web-ui` is used and the field is hidden. These lists only shape the form: `POST /api/decisions` accepts any `author/name` scenario. If `crowdsec.alertFilters.legacy.extraScenarios` is used to show manual decisions, add the configured scenarios there too.

The form starts with a duration of `4h`. Admins can change that default under **Settings → General → Manual decisions**; it applies to the Decisions, Alerts, and Statistics pages without a restart, and to `POST /api/decisions` requests that send no duration. Setting `crowdsec.manualDecisions.defaultDuration` locks it in Settings. Statistics suggests longer bans for IPs that returned after a remediation (`7d`) and for network ranges (`24h`); a longer default replaces those too. The form also offers one-click durations (1h, 4h, 24h, 7d, 30d, and the default), and any other value can still be typed in.

CrowdSec LAPI does not check allowlists for decisions sent with an alert, which is how the Web UI adds them. Like `cscli decisions add`, the Web UI therefore checks the target instances' allowlists first and refuses an allowlisted IP or range until **Bypass allowlist** is confirmed. Instances whose LAPI predates allowlists (CrowdSec 1.6.5) or cannot be checked do not block the decision.

| YAML field | Default | Purpose | Environment override |
| --- | --- | --- | --- |
| `crowdsec.manualDecisions.scenarios` | `[]` | Additional `author/name` scenarios offered by the Add Decision form. | `CONFIG_CROWDSEC_MANUAL_DECISIONS_SCENARIOS` or `CONFIG_CROWDSEC_MANUAL_DECISIONS_SCENARIOS_<INDEX>` |
| `crowdsec.manualDecisions.defaultDuration` | Unset (`4h`, changeable in Settings) | Duration the Add Decision form starts with: a whole number above 0 followed by `s`, `m`, `h`, or `d`, such as `24h` or `7d`. Setting it locks the value in Settings. | `CONFIG_CROWDSEC_MANUAL_DECISIONS_DEFAULT_DURATION` |

### Global synchronization

Synchronization durations accept `ms`, `s`, `m`, `h`, or `d`, for example `500ms`, `30s`, `5m`, or `7d`. The `lookback` fields accept only `m`, `h`, or `d`.

| YAML field | Default | Purpose | Environment override |
| --- | --- | --- | --- |
| `crowdsec.sync.lookback` | `168h` | Imported history and retention window. Active decisions are imported and kept regardless of it. | `CONFIG_CROWDSEC_SYNC_LOOKBACK` |
| `crowdsec.sync.refreshInterval` | `1m` | Active refresh cadence; `0` or `manual` disables scheduling, and page reads refresh the data instead. | `CONFIG_CROWDSEC_SYNC_REFRESH_INTERVAL` |
| `crowdsec.sync.manualRefreshEnabled` | `false` | Enables manual refresh controls. | `CONFIG_CROWDSEC_SYNC_MANUAL_REFRESH_ENABLED` |
| `crowdsec.sync.idleRefreshInterval` | `10m` | Refresh cadence while the application is idle; `0` disables it. | `CONFIG_CROWDSEC_SYNC_IDLE_REFRESH_INTERVAL` |
| `crowdsec.sync.idleThreshold` | `2m` | Inactivity before idle refresh behavior begins. | `CONFIG_CROWDSEC_SYNC_IDLE_THRESHOLD` |
| `crowdsec.sync.requestTimeout` | `30s` | Timeout for individual LAPI requests. | `CONFIG_CROWDSEC_SYNC_REQUEST_TIMEOUT` |
| `crowdsec.sync.bouncerPropagationDelay` | `15s` | Grace period before deleting alerts owned by expired decisions. | `CONFIG_CROWDSEC_SYNC_BOUNCER_PROPAGATION_DELAY` |
| `crowdsec.sync.deletionQueueMaxAge` | `24h` | Stops retrying failed queued deletions after this age; `0` disables the limit. Failed deletions are retried every 30 seconds; while LAPI [refuses alert deletions](README.md#trusted-ips-for-alert-deletion) with `403`, the interval grows to up to one hour, or half of this age if that is shorter. Tombstones remain until the retention window passes. | `CONFIG_CROWDSEC_SYNC_DELETION_QUEUE_MAX_AGE` |
| `crowdsec.sync.metricsRequestTimeout` | `5s` | Default timeout for metrics endpoints. | `CONFIG_CROWDSEC_SYNC_METRICS_REQUEST_TIMEOUT` |
| `crowdsec.sync.heartbeatInterval` | `30s` | CrowdSec machine heartbeat cadence; `0` disables it. | `CONFIG_CROWDSEC_SYNC_HEARTBEAT_INTERVAL` |
| `crowdsec.sync.alertSyncChunk` | `12h` | Historical import window size. | `CONFIG_CROWDSEC_SYNC_ALERT_SYNC_CHUNK` |
| `crowdsec.sync.alertSyncMinChunk` | `15m` | Minimum retry window after a timed-out import. | `CONFIG_CROWDSEC_SYNC_ALERT_SYNC_MIN_CHUNK` |
| `crowdsec.sync.reconcileWindow` | `1h` | Fixed alert-history reconciliation window size. | `CONFIG_CROWDSEC_SYNC_RECONCILE_WINDOW` |
| `crowdsec.sync.reconcileRecentAge` | `24h` | Boundary between recent and older windows. | `CONFIG_CROWDSEC_SYNC_RECONCILE_RECENT_AGE` |
| `crowdsec.sync.reconcileRecentInterval` | `15m` | Reconciliation cadence for recent windows. | `CONFIG_CROWDSEC_SYNC_RECONCILE_RECENT_INTERVAL` |
| `crowdsec.sync.reconcileActiveInterval` | `5m` | Reconciliation cadence for windows with active decisions. | `CONFIG_CROWDSEC_SYNC_RECONCILE_ACTIVE_INTERVAL` |
| `crowdsec.sync.reconcileOldInterval` | `3h` | Reconciliation cadence for older windows. | `CONFIG_CROWDSEC_SYNC_RECONCILE_OLD_INTERVAL` |
| `crowdsec.sync.reconcileWindowsPerRefresh` | `2` | Maximum due windows processed per refresh. | `CONFIG_CROWDSEC_SYNC_RECONCILE_WINDOWS_PER_REFRESH` |
| `crowdsec.sync.bootstrapRetryDelay` | `30s` | Delay before the first retry of a failed initial sync. Each further failed attempt doubles the delay, up to 15 minutes (or this delay, if longer), with a small random reduction; a complete sync resets it. `0` retries immediately. | `CONFIG_CROWDSEC_SYNC_BOOTSTRAP_RETRY_DELAY` |
| `crowdsec.sync.bootstrapRetryEnabled` | `true` | Enables background retry after initial synchronization failure. | `CONFIG_CROWDSEC_SYNC_BOOTSTRAP_RETRY_ENABLED` |
| `crowdsec.sync.fullResyncOnStartup` | `false` | Re-imports the whole lookback on every start instead of resuming from the last successful synchronization of a persisted `cache.db`. | `CONFIG_CROWDSEC_SYNC_FULL_RESYNC_ON_STARTUP` |
| `crowdsec.sync.reconcileDecisionsBeyondLookback` | `false` | Also checks active decisions older than the lookback at the `reconcileActiveInterval` cadence, so decisions deleted in CrowdSec disappear without a restart. Otherwise they are only checked on startup and on a manual full refresh. Each check queries every alert with an active decision, which can be expensive with large blocklists. | `CONFIG_CROWDSEC_SYNC_RECONCILE_DECISIONS_BEYOND_LOOKBACK` |

### Instances and LAPI

- `<INDEX>` is zero-based.
- ID defaults to the index; name defaults to `Instance <INDEX>`; authentication type is inferred from credentials.
- Inferred values appear as comments in initial YAML unless compatibility requires an explicit identity.
- Explicit IDs use lowercase letters, digits, `_`, and `-`. Keep them stable after importing data.

> [!IMPORTANT]
> Configure exactly one credential shape:
> - Password auth: set `username` and `password`
> - mTLS auth: set `certFile` and `keyFile`
>
> `type` is optional and inferred from these fields. Set it explicitly to `none`, `password`, or `mtls` when desired. Do not mix password and mTLS credentials.
>
> Plaintext secrets are supported, but mounted secret files are recommended so credentials do not end up in source control, backups, or configuration-management logs.

| YAML field | Default | Purpose | Environment override |
| --- | --- | --- | --- |
| `instances` | One generated `default` instance | Configures one or more CrowdSec connections. | `CONFIG_INSTANCES` or `CONFIG_INSTANCES_<INDEX>_*` |
| `instances[].id` | Zero-based instance index | Stable database identity for the instance. `all` is reserved and rejected when several instances are configured. | `CONFIG_INSTANCES_<INDEX>_ID` |
| `instances[].name` | `Instance <INDEX>` | Unique display name. | `CONFIG_INSTANCES_<INDEX>_NAME` |
| `instances[].icon` | Unset | Optional short text or emoji shown in the selector. | `CONFIG_INSTANCES_<INDEX>_ICON` |
| `instances[].location` | Unset | Where the instance stands, as `latitude` and `longitude`. The dashboard map marks it in blue, and private, loopback, link-local, and shared (`100.64.0.0/10`) addresses it reports in alerts, decisions, and allowlists get this location and its country. | `CONFIG_INSTANCES_<INDEX>_LOCATION_LATITUDE`, `CONFIG_INSTANCES_<INDEX>_LOCATION_LONGITUDE` |
| `instances[].lapi` | Required | Complete LAPI connection object. | `CONFIG_INSTANCES_<INDEX>_LAPI` |
| `instances[].lapi.url` | Required (`http://crowdsec:8080` in starter config) | Absolute HTTP(S) LAPI base URL without credentials, a path, or a fragment. | `CONFIG_INSTANCES_<INDEX>_LAPI_URL` |
| `instances[].lapi.auth` | `type: none` | LAPI authentication object. | `CONFIG_INSTANCES_<INDEX>_LAPI_AUTH` |
| `instances[].lapi.auth.type` | Inferred from credentials | Optional authentication mode: `none`, `password`, or `mtls`. | `CONFIG_INSTANCES_<INDEX>_LAPI_AUTH_TYPE` |
| `instances[].lapi.auth.username` | Required for `password` | CrowdSec machine username. | `CONFIG_INSTANCES_<INDEX>_LAPI_AUTH_USERNAME` |
| `instances[].lapi.auth.password` | Required for `password` | CrowdSec machine password or secret reference. | `CONFIG_INSTANCES_<INDEX>_LAPI_AUTH_PASSWORD` or `CONFIG_INSTANCES_<INDEX>_LAPI_AUTH_PASSWORD_FILE` |
| `instances[].lapi.auth.certFile` | Required for `mtls` | Client certificate path. | `CONFIG_INSTANCES_<INDEX>_LAPI_AUTH_CERT_FILE` |
| `instances[].lapi.auth.keyFile` | Required for `mtls` | Client private-key path. | `CONFIG_INSTANCES_<INDEX>_LAPI_AUTH_KEY_FILE` |
| `instances[].lapi.tls` | Empty mapping | LAPI server-trust settings. | `CONFIG_INSTANCES_<INDEX>_LAPI_TLS` |
| `instances[].lapi.tls.caFile` | Unset | CA bundle used to verify the LAPI server. | `CONFIG_INSTANCES_<INDEX>_LAPI_TLS_CA_FILE` |
| `instances[].metrics` | `[]` | Zero or more metrics endpoints. | `CONFIG_INSTANCES_<INDEX>_METRICS` or `CONFIG_INSTANCES_<INDEX>_METRICS_<METRIC_INDEX>_*` |
| `instances[].manualDecisions` | Inherits global values | Per-instance Add Decision settings. | `CONFIG_INSTANCES_<INDEX>_MANUAL_DECISIONS` |
| `instances[].manualDecisions.scenarios` | Global `crowdsec.manualDecisions.scenarios` | Replaces the global scenario list for this instance; `[]` offers only `manual/web-ui`. | `CONFIG_INSTANCES_<INDEX>_MANUAL_DECISIONS_SCENARIOS` as a YAML list (indexed entries are not supported) |
| `instances[].sync` | Inherits global values | Per-instance synchronization overrides. | `CONFIG_INSTANCES_<INDEX>_SYNC` or `CONFIG_INSTANCES_<INDEX>_SYNC_*` |

### Metrics endpoints

- `<INDEX>` selects the instance; zero-based `<METRIC_INDEX>` selects its endpoint.
- Endpoint ID defaults to `<METRIC_INDEX>` and name to `Metrics <METRIC_INDEX>`.
- Endpoint icons are optional short text or emoji values and appear in the metrics source selector.
- Inferred values appear as comments in initial YAML.

| YAML field | Default | Purpose | Environment override |
| --- | --- | --- | --- |
| `instances[].metrics[].id` | Zero-based metrics index | Stable identifier unique within the instance. | `CONFIG_INSTANCES_<INDEX>_METRICS_<METRIC_INDEX>_ID` |
| `instances[].metrics[].name` | `Metrics <METRIC_INDEX>` | Display name. | `CONFIG_INSTANCES_<INDEX>_METRICS_<METRIC_INDEX>_NAME` |
| `instances[].metrics[].icon` | Unset | Optional short text or emoji icon. | `CONFIG_INSTANCES_<INDEX>_METRICS_<METRIC_INDEX>_ICON` |
| `instances[].metrics[].url` | Required | Absolute HTTP(S) Prometheus endpoint URL. | `CONFIG_INSTANCES_<INDEX>_METRICS_<METRIC_INDEX>_URL` |
| `instances[].metrics[].requestTimeout` | Global `5s` | Request timeout for this endpoint. | `CONFIG_INSTANCES_<INDEX>_METRICS_<METRIC_INDEX>_REQUEST_TIMEOUT` |
| `instances[].metrics[].auth` | `type: none` | Complete metrics authentication object. | `CONFIG_INSTANCES_<INDEX>_METRICS_<METRIC_INDEX>_AUTH` |
| `instances[].metrics[].auth.type` | Inferred from credentials | Optional authentication mode: `none`, `basic`, or `bearer`. | `CONFIG_INSTANCES_<INDEX>_METRICS_<METRIC_INDEX>_AUTH_TYPE` |
| `instances[].metrics[].auth.username` | Required for `basic` | Basic-auth username. | `CONFIG_INSTANCES_<INDEX>_METRICS_<METRIC_INDEX>_AUTH_USERNAME` |
| `instances[].metrics[].auth.password` | Required for `basic` | Basic-auth password or secret reference. | `CONFIG_INSTANCES_<INDEX>_METRICS_<METRIC_INDEX>_AUTH_PASSWORD` or `CONFIG_INSTANCES_<INDEX>_METRICS_<METRIC_INDEX>_AUTH_PASSWORD_FILE` |
| `instances[].metrics[].auth.token` | Required for `bearer` | Bearer token or secret reference. | `CONFIG_INSTANCES_<INDEX>_METRICS_<METRIC_INDEX>_AUTH_TOKEN` or `CONFIG_INSTANCES_<INDEX>_METRICS_<METRIC_INDEX>_AUTH_TOKEN_FILE` |
| `instances[].metrics[].tls` | Empty mapping | Metrics TLS settings. | `CONFIG_INSTANCES_<INDEX>_METRICS_<METRIC_INDEX>_TLS` |
| `instances[].metrics[].tls.caFile` | Unset | CA bundle used to verify the metrics server. | `CONFIG_INSTANCES_<INDEX>_METRICS_<METRIC_INDEX>_TLS_CA_FILE` |
| `instances[].metrics[].tls.certFile` | Unset | Optional metrics client certificate; requires `keyFile`. | `CONFIG_INSTANCES_<INDEX>_METRICS_<METRIC_INDEX>_TLS_CERT_FILE` |
| `instances[].metrics[].tls.keyFile` | Unset | Optional metrics client private key; requires `certFile`. | `CONFIG_INSTANCES_<INDEX>_METRICS_<METRIC_INDEX>_TLS_KEY_FILE` |

### Per-instance synchronization overrides

Every field inherits its corresponding global value when omitted.

| YAML field | Default | Purpose | Environment override |
| --- | --- | --- | --- |
| `instances[].sync.lookback` | Global `168h` | History and retention window for this instance: what is imported, shown, and kept. Views of several instances show each one within its own window. Active decisions are imported and kept regardless of it. | `CONFIG_INSTANCES_<INDEX>_SYNC_LOOKBACK` |
| `instances[].sync.refreshInterval` | Global `1m` | Active refresh cadence. Also takes precedence over the interval chosen in the UI. | `CONFIG_INSTANCES_<INDEX>_SYNC_REFRESH_INTERVAL` |
| `instances[].sync.idleRefreshInterval` | Global `10m` | Idle refresh cadence; `0` disables it. | `CONFIG_INSTANCES_<INDEX>_SYNC_IDLE_REFRESH_INTERVAL` |
| `instances[].sync.idleThreshold` | Global `2m` | Time without requests to the application before this instance is refreshed at the idle cadence. | `CONFIG_INSTANCES_<INDEX>_SYNC_IDLE_THRESHOLD` |
| `instances[].sync.requestTimeout` | Global `30s` | LAPI request timeout. | `CONFIG_INSTANCES_<INDEX>_SYNC_REQUEST_TIMEOUT` |
| `instances[].sync.heartbeatInterval` | Global `30s` | Machine heartbeat cadence. | `CONFIG_INSTANCES_<INDEX>_SYNC_HEARTBEAT_INTERVAL` |
| `instances[].sync.alertSyncChunk` | Global `12h` | Historical import window size. | `CONFIG_INSTANCES_<INDEX>_SYNC_ALERT_SYNC_CHUNK` |
| `instances[].sync.alertSyncMinChunk` | Global `15m` | Minimum retry window. | `CONFIG_INSTANCES_<INDEX>_SYNC_ALERT_SYNC_MIN_CHUNK` |
| `instances[].sync.reconcileWindow` | Global `1h` | Reconciliation window size. | `CONFIG_INSTANCES_<INDEX>_SYNC_RECONCILE_WINDOW` |
| `instances[].sync.reconcileRecentAge` | Global `24h` | Recent-window age boundary. | `CONFIG_INSTANCES_<INDEX>_SYNC_RECONCILE_RECENT_AGE` |
| `instances[].sync.reconcileRecentInterval` | Global `15m` | Recent-window reconciliation cadence. | `CONFIG_INSTANCES_<INDEX>_SYNC_RECONCILE_RECENT_INTERVAL` |
| `instances[].sync.reconcileActiveInterval` | Global `5m` | Active-decision reconciliation cadence. | `CONFIG_INSTANCES_<INDEX>_SYNC_RECONCILE_ACTIVE_INTERVAL` |
| `instances[].sync.reconcileOldInterval` | Global `3h` | Older-window reconciliation cadence. | `CONFIG_INSTANCES_<INDEX>_SYNC_RECONCILE_OLD_INTERVAL` |
| `instances[].sync.reconcileWindowsPerRefresh` | Global `2` | Due-window budget per refresh. | `CONFIG_INSTANCES_<INDEX>_SYNC_RECONCILE_WINDOWS_PER_REFRESH` |
| `instances[].sync.bootstrapRetryDelay` | Global `30s` | Initial-sync retry delay of this instance, with the same backoff as the global one. While no instance is loaded yet, the shortest delay retries all of them. | `CONFIG_INSTANCES_<INDEX>_SYNC_BOOTSTRAP_RETRY_DELAY` |
| `instances[].sync.bootstrapRetryEnabled` | Global `true` | Enables background initial-sync retry. | `CONFIG_INSTANCES_<INDEX>_SYNC_BOOTSTRAP_RETRY_ENABLED` |
| `instances[].sync.bouncerPropagationDelay` | Global `15s` | Alert-deletion grace period. | `CONFIG_INSTANCES_<INDEX>_SYNC_BOUNCER_PROPAGATION_DELAY` |

## Multiple CrowdSec instances

Use zero-based `CONFIG_INSTANCES_<INDEX>_*` overrides to define each instance. Indexes must be contiguous, starting at `0`.

```yaml
services:
  crowdsec-web-ui:
    image: ghcr.io/theduffman85/crowdsec-web-ui:latest
    environment:
      CONFIG_INSTANCES_0_ID: eu-prod
      CONFIG_INSTANCES_0_NAME: EU Production
      CONFIG_INSTANCES_0_LAPI_URL: http://crowdsec-eu:8080
      CONFIG_INSTANCES_0_LAPI_AUTH_USERNAME: crowdsec-web-ui
      CONFIG_INSTANCES_0_LAPI_AUTH_PASSWORD_FILE: /run/secrets/eu-lapi-password
      CONFIG_INSTANCES_0_METRICS_0_ID: lapi
      CONFIG_INSTANCES_0_METRICS_0_NAME: EU LAPI
      CONFIG_INSTANCES_0_METRICS_0_URL: http://crowdsec-eu:6060/metrics

      CONFIG_INSTANCES_1_ID: us-prod
      CONFIG_INSTANCES_1_NAME: US Production
      CONFIG_INSTANCES_1_LAPI_URL: http://crowdsec-us:8080
      CONFIG_INSTANCES_1_LAPI_AUTH_USERNAME: crowdsec-web-ui
      CONFIG_INSTANCES_1_LAPI_AUTH_PASSWORD_FILE: /run/secrets/us-lapi-password

      # For mTLS, replace instance 1's URL and password credentials above with:
      # CONFIG_INSTANCES_1_LAPI_URL: https://crowdsec-us:8080
      # CONFIG_INSTANCES_1_LAPI_AUTH_TYPE: mtls
      # CONFIG_INSTANCES_1_LAPI_AUTH_CERT_FILE: /certs/us-client-cert.pem
      # CONFIG_INSTANCES_1_LAPI_AUTH_KEY_FILE: /run/secrets/us-client-key.pem
      # CONFIG_INSTANCES_1_LAPI_TLS_CA_FILE: /certs/us-ca.pem
    volumes:
      - ./secrets/eu-lapi-password:/run/secrets/eu-lapi-password:ro
      - ./secrets/us-lapi-password:/run/secrets/us-lapi-password:ro
      # Mount these files when using the commented mTLS configuration:
      # - ./certs/us-client-cert.pem:/certs/us-client-cert.pem:ro
      # - ./secrets/us-client-key.pem:/run/secrets/us-client-key.pem:ro
      # - ./certs/us-ca.pem:/certs/us-ca.pem:ro
```

- Use indexed variables for every instance in a multi-instance setup; reserve the `CONFIG_INSTANCE_*` shorthand for single-instance deployments.
- Each instance needs a stable ID, unique display name, LAPI URL, and one authentication method.
- Add metrics endpoints with `CONFIG_INSTANCES_<INDEX>_METRICS_<METRIC_INDEX>_*`.
- Mount password files read-only. When using the optional mTLS configuration, mount its private keys and certificates read-only as well, then restart the container.

### YAML alternative

Add entries to the top-level `instances` array. Each entry defines one LAPI connection and zero or more metrics endpoints.

```yaml
instances:
  - id: eu-prod
    name: EU Production
    icon: 🇪🇺
    lapi:
      url: http://crowdsec-eu:8080
      auth:
        type: password
        username: crowdsec-web-ui
        password:
          file: /run/secrets/eu-lapi-password

    metrics:
      - id: lapi
        name: EU LAPI
        icon: 🧠
        url: http://crowdsec-eu:6060/metrics
        auth:
          type: bearer
          token:
            file: /run/secrets/eu-metrics-token

      - id: edge-engine
        name: EU Edge Engine
        icon: 🛡️
        url: http://crowdsec-edge:6060/metrics

    sync:
      requestTimeout: 45s
      alertSyncChunk: 6h

  - id: us-prod
    name: US Production
    icon: 🇺🇸
    lapi:
      url: http://crowdsec-us:8080
      auth:
        type: password
        username: crowdsec-web-ui
        password:
          file: /run/secrets/us-lapi-password
      # For mTLS, replace url and auth above with:
      # url: https://crowdsec-us:8080
      # auth:
      #   type: mtls
      #   certFile: /run/secrets/us-client-cert
      #   keyFile: /run/secrets/us-client-key
      # tls:
      #   caFile: /run/secrets/us-ca
```

### Configuration rules

- Instance and endpoint IDs are unique, URL-safe, and immutable database identities. They are 1–63 characters long, start with a lowercase letter or digit, use only lowercase letters, digits, `_`, or `-`, and must never be reused for another LAPI.
- Display names are unique but editable. `icon` accepts up to eight Unicode code points of text or emoji without control characters. Instances without an icon use colored squares.
- Password secrets accept a direct value or exactly one `env`/`file` source. mTLS requires both `certFile` and `keyFile`; `tls.caFile` controls server trust.
- Metrics authentication supports `none`, `basic`, and `bearer`; metrics TLS supports `caFile` plus an optional complete client certificate/key pair.
- Embedded URL credentials, URL fragments, ambiguous secret sources, partial certificate pairs, unreadable files, and TLS verification bypasses fail validation. LAPI base URLs also reject paths.
- Prefer mounted secret files. Restart after configuration, certificate, or secret changes.

### Multi-instance behavior

| Area | Behavior |
| --- | --- |
| Dashboard, Statistics, Alerts, Decisions | Choose one instance or **All instances** in the sidebar |
| Metrics | Defaults to **Combined** when the selection includes multiple endpoints. You can also select an individual endpoint. |
| Allowlists | **All instances** groups allowlists by name and marks entries missing on some instances |
| Add decision / clean IP | With **All instances** selected, the action runs against every LAPI and reports partial failures. Adding a decision requires an explicit bypass if any target instance allowlists the value. |
| Row deletion | Uses the row's owning instance; numeric upstream IDs are never broadcast |
| Access | Operators and read-only users can be limited to some instances; see [Instance access](#instance-access) |

## Accounts and access

Authentication covers the browser UI and protected APIs. Both [health endpoints](DEPLOYMENT.md#health-check) are public.

| `auth.enabled` | Behavior |
| --- | --- |
| `auto` | Enables authentication for new databases; preserves the state of migrated databases |
| `true` | Requires authentication and initial administrator setup |
| `false` | Disables authentication; this deployment setting is not available in the UI |

### Local accounts

- Password changes and passkey registration/removal under **Settings → Profile**. A new password must differ from the current one.
- Optional TOTP enrollment through a QR code, mobile setup link, or manual key.
- An enrolled TOTP seed overrides the optional base32 `auth.totpSeed` fallback.
- Enabling or disabling TOTP signs out the account's other sessions. Disabling it requires a current authenticator code.
- Local sessions last up to 30 days. Logging out revokes the session on the server, so a copied session cookie stops working too.
- Administrators can disable password login under **Settings → Authentication**, or pin it from deployment config:

```yaml
auth:
  passwordLogin:
    enabled: false # CONFIG_AUTH_PASSWORD_LOGIN_ENABLED=false
```

When `auth.passwordLogin.enabled` is set, it overrides the Settings value and the toggle is shown as managed by configuration. Removing it restores the last value saved in Settings. To avoid a lockout, `false` only takes effect while OIDC or an administrator's passkey is configured; otherwise password login stays enabled and a warning is logged. Password hashes are kept, so setting `enabled: true` and restarting restores password login if the identity provider is unreachable.

### Personal settings

Use **Settings → Profile** to choose your language, theme, and which of the Statistics, Metrics, and Allowlists links appear in the sidebar. Display preferences follow your account across browsers. With dashboard authentication disabled, the browser stores the theme locally. **Profile** remains editable in read-only mode.

Local accounts can also manage their password, TOTP, passkeys, and, when OIDC is configured, their [linked SSO identity](#linking-local-and-sso-sign-in). When an administrator has turned on [Telegram bot](#telegram-bot) actions, every user can connect their Telegram account here.

Operators and read-only users see only **Profile**. Administrators also see **General**, **Authentication**, **Users**, **Integrations**, **Branding**, and **Export**. In deployment-wide read-only mode, administrators can still view **Users** but cannot edit accounts.

### Users

Administrators manage accounts under **Settings → Users**:

- Create local users with a username, an initial password, and the `admin`, `operator`, or `read-only` role. Each role has the same permissions as OIDC users in the matching group:
  - `read-only` users can view data and keep their own preferences, saved filters, and dismissed findings.
  - `operator` users can also delete single decisions, for example to unblock an IP after a false positive. They cannot add decisions, delete alerts, run bulk deletions or per-IP cleanups, or change application-wide settings.
  - `admin` users have full access.
- Change a local user's role, or disable and re-enable the account. Disabling ends the user's sessions.
- With several CrowdSec instances, limit an operator or read-only account to some of them. See [Instance access](#instance-access).
- Reset a local user's password. By default, the user must choose a new password at the next password sign-in before using anything else; new users start the same way.
- Reset a local user's TOTP and passkeys, for example after a lost phone. The user's sessions end and both can be set up again.
- Delete users. OIDC users are listed after their first sign-in; their role comes from the identity provider, so they can only be deleted. A deleted OIDC user is added again on the next sign-in if the identity provider still allows it. An OIDC user the group settings deny is shown as read-only and no longer counts as an administrator until an allowed sign-in restores the role.
- Remove the SSO link of an account shown as **Local + SSO**. These accounts are managed like local accounts, and the local sign-in stays.
- Disconnect a user's [Telegram account](#telegram-bot), shown by a **Telegram** badge.

Each user shows the time and method (password, passkey, or SSO) of the last completed sign-in. Sign-ins from before this was recorded are not known, so these accounts show no sign-in until the next one.

Administrators cannot change, disable, or delete their own account there, and the last active administrator cannot be demoted, disabled, or deleted. While passkeys are the only sign-in method (password login disabled, no OIDC), changes that would leave no enabled administrator with a passkey are rejected. A user with a pending password change cannot register passkeys or set up TOTP until the password is changed. Changes are written to the [audit log](#audit-log).

#### Instance access

With more than one CrowdSec instance configured, administrators can limit a local operator or read-only account to some instances: open the account's actions menu in **Settings → Users** and choose **Instance access**, or choose the instances when creating the account. New accounts see every instance until you limit them. Only **All instances** removes the limit: an account limited to instances that happen to be all of them today does not get instances added later.

A limited account sees only its instances, everywhere: lists, searches, Quick Filters, counts, the Dashboard and map, Statistics, Metrics, allowlists, notifications, and live updates. In the protected APIs, other instances stay hidden, including their names and IDs; a request that names one gets the same `404` as an unknown instance. The public LAPI readiness check (`/api/health/lapi`, see [Health check](DEPLOYMENT.md#health-check)) is outside this limit: it lists the ID, name, and connection status of every configured instance to anyone who can reach it. Operators can only delete decisions on their own instances. Notifications about several instances appear only when all of them belong to the account, and notifications without an instance, such as update notices, are not shown. Notification channels and rules are not shown to limited accounts.

- Administrators always see every instance.
- A change takes effect on the account's next request. An open page receives updates for the instances it had when it loaded until it is reloaded.
- An account limited only to instances that were later removed from the configuration can sign in, but sees a page asking it to contact an administrator. Its **Instance access** stays available in **Settings → Users**, even with a single instance left.
- A limit stays a limit when instances are removed: an account whose instances are the only ones left still does not see notification channels, rules, or notifications without an instance.
- The limit applies to every sign-in of the account, including SSO on a linked account. OIDC users without a local account are not limited yet.
- Read state of notifications is shared between users. A limited user can only mark the notifications they see as read.

### OIDC

Configure OIDC in Settings or YAML. Fields set in YAML are locked in Settings; see [Settings managed by configuration](#settings-managed-by-configuration).

```yaml
auth:
  enabled: true
  oidc:
    issuerUrl: https://idp.example.com/application/o/crowdsec-web-ui/
    clientId: crowdsec-web-ui
    clientSecret:
      file: /run/secrets/oidc_client_secret
    scope: openid profile email
    groupsClaim: groups
    adminGroups: [crowdsec-admins, secops]
    operatorGroups: [crowdsec-operators]
    readOnlyGroups: [crowdsec-viewers]
    unmatchedRole: deny
    endSession: true
    backchannelLogout: true
    autoLogin: false
```

#### Callback URL

Register this callback URI with the identity provider.

```text
https://<crowdsec-web-ui-host>/api/auth/oidc/callback
```

#### Requirements and roles

- The callback must exactly match the public scheme, host, port, and base path. For `basePath: /crowdsec`, use `https://<host>/crowdsec/api/auth/oidc/callback`.
- Reverse proxies must forward `Host` or `X-Forwarded-Host` and `X-Forwarded-Proto`.
- Include `openid` in the requested scopes. Add provider-specific scopes such as `groups` only when required.
- Admin-group matches have full access; operator-group matches can also delete single decisions; read-only-group matches can view data and keep permitted preferences; unmatched users follow `auth.oidc.unmatchedRole` (`deny` by default). A user in several groups gets the role with the most access.
- Set an unmatched fallback role only when every user who can sign in should receive it.
- `ui.readOnly: true` overrides all roles for the deployment. It blocks CrowdSec writes, refresh changes, notification destination/rule management, test sends, and notification deletion. Personal preferences under **Profile** (language, theme, and Statistics, Metrics and Allowlists sidebar visibility) and marking notifications read remain available. This is not per-user RBAC.
- Identities use stable issuer and subject claims. Username collisions with local accounts remain separate.
- Sessions have a 24-hour absolute lifetime. OIDC-only users cannot add local passkeys; password-backed local accounts retain passkey support.
- Signing in on another device keeps existing SSO sessions. They follow the role from the latest SSO sign-in, also while a page is open. A denied sign-in ends them.
- Existing OIDC rows migrate on their next successful SSO login, which ends their earlier sessions.
- If the provider cannot be reached, local sign-in keeps working and SSO comes back without a restart once the provider responds.

#### Logout

With `auth.oidc.endSession: true` or the matching Settings toggle, logging out of the dashboard also ends the SSO user's session at the identity provider (OpenID Connect RP-initiated logout), so the next SSO sign-in asks for credentials again. It is off by default because the provider may reject the redirect until the URI below is registered. Installations that already used OIDC when upgrading keep the earlier default of on unless the configuration or Settings sets a value. This requires the provider to advertise an `end_session_endpoint`; otherwise only the dashboard session is cleared. Register this post-logout redirect URI with the identity provider:

```text
https://<crowdsec-web-ui-host>/login
```

Include the base path when one is configured, for example `https://<host>/crowdsec/login`. Leave it off to only clear the dashboard session.

#### Back-channel logout

To end dashboard sessions when a user signs out at the identity provider, enable `auth.oidc.backchannelLogout` or the matching Settings toggle and register this back-channel logout URI with the provider (OpenID Connect Back-Channel Logout):

```text
https://<crowdsec-web-ui-host>/api/auth/oidc/backchannel-logout
```

Include the base path when one is configured. While the setting is off, logout notifications are rejected. The provider must be able to reach the dashboard directly, and logout tokens must be signed with a key from the provider's JWKS or, for HMAC tokens, with the client secret. A logout token with a session ID (`sid`) ends only the sessions from that provider sign-in, even when it also names the user (`sub`); if it names the user, it also ends that user's sessions that carry no `sid`, such as sessions from before the upgrade. Without `sid`, it ends all dashboard sessions for the named user. Repeated notifications with the same issuer and token ID (`jti`) are acknowledged without revoking later sign-ins; this protection survives restarts.

#### Auto-login

With `auth.oidc.autoLogin: true` or the matching Settings toggle, the login page redirects straight to the identity provider. It only applies while OIDC is configured and password login is disabled; otherwise the setting stays inactive and the server logs why. After a logout, the login page is shown once instead of redirecting, so users are not signed straight back in. Open `/login?local=1` to reach the login page anyway, for example to sign in with a passkey.

#### Linking local and SSO sign-in

A local account can also sign in with one SSO identity, so a single account has both sign-in methods and local sign-in stays available during an identity provider outage. The strictest setup is still a separate emergency account that is not linked to anything; linking is for when you want one account per person.

**To link an account**, sign in with your password or a passkey and open **Settings → Profile → Single sign-on → Link SSO identity**. After you sign in at the identity provider, the dashboard shows the identity it received and asks for your password and, if enabled, your authenticator code. Identities are matched by issuer and subject (`iss` + `sub`), never by username or email. An identity the group settings deny cannot be linked. Confirming only applies to the identity on screen: if a newer attempt in another tab replaced it, nothing is linked and you start again.

If the identity already has a separate SSO account, such as `admin#oidc-1a2b3c4d5e`, confirming the link merges it into the local account and removes it. Its saved search filters move over, unless the local account already has a filter with that name. Its display preferences and recent filters are dropped in favor of the local account's. A disabled SSO account is not merged; delete it first if that person should have access again.

**What each sign-in method can do on a linked account:**

- Password and passkey sessions use the local role set under **Settings → Users**. Nothing from the identity provider changes it, ends those sessions, or blocks that sign-in. A local username is never renamed.
- SSO sessions use the role from the identity provider, last updated at SSO sign-in. A denied identity loses SSO access only, and its SSO role is cleared until an allowed sign-in restores it. SSO sessions cannot change the password, TOTP, passkeys, or the link.
- Disabling or deleting the account applies to both sign-in methods. So do local credential changes and resets, which end all of the account's sessions.
- Last-administrator checks count either role, but the SSO role only while its issuer is still the configured one and the provider has not denied the identity. Unlinking is refused when the account's SSO role is the last administrator access.

**Removing someone from the identity provider does not remove their local password.** The dashboard cannot detect this until they try to use SSO, so also disable their account under **Settings → Users**.

The same section shows whether the provider is reachable, checked when the page loads and reused for up to 30 seconds. **Provider unavailable** is temporary and leaves the link in place, while **Provider changed** means the configured issuer is no longer the one the identity came from.

**To unlink an account**, use the same section with your password and authenticator code, or **Remove SSO link** as another administrator. This ends the account's sessions, and the next SSO sign-in creates a separate account again. If the identity provider's issuer changes, existing links stop working; local sign-in keeps working, and each account has to be unlinked and linked again.

**Linking existing accounts by username** (**Settings → Authentication**, or `auth.oidc.autoLinkUsername: true`) is off by default and meant for migrations. While it is on, an allowed SSO sign-in links automatically to an enabled local account with exactly the same `preferred_username`, and merges any separate SSO account of that identity, without asking for the local password. Accounts already linked, accounts created while the setting is on, and accounts that were unlinked are left out. These links are logged as warnings and marked **Linked by username (unverified)**.

Usernames from a provider can change and are not proof of ownership, so only turn this on when your provider controls them, and turn it off after migrating. Anyone who gets a matching username at the provider is linked to that account, although they only get their SSO role and none of its local credentials. Such a mix-up keeps the real owner's identity out until an administrator removes the link.

## Monitoring and display

### Prometheus Metrics Page

- Reads a configured raw CrowdSec Prometheus endpoint. The Web UI does not configure one by default; CrowdSec normally exposes its local scrape at `http://127.0.0.1:6060/metrics`.
- Shows remediation-component and log-processor LAPI activity, AppSec, AppSec bot detection, parsers and datasources, scenarios, LAPI latency, parsing time, and whitelist hits. Log-processor activity uses `POST /v1/alerts`; CrowdSec builds that expose an exact last-heartbeat timestamp also provide the processor health badge.
- When the current instance scope has multiple endpoints, **Combined** is selected by default. Headline totals sum successful sources, detailed rows retain their instance and endpoint, and unavailable endpoints produce a partial-data warning instead of hiding healthy sources.
- Combined counters are cumulative across processes that may have different start times. Configuring the same Prometheus scrape more than once counts it more than once; endpoint roles and automatic duplicate detection are not applied.
- Alert and decision analytics remain on the main dashboard.

Enable full metrics in CrowdSec's `/etc/crowdsec/config.yaml`.

```yaml
prometheus:
  enabled: true
  level: full
  listen_addr: 127.0.0.1
  listen_port: 6060
```

For separate containers, bind `listen_addr: 0.0.0.0` on a trusted network, then configure the matching Web UI instance.

```yaml
environment:
  CONFIG_INSTANCE_METRICS_URL: http://crowdsec:6060/metrics
```

| CrowdSec level | Result |
| --- | --- |
| `full` | All supported details, including per-machine, per-bouncer, and per-node metrics |
| `aggregated` | Less detail; omits those per-entity metrics |
| `none` | Disables metrics registration |

AppSec, bot-detection and latency sections appear only when CrowdSec emits those metrics. Bot detection shows the challenges served, submitted, solved and rejected per AppSec engine and the most frequent reasons; challenges are not counted as blocked AppSec requests. Time-window-only `rate()`/`increase()` metrics are intentionally omitted. See the [CrowdSec Prometheus documentation](https://docs.crowdsec.net/docs/next/observability/prometheus/).

### Branding

Administrators can replace the application name, logo, font, and colors from **Settings > Branding**. The name is used in the sidebar, browser tab title, web app manifest, sign-in and setup pages, TOTP issuer, passkey relying-party name, test and application update notifications, and the `{{event.app_name}}` webhook template variable. The logo replaces the sidebar, sign-in, and setup logos as well as the browser favicon and home screen icon.

- Names are limited to 60 characters; leave the field empty to restore `CrowdSec Web UI`.
- Logos may be PNG, JPEG, GIF, WebP, or SVG images up to 512 KB. The image type is detected from the file content, and SVG logos are served with a sandboxed Content Security Policy.
- An optional dark mode logo replaces the sidebar, sign-in, and setup logos while the dark theme is active. Without one, the main logo is used in both themes. The favicon and home screen icon always use the main logo.
- Colors can be set separately for light and dark mode: an accent color, from which the full accent palette is generated, and a neutral tone (gray, slate, zinc, neutral, or stone) for backgrounds, borders, and text. Dark mode uses the light mode colors unless it has its own. Status colors such as red for bans stay unchanged. The settings page previews both modes and warns when the accent has low contrast.
- The sidebar is dark in both modes by default. For each mode, it can be switched to a light sidebar or given its own background color; its text and icons adapt automatically. Dark mode does not inherit the light mode sidebar.
- The font applies to everyone, including the sign-in and setup pages. Choose **System default**, **Match language** (a font matching each user's interface language), or a preset: Inter, IBM Plex Sans (also KR, JP, Arabic, and Devanagari), Noto Sans SC, or Noto Sans TC. All preset fonts are served by the application itself and load only when used; nothing is requested from external font services. Characters a preset does not cover, such as Chinese or Arabic text with Inter, use the system font.
- The server injects the branded title, icons, and colors into the page shell, so the page is branded before JavaScript loads.
- Branding is stored in the application database and requires admin mode to change.

### CrowdSec CTI

With a CrowdSec CTI API key, the IP Inspector shows what CrowdSec knows about an address: its reputation, overall score, background noise, reported behaviors, classifications, and when it was first and last seen. Without a key, the [CrowdSec CTI link](#external-links) on the address still opens its page in the CrowdSec Console.

1. Create a key in the [CrowdSec Console](https://app.crowdsec.net) under **Settings → CTI API Keys**.
2. Enter it under **Settings → Integrations → CrowdSec CTI** and save. The web UI checks the key with CrowdSec first and stores it encrypted in `state.db`. You can also supply it through [configuration](#crowdsec-cti-settings).

- One key serves all users. Every address opened in the IP Inspector is looked up automatically, and [each key has a monthly quota](https://docs.crowdsec.net/u/console/ip_reputation/api_keys/): 120 lookups for a free key.
- Results are reused for 60 minutes, for all users. Opening the same address again within that time does not use the quota, and neither does a page refresh. **Reuse results for** in the same settings changes this, from 1 minute to 7 days, and also applies to results that are already there. They are kept in memory, so a restart clears them.
- After CrowdSec reports that a limit is reached, lookups pause for 5 minutes. After it rejects the key, they stop until the settings are saved again or the server restarts.
- Inspected public addresses are sent to CrowdSec at `cti.api.crowdsec.net`, which needs outbound HTTPS access. Private and reserved addresses are never sent.
- Until a key is set, the IP Inspector points administrators to this setting. **Don't show again** hides that for the signed-in user, or for everyone when sign-in is disabled.

### External links

Administrators manage the links under **Settings → Links** that open an alert, a decision, or a single value in another tool, such as a Grafana dashboard or an IP reputation lookup. Every user sees them in the places chosen under **Show on**: one link opens directly, several open a menu. Links are stored in the application database and apply to all users.

| Show on | Where the link appears |
| --- | --- |
| Alerts, Decisions | Row action on **Alerts** (also in the alert details) or **Decisions** |
| IP Inspector | On the inspected address |
| IP / Range, Location, AS | On that value in the alert details |
| Scenario | Beside scenario names on **Dashboard**, **Alerts**, **Decisions**, and **Statistics** |

Every link has a switch that disables it for everyone without deleting it.

Every installation has these default links. They can be edited, reordered, and disabled, but not deleted. **Reset to default** undoes the edits to a link; it does not change its position or whether it is enabled.

| Default link | Show on | URL |
| --- | --- | --- |
| CrowdSec CTI | IP / Range, IP Inspector | `https://app.crowdsec.net/cti/{{ip}}` |
| Map | Location | `https://www.google.com/maps?q={{latitude}},{{longitude}}` |
| AS Lookup | AS | `https://bgp.he.net/AS{{as_number}}` |
| CrowdSec Hub | Scenario | `https://app.crowdsec.net/hub/author/{{scenario_author}}/{{hub_type}}/{{scenario_name}}` |

A link is a URL template. Its placeholders are replaced with the values of the alert, decision, or inspected address:

| Placeholder | Value |
| --- | --- |
| `{{ip}}`, `{{range}}`, `{{value}}`, `{{scope}}` | Source IP address, IP range, source value, and scope (`Ip`, `Range`, ...). For decisions, they come from the decision value. |
| `{{country}}`, `{{as_number}}`, `{{as_name}}` | Source country code, AS number (alerts only), and AS name |
| `{{latitude}}`, `{{longitude}}` | Source coordinates (alerts only); empty when CrowdSec reports the position as unknown (`0, 0`) |
| `{{scenario}}`, `{{target}}`, `{{machine}}` | Scenario, target, and machine |
| `{{scenario_author}}`, `{{scenario_name}}`, `{{hub_type}}` | The two parts of a scenario such as `crowdsecurity/ssh-bf`, and its CrowdSec Hub section: `scenarios` or `waf-rules`. `{{hub_type}}` is empty for names that are not in the Hub, such as `manual/web-ui`. |
| `{{instance}}`, `{{instance_name}}` | ID and name of the CrowdSec instance |
| `{{alert_id}}`, `{{decision_id}}` | Alert ID; decision ID (decisions only) |
| `{{from_ms}}`, `{{to_ms}}`, `{{from_s}}`, `{{to_s}}`, `{{from_iso}}`, `{{to_iso}}` | Time range in Unix milliseconds, Unix seconds, or ISO 8601 |

- An inspected address only fills `{{ip}}`, `{{value}}`, and `{{scope}}`, and a scenario on **Dashboard** or **Statistics** only the scenario placeholders. The instance is filled in as well when a single one is selected or only one is visible.
- The time range runs from the first to the last event of an alert, or from the creation of a decision, widened by the link's **time padding** (default 15 minutes) on both sides. A grouped session runs from when its first alert started to when its last alert ended, and `{{machine}}` is only filled in when all of its alerts come from the same machine.
- Values are URL-encoded, so they cannot change the structure of the URL. An IPv6 address in the host part is put in brackets.
- A link is not offered where a placeholder it uses has no value, for example `{{ip}}` on a decision for a country or `{{decision_id}}` on an alert.
- The URL must start with a scheme, such as `https://`. `javascript:`, `data:`, `vbscript:`, `file:`, and `blob:` links are rejected.
- With several instances, a link can be limited to some of them. Where a value covers several instances, such as on **Dashboard** with all instances selected, only links for all instances are offered. Users limited to some instances only see links for those instances.

Examples:

```text
https://grafana.example.com/d/crowdsec-logs/crowdsec?var-instance={{instance}}&var-ip={{ip}}&from={{from_ms}}&to={{to_ms}}
https://www.abuseipdb.com/check/{{ip}}
```

### Alert Source Filtering

Limit the local cache by origin when CrowdSec ingests automation, blocklists, or community feeds.

```yaml
crowdsec:
  alertFilters:
    includeOrigins: [crowdsec, cscli-import]
    excludeOrigins: [cscli]
    includeCapi: true
    includeOriginEmpty: true
    excludeOriginEmpty: false
```

| Origin | Source |
| --- | --- |
| `crowdsec` | Security-engine decisions |
| `cscli` | Manual `cscli decisions add` |
| `cscli-import` | `cscli decisions import` |
| `lists` | Imported list feeds |
| `CAPI` | Central API / community blocklist |

#### Behavior

- No explicit filters fetches the normal non-CAPI/non-lists feed.
- Includes are pushed upstream where possible. Generic excludes and empty-origin handling run locally because LAPI lacks those filters.
- `includeCapi: true` adds CAPI to the default feed; `includeOrigins: [CAPI]` selects only CAPI.
- If any origin is excluded, the whole alert is dropped.
- Origins prefer associated decisions, then blocklist/list source scopes for alerts without decisions.
- `includeOriginEmpty` retains origin-less alerts alongside includes; `excludeOriginEmpty` removes them.
- Because Decisions is built from synchronized alerts, filters also change which imported decisions appear.

### Long-term statistics

New installations collect statistics by default. Installations that existed before this feature keep it off until you enable it under **Settings → General → Statistics**, or configure:

```yaml
statistics:
  enabled: true
  retentionDays: 90
  jobInterval: 1h
  jobTimeBudget: 30s
```

| Setting | Default | Environment variable |
| --- | --- | --- |
| `statistics.enabled` | `true` for new installations, `false` for existing ones | `CONFIG_STATISTICS_ENABLED` |
| `statistics.retentionDays` | `90` (1–3650) | `CONFIG_STATISTICS_RETENTION_DAYS` |
| `statistics.jobInterval` | `1h` (5m–24h) | `CONFIG_STATISTICS_JOB_INTERVAL` |
| `statistics.jobTimeBudget` | `30s` (1s–60s) | `CONFIG_STATISTICS_JOB_TIME_BUDGET` |

Explicit YAML and environment settings lock the corresponding Settings controls. Other changes persist in `state.db` and apply without a restart.

The background job runs every `jobInterval` and works for at most `jobTimeBudget` per run. When a run ends with observations still pending, for example after a large blocklist import, the next run starts within a minute instead of waiting for the interval, until the backlog is processed. Only date ranges that include days with pending observations are marked as incomplete. If a run fails, pending observations are kept and the job retries at the next interval; the footer of the **Statistics** page shows a warning with the error.

#### Reading the statistics

- **Findings** highlight quiet machines, traffic spikes, recurring IPs, new scenarios, dominant networks, and gaps in remediation. Expand a finding to inspect individual IPs, ranges, or a machine's activity. **Ban all** and **Block all** skip allowlisted values unless you confirm a bypass.
- Hide a finding you have already dealt with through its eye icon, for good or for 30 days. It stays hidden when its counts change. Quiet machines, returning IPs, and wide scanners can only be hidden for 30 days, so that new activity or a later outage is not missed. Findings about AppSec in-band blocks can also be dismissed all at once. **Dismissed** below the list shows hidden findings that currently apply and restores them. Dismissed findings are stored with your account, or shared when dashboard authentication is disabled. With several instances, a finding dismissed under **All instances** is hidden everywhere; one dismissed on a single instance is only hidden there, except for findings about a machine, which are hidden in both views.
- Scenarios configured for manual decisions are excluded from findings about new scenarios and missing remediations on that instance. Other instances can still report them.
- **Remediation coverage** measures the share of attacking IPs that received a ban, captcha, or another decision. Select a scenario to filter the page. Bot detection shows flagged and rejected challenges and the share of affected IPs that received a remediation.
- Rankings show attacking IPs, attacked machines, targets, endpoints, countries, and networks. Choose the top 10, 20, or 50. Links to individual alerts work while their details remain cached.
- **Top Endpoints** ranks the paths requested in HTTP alerts, read from the `httpUriPath`, `target_uri`, `http_path`, or `uri` field of their events or, without one, of their alert context. It appears once such alerts are collected; alerts archived by older versions have no endpoints. Counts are alerts, not requests, and an alert counts for each of its paths. Because decisions do not record paths, **View Decisions** is unavailable while an endpoint is selected.

Choose individual/all instances, live/simulation mode, Top 10/20/50, calendar presets or custom dates. Dates are calendar days of the configured `ui.timeZone`, or of the server's own zone when it is `browser` (UTC in the Docker image unless `TZ` is set), because the archive stores whole days. Changing the zone applies to newly collected data; days already archived keep the day they were counted on. Today is a partial day, not a rolling 24-hour window. Ranges within today and yesterday chart activity by hour, longer or older ranges by day. Comparisons and new-IP counts are only shown when the preceding period is fully covered.

Counts represent the first captured observation. Deleting alerts or expiring decisions does not subtract history. Each distinct decision counts once, even when its expiry is extended. Remediations are linked to alerts dated in the selected period; issuance charts use the decision’s own creation date. Missing addresses and network ranges do not count as unique attacking IPs. Counts only cover alerts and decisions imported by the existing sync filters.

#### Retention and resets

Collection starts with the alerts and decisions in the cache. Enabling it again backfills available records. Disabling collection finishes pending work and retains summaries until expiry. Chart gaps indicate missing coverage.

Reducing retention permanently removes older summaries. The archive stores counts and relationships between IPs, machines, and scenarios. It also stores the requested paths of HTTP alerts, up to 50 per alert and 256 characters each, without their query strings. It omits alert bodies and other event data.

**Delete cache** preserves statistics. **Settings → General → Danger Zone → Delete all statistics** permanently removes all summaries. If collection is enabled, it then rebuilds what it can from the cache. See [backups](DEPLOYMENT.md#persistence-and-alert-history) before resetting the archive.

## Notifications

Rules run against locally cached CrowdSec data, create in-app notifications, record delivery status, and optionally deliver outbound messages.

### Rules

Every rule has a name, severity (`info`, `warning`, `critical`), incident deduplication, and destination channels. Alert rules filter scenario, target, and simulation state; the scenario filter can include or exclude matching names. `IP Ban` and `New Alert/Decision` also accept exact IP/CIDR filters, and `IP Ban` can include or exclude country codes. `Window Minutes` sets the rolling lookback for each rule evaluation; `Alert Spike` also compares it with the preceding period of equal length. It does not set how often rules are evaluated.

Rules are evaluated after each refresh. While nobody uses the application, instances are only refreshed at their [`idleRefreshInterval`](#global-synchronization) (`10m` by default), so notifications can arrive that much later. `Alert Spike` and `Alert Threshold` rules with a shorter window can miss a burst between two refreshes. For such rules, set `idleRefreshInterval` below the window, or to `0`.

With **Mark as read when delivered**, a rule's notifications are saved as already read once every enabled destination of the rule accepted them, so they do not raise the unread badge. They stay in the notification list. A notification remains unread when any delivery fails or the rule has no enabled destination. Read state is shared, so this applies to all users. The option is off by default and does not change existing notifications.

| Rule type | Behavior |
| --- | --- |
| `Alert Spike` | Compares the current window with the previous window and triggers when percentage increase and minimum alert count are exceeded. |
| `Alert Threshold` | Triggers when matching alerts in the configured time window reach the threshold. |
| `New Alert/Decision` | Creates one notification for every matching alert, decision, or both within the lookback window. Includes record ID, timestamps, scenario, target, source/value, and related alert/decision details. Stable per-record deduplication prevents repeats. |
| `IP Ban` | Triggers once for each active ban decision in the configured window, supports exact IP/CIDR and country filters, and deduplicates duplicate active decision rows for the same ban. |
| `Recent CVE` | Extracts CVE IDs from matching alerts and checks publication age before notifying. |
| `LAPI Availability` | Triggers when CrowdSec LAPI stays unavailable past the outage threshold, with optional recovery notifications. |
| `CrowdSec Update` | Reads the CrowdSec version from each configured Prometheus endpoint and triggers when a newer stable CrowdSec release is available. |
| `Application Update` | Uses the built-in update check and triggers when a newer CrowdSec Web UI version is available. |

#### Rule scope across instances

| Scope | Rules |
| --- | --- |
| Aggregate matching alerts across instances | `Alert Spike`, `Alert Threshold`, `Recent CVE` |
| Evaluate each matching record | `New Alert/Decision`, `IP Ban` |
| Evaluate each instance | `LAPI Availability` |
| Evaluate each Prometheus endpoint | `CrowdSec Update` |
| Application-wide | `Application Update` |

Instance-backed titles and metadata identify the contributing instance or instances.

> [!NOTE]
> The `Recent CVE` rule queries the NVD API to determine when a CVE was published. If outbound access to `services.nvd.nist.gov` is blocked, recent-CVE notifications may be skipped.
>
> The `CrowdSec Update` rule requires a configured Prometheus endpoint with a `cs_info` version metric and outbound access to the CrowdSec GitHub release API. It checks the latest stable release and notifies once per outdated endpoint and target version.

### Destinations

Destinations are independently enabled and reusable across rules. **Send Test** validates saved settings immediately; results are stored as `delivered` or `failed`.

| Destination | Settings |
| --- | --- |
| Apprise | Apprise API URL, then either a configuration key with optional tags (`POST /notify/{key}`, URLs stay on the Apprise server) or notification URLs sent with each request (`POST /notify`, stored encrypted). Optional basic auth for a reverse proxy, title prefix, and notification type (`auto`, `info`, `success`, `warning`, `failure`). Auto type maps `info` to `info`, `warning` to `warning`, and `critical` to `failure`. Use it to reach any [Apprise-supported service](https://github.com/caronc/apprise/wiki) such as Matrix, Discord, Slack, or Pushover. |
| Discord | Channel ID, optional embed fields, dashboard link and mentions by severity. All destinations share the [Discord bot](#discord-bot) configured under **Settings → Integrations**. |
| Email | SMTP host/port/security (`Plain SMTP`, `STARTTLS`, `SMTPS / Implicit TLS`), optional user/password, from address, comma-separated recipients, importance (`auto`, `normal`, `important`), and optional insecure TLS for trusted self-signed SMTP endpoints. Auto importance maps `info` to `normal` and `warning`/`critical` to `important`. The `EHLO` name comes from [`server.hostname`](#server-storage-ui-and-updates). |
| Gotify | Gotify URL, app token, and priority (`auto` or explicit integer). Auto priority maps `info` to `5`, `warning` to `7`, and `critical` to `10`. |
| ntfy | Server URL, topic, optional access token, and priority (`auto`, `min`, `low`, `default`, `high`, `urgent`). Auto priority maps `info` to `default`, `warning` to `high`, and `critical` to `urgent`. |
| Telegram | Chat ID or public `@name`, optional topic ID, and silent delivery. Messages are sent by the bot set up under **Settings → Integrations**, so there is no token per destination. **Connect chat** fills in the IDs of a private chat, group, or topic. For a channel, make the bot an administrator and enter the channel's ID or `@name`. |
| MQTT | Topic and retain flag. Messages are sent to the broker set up under **Settings → Integrations**; see [MQTT and Home Assistant](#mqtt-and-home-assistant). |
| Webhook | Custom HTTP delivery with method (`POST`, `PUT`, `PATCH`), URL, optional query parameters/headers, auth (none, bearer token, or basic auth), body mode (`JSON`, `Text`, `Form`), timeout, retries, retry delay, and optional insecure TLS for trusted self-signed HTTPS endpoints. |

#### Payloads and security

- MQTT JSON contains `title`, `message`, `severity`, `metadata`, `sent_at`, `channel_id`, `channel_name`, `channel_type`, `rule_id`, `rule_name`, and `rule_type`. Tests use `rule_id=test`, `rule_name=Test notification`, and `rule_type=test`.
- Webhook templates expose dotted `event.*` fields for `title`, `message`, `severity`, `metadata`, `sent_at`, `channel_name`, `rule_id`, `rule_name`, `rule_type`, and `app_name` (the configured branding name). Each has a `*Json` variant; nullable rule fields also have `OrUnknown` and `OrUnknownJson` aliases.
- Failed webhooks store HTTP status and a truncated response. `notifications.debugPayloads: true` also logs a truncated rendered body with sensitive form fields redacted; enable it only while troubleshooting.
- Destination secrets are masked and encrypted by `notifications.secretKey`, or an auto-generated key stored in `state.db`.
- `notifications.allowPrivateAddresses: false` blocks private, loopback, and link-local destinations; default: `true`. Hostnames are checked when the connection is made, so a DNS change cannot point a destination at a blocked address. IPv4 addresses embedded in IPv6 forms (for example `::ffff:7f00:1`) are blocked like their IPv4 equivalents.
- Apprise, Gotify, and ntfy follow only same-origin `307`/`308` redirects, and each redirect target is checked again.
- Telegram messages are plain text with a bold title, cut at 4,096 characters. If Telegram asks to slow down for up to 60 seconds, the message is sent again after that time, at most twice.

### Turning an integration off

[Discord](#discord-bot), [MQTT](#mqtt-and-home-assistant) and [Telegram](#telegram-bot) each have a switch under **Settings → Integrations** that turns everything about them off and on again. Everything stays set up in the meantime:

- Their notifications are not sent, as if the destinations were disabled, and are not sent later either. The notifications still appear in the web UI.
- The Telegram bot answers nobody. Connected users stay connected, and commands sent during that time are not run later. If Telegram answers slowly or cannot be reached right after the bot is turned on again, commands from the first few seconds and buttons pressed until then can be ignored too, because they cannot be told apart from older ones. Send them again.
- The published dashboard data is removed from the MQTT broker, and Home Assistant removes its sensors. They come back with the same topics and entities.

[CrowdSec CTI](#crowdsec-cti) has such a switch as well. Turned off, no address is looked up.

The switches also work when `config.yaml` sets the Discord or Telegram bot token or the CTI API key.

## Discord bot

One bot sends notifications to the Discord channels you choose. It only needs outbound HTTPS access to `discord.com`. It does not listen for commands or read channel messages.

1. Create a bot in the [Discord Developer Portal](https://discord.com/developers/applications). Install it on your server and grant **View Channel**, **Send Messages** and **Embed Links** in the destination channel.
2. Under **Settings → Integrations → Discord**, paste the bot token and save. The web UI checks the bot identity with Discord before replacing the saved token. The token is stored encrypted in `state.db`. You can also supply it through [configuration](#discord-settings).
3. In Discord, turn on **Developer Mode**, right-click the channel and choose **Copy Channel ID**.
4. Under **Notifications → Add Destination**, choose **Discord**, paste the ID and give the destination a name. Preview the embed, save it and send a test. Assign the destination to a rule to receive alerts.

Use **Appearance and visible fields** to choose which details appear in the embed. An individual IP can include links to CrowdSec Intelligence, AbuseIPDB and VirusTotal. Hiding that address also hides its links. Hiding the source also leaves out the alert message, which usually names it. Choose a channel whose members may see the alert data.

Mentions are off by default. For each severity, you can enter `@here`, `@everyone`, `<@userID>` or `<@&roleID>`, subject to Discord permissions. Destination and rule tests never mention anyone. If Discord asks the bot to wait up to 60 seconds, delivery retries at most twice. Tests report the rate limit immediately.

## MQTT and Home Assistant

The web UI connects to one MQTT broker. It sends [notifications](#destinations) there and can publish the numbers of the dashboard, which Home Assistant can add as sensors. It only publishes: nobody can change anything in CrowdSec through MQTT.

### Connect a broker

1. Enter the broker under **Settings → Integrations** and choose **Test connection**. The URL starts with `mqtt://`, `mqtts://`, `ws://`, or `wss://`; username and password have their own fields. The password is stored encrypted.
2. For notifications, add an **MQTT** destination under **Notifications** and enter a topic.
3. Turn on **Publish dashboard data** and choose what to publish.
4. Turn on **Add to Home Assistant**. Home Assistant needs its [MQTT integration](https://www.home-assistant.io/integrations/mqtt/) connected to the same broker.

The web UI connects for each notification, and stays connected while it publishes dashboard data. `notifications.allowPrivateAddresses` also applies to the broker.

Older versions stored a broker with every MQTT destination. The first start of this version moves the broker of the first enabled destination to **Settings → Integrations**. Destinations with another broker or login are turned off, because there is only one broker now, and the log names them. If a destination cannot be moved, for example because the encryption key has changed, it sends nothing until the broker is saved under **Settings → Integrations**.

### Published data

All topics start with the base topic, by default `crowdsec`. Every installation on a broker needs its own base topic.

| Topic | Content |
| --- | --- |
| `crowdsec/status` | `online`, or `offline` when the web UI is stopped or has lost its connection |
| `crowdsec/alerts` | `{"count": 42, "simulated": 2, "period": "168h"}` |
| `crowdsec/decisions` | `{"count": 7, "simulated": 0}` |
| `crowdsec/top/<list>` | `{"entries": [{"label": "Germany", "value": "DE", "count": 12}], "period": "168h"}` with up to ten entries. Lists: `countries`, `scenarios`, `as`, `ips`, `targets`, and `machines`. |
| `crowdsec/instances/<id>/…` | The same topics for a single instance, with **Also publish each instance on its own** |

- `count` includes simulated entries; `simulated` says how many. Decisions are counted without duplicates, once per instance.
- `period` is the time the alerts are from: [`crowdsec.sync.lookback`](#global-synchronization), or the longest `instances[].sync.lookback` of the published instances.
- Messages are retained and sent when a value changes. Expired decisions are noticed within a minute.
- As long as the history of a counted instance is not completely synchronized, for example after the first start, the last published values stay. Data of other instances published on their own is not affected.
- MQTT notification destinations cannot use these topics.
- Everyone who can read these topics sees the data, whatever [instances](#instance-access) their account in the web UI has. The top lists contain IP addresses and the names of your machines. Limit access on the broker or leave lists out.

### Home Assistant

Home Assistant adds one device with a sensor for each chosen value, and one more device per instance if instances are published on their own. The state of a top list is its first entry; the attribute `entries` contains the whole list. The sensors become unavailable when the web UI is offline.

Turning off a value, publishing, or MQTT, or removing the broker, removes its topics and sensors. If the old broker cannot be reached at that moment, the web UI tries again every hour for up to 30 days.

## Telegram bot

One bot serves [notifications](#destinations) and, if you turn it on, all users of the web UI. The web UI fetches messages from Telegram itself, so it needs outbound HTTPS access to `api.telegram.org` but no public address, webhook, or open port.

### Set up

1. In Telegram, send `/newbot` to [@BotFather](https://t.me/BotFather) and copy the token.
2. Paste it under **Settings → Integrations** and save. The token is checked with Telegram and stored encrypted.
3. For notifications, add a **Telegram** destination under **Notifications** and choose **Connect chat**.
4. To use the bot for more than notifications, turn on **Bot actions**.

Every installation needs its own bot. If two use the same one, Telegram delivers messages to only one of them, and Settings shows a warning.

### Bot actions

All actions are off by default, and the bot then only sends notifications. Turning an action off takes effect at once and keeps users connected.

| Action | Who can use it |
| --- | --- |
| View decisions and alerts | Every connected user. The other actions need it. |
| Delete decisions | Administrators and operators |
| Add decisions | Administrators |
| Delete alerts | Administrators |

The bot never allows more than the web UI does. Every command runs as the connected user and follows their current role, [instance access](#instance-access), read-only mode, and the allowlist check. Bulk deletions, bans that override an allowlist, and settings are only available in the web UI. Bot actions need dashboard authentication; without it, only notifications work.

| Command | What it does |
| --- | --- |
| `/decisions [search]`, `/alerts [search]` | Lists five entries per page, with buttons for details and deleting. Uses the same search syntax as the web UI. |
| `/ban <ip> [duration] [reason]` | Adds a ban, for example `/ban 192.0.2.10 24h port scan`. |
| `/unban <ip>` | Finds the active decisions of an IP to delete. |
| `/disconnect` | Disconnects the Telegram account. |

Every change must be confirmed within 60 seconds. The bot answers commands only in private chats, and it does not run commands that were sent while the web UI was offline.

### Connect a user

1. Under **Settings → Profile**, choose **Connect Telegram** and confirm with your password. SSO users need to have signed in within the last 10 minutes.
2. Open the bot with the link or QR code and press **Start**. The link works once, for 5 minutes.
3. Check the Telegram account shown in the web UI and confirm.

Each user can connect one Telegram account, and each Telegram account belongs to one user. New connections can only view. Turn on **Allow changes from Telegram** in your profile to use the other actions.

Access lasts 90 days and starts over with every sign-in to the web UI. If your account has both a local and an SSO sign-in, the connection uses the role of the one you connected with, and only that sign-in extends the connection or gives it more access. The bot sends a reminder 7 days and 1 day before it pauses. Administrators can change the limit for local and SSO accounts, and users can choose a shorter one. SSO connections stop working when the identity provider in the settings is changed or removed. Access ends at once when the account is disabled or deleted, its password or authenticator app is changed, its MFA is reset, or the user or an administrator disconnects it.

### Security

- Anyone who can use an unlocked Telegram app of a connected user can use the bot as that user. Turn on Telegram's two-step verification and an app passcode.
- Bot messages, including IP addresses, pass through Telegram's servers and are not end-to-end encrypted.
- Everyone in a group sees the notifications sent there, whatever their role in the web UI.
- When someone is removed only at the identity provider, their Telegram access lasts until it expires. To end it at once, disconnect them under **Settings → Users**.
- Anyone who has the bot token can read messages sent to the bot and write to your users as the bot, but cannot run commands as them. Replace a leaked token with @BotFather's `/revoke`.
