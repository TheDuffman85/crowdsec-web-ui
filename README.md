<div align="center">
  <img src="client/public/logo.svg" alt="CrowdSec Web UI Logo" width="400" />
</div>

<div align="center">

  [![GitHub Workflow Status](https://img.shields.io/github/actions/workflow/status/TheDuffman85/crowdsec-web-ui/release.yml?style=flat-square&logo=github&label=build)](https://github.com/TheDuffman85/crowdsec-web-ui/actions/workflows/release.yml)
  [![Trivy Scan](https://img.shields.io/github/actions/workflow/status/TheDuffman85/crowdsec-web-ui/trivy-scan.yml?style=flat-square&logo=aqua&label=security)](https://github.com/TheDuffman85/crowdsec-web-ui/actions/workflows/trivy-scan.yml)
  [![GitHub License](https://img.shields.io/github/license/TheDuffman85/crowdsec-web-ui?style=flat-square&logo=github)](https://github.com/TheDuffman85/crowdsec-web-ui/blob/main/LICENSE)
  [![GitHub last commit](https://img.shields.io/github/last-commit/TheDuffman85/crowdsec-web-ui?style=flat-square&logo=github)](https://github.com/TheDuffman85/crowdsec-web-ui/commits/main)
  [![Latest Container](https://img.shields.io/badge/ghcr.io-latest-blue?style=flat-square&logo=github)](https://github.com/users/TheDuffman85/packages/container/package/crowdsec-web-ui)

</div>

# CrowdSec Web UI

Investigate alerts, manage decisions, and track attack trends across one or more [CrowdSec](https://crowdsec.net/) instances from a self-hosted web UI.

[Quick start](#quick-start) · [Configuration](CONFIGURATION.md) · [Deployment](DEPLOYMENT.md) · [API](API.md) · [Development](DEVELOPMENT.md)

## Features

- **Dashboard and statistics** show attack locations, active decisions, recurring IPs, and changes over time.
- **IP Inspector** shows active decisions for a single IPv4 or IPv6 address, including matching networks, expiry times, linked alerts and live allowlist checks per instance. With a [CrowdSec CTI](CONFIGURATION.md#crowdsec-cti) API key, it also shows the reputation of the address. Open it from the sidebar or use the inspection icon next to an IP in Alerts or Decisions.
- **Alerts and decisions** support saved searches, IP sessions, manual bans, allowlist checks, and CSV or JSON exports.
- **Monitoring** includes Prometheus metrics and notifications through Apprise, [Discord](CONFIGURATION.md#discord-bot), Email, Gotify, MQTT, ntfy, Telegram, or webhooks.
- **[MQTT and Home Assistant](CONFIGURATION.md#mqtt-and-home-assistant)** receive alert counts, active decisions, and top lists, with sensors that Home Assistant adds by itself.
- **[Telegram bot](CONFIGURATION.md#telegram-bot)** lets users look up alerts and decisions and, if you turn it on, ban or unban IPs with the rights of their account.
- **Access control** includes local accounts, TOTP, passkeys, OIDC, and per-user instance restrictions.
- **Personalization** includes 14 languages, light and dark themes, mobile layouts, and [custom branding](CONFIGURATION.md#branding).

### Screenshots

These examples use synthetic data from three CrowdSec instances. Select an image to see it at full size.

<p>
  <a href="screenshots/dashboard.png"><img src="screenshots/dashboard.png" alt="Dashboard" width="48%"></a>
  <a href="screenshots/alerts.png"><img src="screenshots/alerts.png" alt="Alerts and linked decisions for one instance" width="48%"></a>
</p>
<p>
  <a href="screenshots/alert_details.png"><img src="screenshots/alert_details.png" alt="Alert details with CrowdSec context" width="48%"></a>
  <a href="screenshots/decisions.png"><img src="screenshots/decisions.png" alt="Decisions" width="48%"></a>
</p>

<details>
<summary><strong>Show more screenshots</strong></summary>
<br>

<p>
  <a href="screenshots/metrics.png"><img src="screenshots/metrics.png" alt="Runtime Metrics" width="48%"></a>
  <a href="screenshots/multi_instance.png"><img src="screenshots/multi_instance.png" alt="Alerts from all instances with the source instance shown for each row" width="48%"></a>
</p>
<p>
  <a href="screenshots/quick_filters.png"><img src="screenshots/quick_filters.png" alt="Quick filters applied to alerts" width="48%"></a>
  <a href="screenshots/saved_filters.png"><img src="screenshots/saved_filters.png" alt="Saved and recently used filters" width="48%"></a>
</p>
<p>
  <a href="screenshots/search_syntax.png"><img src="screenshots/search_syntax.png" alt="Search Syntax" width="48%"></a>
  <a href="screenshots/add_decision.png"><img src="screenshots/add_decision.png" alt="Add Decision" width="48%"></a>
</p>
<p>
  <a href="screenshots/ip_inspector.png"><img src="screenshots/ip_inspector.png" alt="IP Inspector with CrowdSec CTI reputation and matching decisions across instances" width="48%"></a>
  <a href="screenshots/export.png"><img src="screenshots/export.png" alt="Export of decisions as CSV or JSON with selectable fields" width="48%"></a>
</p>
<p>
  <a href="screenshots/notifications.png"><img src="screenshots/notifications.png" alt="Notification Center" width="48%"></a>
  <a href="screenshots/notification_rule.png"><img src="screenshots/notification_rule.png" alt="Notification Rule" width="48%"></a>
</p>
<p>
  <a href="screenshots/allowlists.png"><img src="screenshots/allowlists.png" alt="Allowlists" width="48%"></a>
  <a href="screenshots/settings.png"><img src="screenshots/settings.png" alt="Profile settings for display preferences and sign-in methods" width="48%"></a>
</p>
<p align="center">
  <a href="screenshots/statistics.png"><img src="screenshots/statistics.png" alt="Long-term statistics with findings, period comparisons, and an activity chart" width="55%"></a>
  <a href="screenshots/compact_alerts.png"><img src="screenshots/compact_alerts.png" alt="Compact alerts on a phone" width="20%"></a>
  <a href="screenshots/update_available.png"><img src="screenshots/update_available.png" alt="Mobile navigation with an available update and a link to the release" width="20%"></a>
</p>

</details>

## Quick Start

You need a running CrowdSec Local API (LAPI) and Docker Compose. This example uses a watcher password. For certificate authentication, follow the [mTLS setup](DEPLOYMENT.md#mtls-compose-alternative).

### 1. Register the Web UI

Generate a password with `openssl rand -hex 32`. Replace `your-crowdsec-password` with that value in the command for your installation and in the Compose file below.

```bash
# CrowdSec in Docker
docker exec crowdsec cscli machines add crowdsec-web-ui --password 'your-crowdsec-password' -f /dev/null

# Or, for CrowdSec installed on the host
sudo cscli machines add crowdsec-web-ui --password 'your-crowdsec-password' -f /dev/null
```

> [!IMPORTANT]
> Keep `-f /dev/null` to avoid overwriting CrowdSec's existing credentials file.

### 2. Start with Docker Compose

Add this service to your CrowdSec Compose project. The Web UI must be able to reach `crowdsec:8080` on a shared network.

```yaml
services:
  crowdsec-web-ui:
    image: ghcr.io/theduffman85/crowdsec-web-ui:latest
    container_name: crowdsec_web_ui
    ports:
      - "3000:3000"
    environment:
      CONFIG_INSTANCE_LAPI_URL: http://crowdsec:8080
      CONFIG_INSTANCE_LAPI_AUTH_USERNAME: crowdsec-web-ui
      CONFIG_INSTANCE_LAPI_AUTH_PASSWORD: "your-crowdsec-password"
    volumes:
      - ./data:/app/data
    restart: unless-stopped
```

If CrowdSec runs on the host, set `CONFIG_INSTANCE_LAPI_URL` to `http://host.docker.internal:8080`. On Linux, add `extra_hosts: ["host.docker.internal:host-gateway"]` to the service. Ensure LAPI accepts connections from the Docker network.

Start the Web UI from the directory containing your Compose file.

```bash
docker compose up -d crowdsec-web-ui
```

Open [localhost:3000](http://localhost:3000) and create the initial administrator account.

> [!CAUTION]
> Before exposing the Web UI publicly, put it behind an [HTTPS reverse proxy](DEPLOYMENT.md#https-reverse-proxy) and keep port 3000 private. Installations migrated from versions without authentication stay unauthenticated until you set `CONFIG_AUTH_ENABLED=true`.

Other options include [Docker run](DEPLOYMENT.md#docker-run-alternative), the [rootless image](DEPLOYMENT.md#rootless-image), and [Kubernetes](DEPLOYMENT.md#kubernetes). The repository's [Compose file](docker-compose.yml) builds from source.

## Configuration

The Web UI creates `/app/data/config.yaml` on first start (`./data/config.yaml` on the host with the volume above). Initial `CONFIG_*` values populate the file. On later starts, environment variables override the file in memory unless `CONFIG_PERSIST_OVERRIDES=true`.

If a control is locked in **Settings**, remove the corresponding value from both the file and environment to manage it in the UI again. Restart after changing the file, environment, or secrets.

| Common setting | Environment variable | Default |
| --- | --- | --- |
| [Alert history](#persistence-and-alert-history) | `CONFIG_CROWDSEC_SYNC_LOOKBACK` | `168h` |
| [Refresh interval](CONFIGURATION.md#global-synchronization) | `CONFIG_CROWDSEC_SYNC_REFRESH_INTERVAL` | `1m` |
| Dashboard refresh button | `CONFIG_CROWDSEC_SYNC_MANUAL_REFRESH_ENABLED` | `false` |
| Include simulations | `CONFIG_CROWDSEC_SIMULATIONS_ENABLED` | `false` |
| [Prometheus endpoint](CONFIGURATION.md#prometheus-metrics-page) | `CONFIG_INSTANCE_METRICS_URL` | Unset |
| [URL prefix](DEPLOYMENT.md#proxy-requirements) | `CONFIG_SERVER_BASE_PATH` | Unset |
| Read-only mode | `CONFIG_UI_READ_ONLY` | `false` |
| IP Inspector | `CONFIG_UI_IP_INSPECTOR_ENABLED` | `true` |

See the [configuration reference](CONFIGURATION.md) for all settings, [secret files](CONFIGURATION.md#environment-overrides), and [alert source filters](CONFIGURATION.md#alert-source-filtering), or start from [config.example.yaml](config.example.yaml).

### Multiple CrowdSec instances

Define one entry per LAPI in `instances` or use indexed variables such as `CONFIG_INSTANCES_0_LAPI_URL`. Give each instance a stable ID and a unique name. Never reuse an ID for a different LAPI. See the [Compose and YAML examples](CONFIGURATION.md#multiple-crowdsec-instances).

Choose one instance or **All instances** in the sidebar. Adding a decision or cleaning up an IP across all instances affects every selected LAPI. Deleting a single row affects only its source instance.

## Authentication

Administrators manage local accounts under **Settings → Users**. Use **Settings → Profile** for your own password, TOTP, passkeys, and display preferences.

| Role | Permissions |
| --- | --- |
| Read-only | View data, save filters, and edit personal preferences |
| Operator | Read-only permissions plus deleting individual decisions |
| Admin | Manage all instances, decisions, alerts, users, and settings |

### Instance access

Under **Settings → Users → Instance access**, administrators can limit local operators and read-only users to specific instances. Only **All instances** includes future additions automatically. See [access rules](CONFIGURATION.md#instance-access) for linked accounts and notifications.

### OIDC

Configure SSO under **Settings → Authentication** or in YAML. Register `https://<host>/api/auth/oidc/callback` with your provider, including any base path. See the [OIDC guide](CONFIGURATION.md#oidc) for group mapping, logout, and [account linking](CONFIGURATION.md#linking-local-and-sso-sign-in).

Removing someone from an identity provider leaves their local credentials active. Disable the linked account in **Settings → Users** to revoke both sign-in methods.

## Using the Web UI

Every page header shows LAPI status and the last refresh time. When manual refresh is enabled, **Refresh** fetches changes. Its menu also offers **Latest Window** and **Full**.

Select the **Edit Mode** pencil beside the dashboard date range to reorder cards with the grip or arrows, resize them with the corner handle or the **Size** button in each card header, and hide or restore individual cards. The desktop default uses five columns and automatic rows. Activity History and World Map span two columns each, with Top Countries beside them. Top AS, Top Scenarios, Top IPs, Top Targets, and Top Machines fill the second row. All cards start at a height of 10 list rows. Existing saved layouts stay unchanged.

Choose up to six columns and eight rows. With only a row count set, the dashboard estimates the columns from the visible cards. Narrow screens limit the column count, and extra cards flow into additional rows. **Column span** uses the selected grid or 12 tracks when both settings are automatic. **Row span** lets a card fill up to four rows. Choosing a height replaces the row span. Choose **Auto** or a list-row preset, or drag the corner to adjust the height one list row at a time. Previously saved fixed heights appear as **Custom** until changed. To align a map or chart with a list, choose **Size** → **Height** → **10 list rows** on one card, then **Apply height to row**. This copies the height to the other single-row cards in that row. The option appears when they all support the chosen height. **List entries** sets how many entries every top list shows, from 5 to 50 (10 by default). **Percentage basis** switches all lists between global and filtered totals. **Fit to screen** sizes the visible charts above the top lists. Select **Save** to keep the layout in this browser. **Reset to default** followed by **Save** restores all cards and their original sizes and order without changing filters.

Select **Trend** in the dashboard's Activity History to add a trend line for alerts. It is off by default, and the browser remembers the choice.

### Quick Filters

Dashboard, Alerts, and Decisions share filters, dates, and simulation mode in the current browser. Select a country on the map or open **Filters** to narrow results. The × beside the filter count clears quick filters. Page-specific filters remain under **Unavailable** on other pages.

Use the magnifying glass to edit a query. Collapsing the search field keeps it active. The bookmark button saves named filters and shows your five most recent searches. These follow your account across devices.

### Search Syntax

Use `:` for a case-insensitive substring and `=` for an exact match. Expand search and select **Search syntax help** for the fields available on each page.

| Syntax | Example |
| --- | --- |
| Free text / quoted phrase | `ssh hetzner`, `"nginx bf"` |
| Field contains / exact value | `country:germany`, `country=DE` |
| Date comparison | `date>=2026-03-24`, `date<2026-03-25T12:00:00Z` |
| Negative / empty | `-sim:simulated`, `sim<>simulated`, `origin:""`, `origin<>""` |
| Boolean / grouping | `country:(germany OR france) AND -sim:simulated` |
| Decision filters | `status:active AND action:ban`, `alert:123 OR ip:"192.168.5.0/24"` |

### Alerts and decisions

- **Grouped by IP** starts a new session after more than 30 minutes of inactivity from the same IP. **Delete Session** removes alerts in that session matching the current search and their linked decisions.
- **Inactive** and **Duplicates** are off by default on Decisions. Open a decision from an alert to include all matching duplicates.
- **Expiration**, next to **Inactive** and **Duplicates** on Decisions, shows active decisions expiring within **15m**, **1h**, **24h**, or **7d**, soonest first. With duplicates hidden, only the longest matching decision for each IP or range counts. Choose **All** to clear it. **Expiration** and **Inactive** turn each other off. It is not part of the search, so saved filters do not include it.
- **Add Decision** checks allowlists before submitting. A match requires **Bypass allowlist**. An unavailable or unsupported allowlist check cannot block a decision.
- On phones, Alerts and Decisions default to [compact view](screenshots/compact_alerts.png). Use the rows icon to switch views and **Table columns** to choose details. The browser remembers each page's layout.
- **Export** on Alerts and Decisions downloads the rows matching the current search and filters as CSV or JSON, with the fields you choose. Decisions can include expired and duplicate ones.
- **Settings → Export** downloads all cached alerts, decisions, or both as JSON.
- **Settings → Links** manages the [external links](CONFIGURATION.md#external-links), such as CrowdSec CTI on a source address, and adds your own that open alerts, decisions, and inspected IPs in tools such as Grafana, with the source IP and time range filled in.

### Sharing alerts and decisions

Open an alert and copy the URL from your browser’s address bar to share it.
Links include the CrowdSec instance because alert IDs can repeat across instances:

```text
https://your-host/alerts?id=70&instance=your-instance-id
```

`instance` is the selection in the sidebar. When it differs from the alert's own
instance, such as `instance=all`, or is absent because only one instance is
configured, the link names the alert's instance separately:

```text
https://your-host/alerts?id=70&instance=all&alert_instance=your-instance-id
```

Include your deployment base path before `/alerts` if configured. Recipients need
an account with access to the instance; after signing in they return to the alert.
Older `/alerts?id=70` links still work with one instance. With multiple instances,
the recipient is asked to select the instance.

Decision lists can also be linked using `/decisions?alert_id=70&instance=your-instance-id`
or `/decisions?q=id%3A123&instance=your-instance-id`. Add `&include_expired=true` to
include expired decisions. `alert_id` links accept `alert_instance` in the same way.

### Notifications

Create a rule under **Notifications** to track alerts, bans, recent CVEs, LAPI outages, or updates. Attach a destination for external delivery or leave it empty for in-app notifications. Use **Send Test** to check a saved destination. See [rules and destinations](CONFIGURATION.md#notifications).

## Deployment and Security

<a id="trusted-ips-for-delete-operations-optional"></a>

### Trusted IPs for Alert Deletion

If deleting alerts returns `403 Forbidden`, check `api.server.trusted_ips` in CrowdSec's `/etc/crowdsec/config.yaml`. Machine registration alone does not grant alert deletion. Add the Web UI's source address or the narrowest appropriate Docker network range, then restart CrowdSec. Until then, the Web UI keeps the alerts queued and tries again at growing intervals of up to one hour; the application log and a notice for administrators on the Dashboard and Alerts pages name the refused address.

```yaml
api:
  server:
    trusted_ips:
      - 127.0.0.1
      - ::1
      - 172.20.0.0/24  # Replace with your Web UI network
```

See the [CrowdSec configuration reference](https://docs.crowdsec.net/docs/configuration/crowdsec_configuration/) and the [audit log](CONFIGURATION.md#audit-log).

### Health Check

- `GET /api/health` returns `200` while the Web UI is running, even during a LAPI outage.
- `GET /api/health/lapi` returns `200` when all instances are connected and `503` otherwise. Append `?instance=<id>` to check one.

Both [health endpoints](DEPLOYMENT.md#health-check) are public. The LAPI endpoint exposes instance IDs, names, and connection status regardless of account restrictions.

## Persistence and Alert History

Mount the entire data directory at `/app/data`. **Back up `config.yaml`, `state.db`, and `statistics.db`** (when present) before upgrading. Stop the application before copying database files or use SQLite's online backup API.

The cache keeps seven days of alerts by default, plus active decisions and their alerts until expiry. During outages, the UI serves cached data. **Settings → General → Danger Zone → Delete cache** rebuilds the cache from available LAPI history and preserves archived statistics. See [backups and upgrades](DEPLOYMENT.md#persistence-and-alert-history).

### Long-term statistics

New installations collect statistics for 90 days by default. On older installations, enable collection under **Settings → General → Statistics**. Statistics use calendar days and survive alert deletion. Reducing retention permanently removes older summaries. See [collection, retention, and resets](CONFIGURATION.md#long-term-statistics).

### SQLite database maintenance

If startup reports reclaimable space in an older cache, stop the Web UI, enable `storage.incrementalVacuumEnabled`, and remove only `cache.db`, `cache.db-wal`, and `cache.db-shm` from the cache directory. Restart to rebuild the cache. Keep `state.db` and `statistics.db`.

Helper processes for queries, statistics and synchronization exit after a minute without work and start again on demand.

## Documentation

| Guide | Contents |
| --- | --- |
| [Configuration reference](CONFIGURATION.md) | YAML, environment variables, authentication, and notifications |
| [Deployment guide](DEPLOYMENT.md) | Docker, certificates, reverse proxies, Kubernetes, and backups |
| [API reference](API.md) | Authentication, routes, parameters, and request/response shapes |
| [Development guide](DEVELOPMENT.md) | Local setup, builds, tests, metadata, translations, and synchronization internals |
| [Load testing guide](LOAD_TESTING.md) | Synthetic profiles, overrides, benchmarks, and container workflow |

### Star History

[![Star History Chart](https://api.star-history.com/chart?repos=TheDuffman85/crowdsec-web-ui&type=date&legend=top-left&sealed_token=9ExrBj959SHoYDVrUI2c-akdPv5Zyoz6uNjLtcB6zzaGFgbK82L19SN4RUbpWRpWB97X3DthMUv9EoqwSrVA9r-jdTRcE0Dudybq-lXBlytL5phHpuYGvQ)](https://www.star-history.com/?repos=TheDuffman85%2Fcrowdsec-web-ui&type=date&legend=top-left)

## Related Projects

[Linux Update Dashboard](https://github.com/TheDuffman85/linux-update-dashboard) checks and applies Linux package updates across multiple servers.
