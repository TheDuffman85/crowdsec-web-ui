# Load Testing Guide

CrowdSec Web UI includes a deterministic fake LAPI and synthetic SQLite dataset for testing bootstrap, paging, filtering, refreshes, and multi-instance behavior without a large production CrowdSec deployment.

- Contributor setup: [DEVELOPMENT.md](DEVELOPMENT.md)
- Operator setup and configuration: [README.md](README.md)

## Quick Start

Run the default profile locally.

```bash
./run.sh loadtest
# equivalent
./run.sh loadtest default
```

The workflow seeds the source database, builds the frontend, imports through the normal bootstrap path, and starts the UI at `http://localhost:3000/`.

### Authentication

| Setting | Value |
| --- | --- |
| Username | `load` |
| Password | `test` |
| Authentication | Enabled; set `CONFIG_AUTH_ENABLED=false` to disable |
| Passkey | Dummy credential for exercising the button and request; authentication is expected to fail |

Load-test mode logs seed timings, synchronization progress, `/api` requests, and event-loop stalls of at least `100ms`.

## Profiles

```bash
./run.sh loadtest default
./run.sh loadtest blocklist
./run.sh loadtest blocklists-mixed
./run.sh loadtest multi-instance
./run.sh loadtest multi-instance-medium
./run.sh loadtest allowlists
./run.sh loadtest metrics-fleet
./run.sh loadtest alert-sessions
./run.sh loadtest alert-sessions-multi
./run.sh loadtest statistics
./run.sh loadtest statistics-multi
./run.sh loadtest blocklist-placeholders
```

| Profile | Initial workload | Main use |
| --- | --- | --- |
| `default` | 300,000 alerts, 300,000 decisions, one 100,000-decision blocklist | General bootstrap, dashboard, filtering, paging, and refresh baseline |
| `blocklist` | 7,582 alerts, 410,463 decisions, 199,069-decision blocklist, 53,500-decision refreshes | Concentrated CAPI/LISTS workload |
| `blocklists-mixed` | 10,000 alerts, 500,000 decisions; blocklists of 125,000, 100,000, and 60,000 | Empty, expired, expiring, and large delta-blocklist cases |
| `multi-instance` | Primary 25k/25k, Secondary 15k/15k, Edge 10k/10k alerts/decisions | Quick multi-instance and colliding upstream-ID checks |
| `multi-instance-medium` | Three instances with 100,000 alerts and 100,000 decisions each | Medium multi-instance benchmarking |
| `allowlists` | `multi-instance` alert workload plus five allowlists of 50,000, 25,000, 10,000, 5,000, and 1,000 entries per instance | Allowlists page, cross-instance differences, IP checks, and the manual-decision allowlist guard |
| `metrics-fleet` | 10,000 alerts, 10,000 decisions; one central LAPI metrics endpoint with 40 remediation components, 45 log processors, and per-agent parser, AppSec, bot-detection, whitelist, and scenario metrics | Metrics page lists beyond their collapsed size, filtering, Show all, and totals |
| `alert-sessions` | 300,000 alerts and decisions: 20-alert bursts from 5,000 repeat IPs, plus a 60,000-alert burst from one IP in the newest 20 minutes | Grouped Alerts paging, including the longest session read |
| `alert-sessions-multi` | Primary 25k/25k, Secondary 15k/15k, Edge 10k/10k alerts/decisions: 20-alert bursts from 500 IPs shared by all instances, plus a 3,000-alert burst from one IP on each instance | Hands-on testing of grouped Alerts per instance and in the Combined view |
| `statistics` | 40,000 shaped alerts and up to 40,000 decisions (including a 10,000-decision blocklist) in the cache, plus about 90,000 archived alerts covering the rest of 90 days; long-term statistics enabled | Statistics page queries, findings, finding details, and capture of the cache window |
| `statistics-multi` | Primary 6k, Secondary 4k, Edge 2k shaped alerts (each including a small blocklist) in the cache, plus about 33,000 archived alerts at 200, 133, and 67 alerts per day covering the rest of 90 days; long-term statistics enabled | Statistics page per instance and in the Combined view, with attackers shared across instances |
| `blocklist-placeholders` | 100,000 alerts and up to 220,000 decisions; about 30% of the alerts are blocklist importer batches with a `0.0.0.0` or `::` source, plus about 96,000 archived alerts covering the rest of 90 days, stored like versions before the placeholder migration; long-term statistics enabled | Dashboard Top IPs, the IP Quick Filter, `ip:""` searches, statistics, and new-alert notifications with placeholder sources, and the one-time statistics archive migration |

### Profile details

- `default` distributes remaining decisions across regular alerts and includes active, expired, simulated, and duplicate-value cases. Each minute adds 100 alerts and 100 decisions.
- `blocklist` splits refresh decisions across LISTS and CAPI alerts and enables the CAPI filter.
- `blocklists-mixed` also creates 1,000 alerts without decisions, 500 alerts with expired decisions, and 8,000 decisions that expire 5–15 minutes after seeding. Each refresh adds three blocklist alerts with 1,000–25,000 decisions per alert and alternating LISTS/CAPI origins.
- In multi-instance profiles, IDs start at `1` independently for each fake LAPI. Primary exposes two metrics endpoints, Secondary one, and Edge none.
- Multi-instance metrics endpoints return a representative Prometheus snapshot for API, parser, AppSec, bot-detection, scenario, whitelist, timing, and heartbeat views.
- `metrics-fleet` adds a `Central LAPI` metrics endpoint to the single instance. Bouncers mix stream, live, and mixed modes; machines are 70% online, 20% stale, and 10% without a heartbeat timestamp. Heartbeats are computed on each scrape, so statuses stay current. Each machine also adds a parser source, two parser nodes, and parser timing; every third machine adds an AppSec listener and every fourth a whitelist, and the fleet adds 30 scenarios. Every AppSec listener also runs bot detection: its challenge funnel adds up (solved plus rejected submissions equals submitted), it lists more than five reasons (eight `request score` rejections, protocol and cookie failures, and five exemptions), and every other listener has an operator `GrantChallengeCookie` reason long enough to truncate.
- `LOADTEST_METRICS_BOUNCERS` and `LOADTEST_METRICS_MACHINES` work with every profile; in multi-instance profiles the fleet is added to every metrics endpoint.
- `LOADTEST_LAPI_LATENCY_MS` (default `0`) delays every alert list the fake LAPI returns, to simulate a LAPI reached over the network during syncs.
- `alert-sessions-multi` gives one attacker a separate session on every instance it reaches. The burst exceeds the 2,000 alert IDs a session keeps, so its decision counts are partial. Small blocklists add rows without an address, and each minute adds 10 alerts per instance from five of the shared IPs, so those sessions grow while the test runs.
- `statistics` seeds `statistics.db` with the history before the cache window through the real consolidation code, at the cache's daily rate, and records it as covered so comparisons and new-IP counts work for every preset up to 30 days (Last 90 days has no complete preceding period with the default 90-day retention). The cache window is then captured by the normal background job (every 5 minutes with a 60-second budget, saved as editable settings), so the page shows "Importing cached history" for the first minutes. Seeding takes about 8 seconds and the archive about 130 MB.
- `statistics` alerts follow patterns each finding should report: `dev-bastion` stops reporting 12 days before the seed, `proxy-02` receives about 30% of attacks in the last week, `crowdsecurity/http-generic-bf` and `crowdsecurity/vpatch-CVE-2025-29927` appear only in the last 5 days, AppSec virtual patches and `custom/http-admin-probing` never receive a decision, AppSec bot detection starts 14 days before the seed (`crowdsecurity/rejected-browser-submission` and `crowdsecurity/suspicious-browser-submission` alerts carry kind `bot-detection`, one event, CrowdSec's message, event meta and alert context, and never receive a decision, while `crowdsecurity/appsec-bot-challenge-too-many-requests` and `-too-many-submissions` ban), 35% of alerts come from 2,400 Google LLC addresses in 60 `/24` ranges, a skewed pool of 15,000 repeat attackers returns after bans and reaches several machines, and 5% of sources are IPv6 hosts in 20 `/64` ranges. Refreshes add one alert per minute with the same patterns, close to the seeded daily rate.
- `statistics-multi` applies the `statistics` patterns to all three instances. Instances share one attacker pool, so most IPs attack two or three of them, and each instance has its own quiet `dev-bastion` and busy `proxy-02`. The archive rate is fixed by `LOADTEST_STATISTICS_DAILY_ALERTS=200` for Primary, and Secondary and Edge get their share of the cache volume, so a short `CONFIG_CROWDSEC_SYNC_LOOKBACK` from `.env` does not inflate the archive (with `7d` the cache is denser than the archive). Refreshes add one alert and one decision per instance every 5 minutes. Seeding takes about 4 seconds and the archive about 50 MB.
- Scale the statistics workload with `LOADTEST_ALERTS` (cache volume and daily rate), `LOADTEST_STATISTICS_HISTORY_DAYS` (archive length), and `LOADTEST_STATISTICS_DAILY_ALERTS` (archive rate; `0` follows the cache; in multi-instance profiles the rate of Primary, with the others scaled by their alert counts). The archive needs roughly 1.5 KB per alert. A shorter `CONFIG_CROWDSEC_SYNC_LOOKBACK` (for example from `.env`) packs the cached alerts into fewer days and raises the archive rate with them: with `7d`, seeding builds about 500,000 archived alerts (about 730 MB, 1 minute). The seed log prints the estimate first.
- `blocklist-placeholders` models third-party blocklist importers: each importer alert is named `external/blocklist (…)`, comes from the `blocklist-importer` machine, has the source `0.0.0.0` (10% use `::`) without location data, and carries the listed IPs only on its `cscli-import` decisions. The concentrated 20,000-decision blocklist still has no address, so `ip:""` matches both kinds. Refreshes add 20 alerts per minute with the same share of importer batches, so a new-alert notification rule shows `Source: Aggregate`. Seeding takes about 20 seconds and the archive about 115 MB.
- `LOADTEST_STATISTICS_LEGACY_PLACEHOLDERS=true` stores the archived importer cells under `0.0.0.0`, as older versions did, and clears the migration marker, so the server clears them once when it opens the archive. The seed times the same migration on a copy of the archive and fails if a placeholder cell remains.
- Set `LOADTEST_FAILING_LAPI=true` to make Edge fail for partial-availability and partial-write tests.
- `LOADTEST_ALLOWLIST_SIZES` generates deterministic centralized allowlists, held in memory by every fake LAPI. Entries are 70% IPv4 addresses, 15% IPv4 `/28` ranges, and 15% IPv6 addresses or `/80` ranges; 60% have a description and 20% expire within 90 days, while the rest use CrowdSec's zero-time expiration. Every third allowlist is Console-managed.
- The first allowlist starts with `45.1.0.0/16` to `45.8.0.0/16`, which cover part of the synthetic alert sources, so alert details show the Allowlisted badge and Add Decision asks for a bypass for those addresses.
- In multi-instance mode, Secondary and Edge each miss every 50th entry (at different offsets) and the last allowlist, so the Combined view shows `Missing on` badges and allowlists that only Primary has. Allowlist checks match addresses inside ranges and ranges containing entries, like LAPI.

Defaults live in `scripts/load-test-profiles/`. Explicit `LOADTEST_*` and `CONFIG_*` environment variables take precedence.

## Benchmark List, Search, and Facet Requests

For the standard 300k/300k profile, disable authentication for the benchmark client, wait for bootstrap to finish, and run:

```bash
CONFIG_AUTH_ENABLED=false ./run.sh loadtest
pnpm run loadtest:benchmark:multi
```

For a multi-instance profile, target its Primary instance explicitly:

```bash
CONFIG_AUTH_ENABLED=false ./run.sh loadtest multi-instance
LOADTEST_BENCHMARK_INSTANCE=primary pnpm run loadtest:benchmark:multi
```

The benchmark measures cold and warm low-cardinality, alert-decision-state, and IP facets, then reports Alerts, Decisions, search, Dashboard, and facet p50/p95 latency separately over three runs. It also runs list pagination and advanced search concurrently with an uncached IP facet. Facet responses are checked for the 50-value hard bound.

| Variable | Default | Purpose |
| --- | --- | --- |
| `LOADTEST_BASE_URL` | `http://127.0.0.1:3133` | Backend benchmark target. |
| `LOADTEST_BENCHMARK_INSTANCE` | `default` | Instance used for scoped measurements; use `primary` with multi-instance profiles. |
| `LOADTEST_BENCHMARK_SAMPLES` | `5` | Samples collected per run. |
| `LOADTEST_ALERTS_BASELINE_P95_MS` | unset | Existing no-facet Alerts p95; when set, fail above a 10% regression. |
| `LOADTEST_SEARCH_BASELINE_P95_MS` | unset | Existing no-facet search p95; when set, fail above a 10% regression. |
| `LOADTEST_FILTERED_ALERTS_COLD_LIMIT_MS` | `2000` | Maximum cold filtered Alerts page latency, including exact totals. |
| `LOADTEST_FILTERED_ALERTS_WARM_PAGE_LIMIT_MS` | `500` | Maximum latency for Alerts pages 2–4 served from the bounded ID window. |
| `LOADTEST_FILTERED_DECISIONS_COLD_LIMIT_MS` | `5000` | Maximum cold date-filtered Decisions page latency, including exact totals and duplicate promotion. |
| `LOADTEST_FILTERED_DECISIONS_WARM_PAGE_LIMIT_MS` | `500` | Maximum latency for pages 2–4 served from the bounded filtered-page window. |

Warm facets fail above 500ms, cold facets fail above two seconds, and list/search fail when one concurrent facet raises p95 by more than 25%. Filtered Alerts fail when the cold ID window exceeds two seconds or cached pages 2–4 exceed 500ms. Date-filtered Decisions fail when the cold ranking window exceeds five seconds, cached pages 2–4 exceed 500ms, or concurrent Dashboard analytics pushes paging beyond the cold limit. Grouped Alerts fail when a cold session window exceeds the filtered Alerts cold limit, cached pages 2–4 exceed the warm page limit, or a concurrent cold session window raises list p95 by more than 25%. Run them with `./run.sh loadtest alert-sessions` for realistic groups, because the other profiles generate almost no repeat IPs. Set the two historical baseline variables to enforce the no-facet 10% regression gates. Compare Primary-only results, bootstrap logs, and process RSS with the existing 300k baseline; the script deliberately does not combine them into one score.

## Benchmark Placeholder Sources

Run the `blocklist-placeholders` profile with authentication disabled, wait for bootstrap to finish, and run:

```bash
CONFIG_AUTH_ENABLED=false ./run.sh loadtest blocklist-placeholders
pnpm run loadtest:benchmark:placeholders
```

For the scoped instance and the Combined view, the benchmark checks that the Dashboard Top IPs and the alert IP facet never list a placeholder, that the facet has an empty value, that `ip:""` finds at least every `ip=0.0.0.0` and `ip="::"` alert, and that `ip:0.0.0.0` still finds them. With statistics enabled it checks the last 90 days: no placeholder among attackers, no remediations for importer scenarios, and remediation types that add up to the total. It then reports cold and warm p50/p95 latency, with an ordinary address search and the unfiltered list as baselines. Against the code before the placeholder change, every check fails.

| Variable | Default | Purpose |
| --- | --- | --- |
| `LOADTEST_BASE_URL` | `http://127.0.0.1:$LOADTEST_BACKEND_PORT` (`3000`) | Backend benchmark target. |
| `LOADTEST_BENCHMARK_INSTANCE` | `default` | Instance used for scoped measurements. |
| `LOADTEST_BENCHMARK_SAMPLES` | `5` | Warm samples per request. |
| `LOADTEST_PLACEHOLDER_COLD_LIMIT_MS` | `2000` | Maximum cold IP facet and placeholder search latency, and warm Dashboard p95. |
| `LOADTEST_PLACEHOLDER_WARM_LIMIT_MS` | `500` | Maximum warm p95 for searches and the IP facet. |
| `LOADTEST_PLACEHOLDER_STATISTICS_LIMIT_MS` | `5000` | Maximum cold and warm p95 latency of the 90-day statistics query. |

## Benchmark Long-Term Statistics

Run `pnpm run loadtest:benchmark:statistics` to compare collection on and off with repeated and distinct source IPs. The benchmark uses temporary databases and reports insert times, p95 request latency during consolidation, historical query times, and storage usage. Investigate differences above 5% on your hardware.

Adjust the workload with `STATISTICS_BENCHMARK_RECORDS` (10,000), `STATISTICS_BENCHMARK_RUNS` (5), and `STATISTICS_BENCHMARK_SAMPLES` (30).

## Dataset Overrides

### Small dataset example

```bash
LOADTEST_ALERTS=1000 LOADTEST_DECISIONS=1000 ./run.sh loadtest
```

| Variable | Default profile value | Purpose |
| --- | --- | --- |
| `LOADTEST_PROFILE` | `default` | Container profile name. |
| `LOADTEST_ALERTS` | `300000` | Primary/default initial alerts. |
| `LOADTEST_DECISIONS` | `300000` | Primary/default initial decisions. |
| `LOADTEST_SEED` | `1337` | Deterministic generator seed. |
| `LOADTEST_DB_DIR` | `/tmp/crowdsec-web-ui-load-test` | Synthetic database directory. |
| `LOADTEST_BACKEND_PORT` | `3000` | Local load-test server port. |
| `LOADTEST_ACTIVE_DECISION_RATIO` | `0.7` | Fraction of generated decisions that are active. |
| `LOADTEST_SIMULATION_RATIO` | `0.1` | Fraction of generated simulated records. |
| `LOADTEST_DUPLICATE_VALUE_RATIO` | `0.15` | Fraction of duplicate decision values. |
| `LOADTEST_BLOCKLIST_DECISIONS` | `100000` | Decisions concentrated in one blocklist alert. |
| `LOADTEST_BLOCKLIST_SIZES` | Empty | Comma-separated blocklist sizes; overrides `LOADTEST_BLOCKLIST_DECISIONS`. |
| `LOADTEST_EMPTY_ALERTS` | `0` | Trailing alerts with no decisions. |
| `LOADTEST_EXPIRED_ALERTS` | `0` | Preceding decision-bearing alerts containing only expired decisions. |
| `LOADTEST_EXPIRING_SOON_DECISIONS` | `0` | Decisions expiring 5–15 minutes after the seed timestamp. |
| `LOADTEST_ALERT_SESSION_SIZE` | `1` | Consecutive alerts generated as one burst from one IP. Values above `1` leave out list origins, which have no address to group by. |
| `LOADTEST_ALERT_SOURCE_IPS` | `0` | Size of the IP pool bursts draw from, shared by all instances; `0` gives each burst its own IP. When set, refresh alerts come from five IPs of the pool. |
| `LOADTEST_ALERT_BURST_SIZE` | `0` | Alerts from one IP in the newest 20 minutes, the longest read for grouped Alerts. In multi-instance profiles, every instance gets this burst from the same IP. |
| `LOADTEST_REFRESH_ALERTS` | `100` | Alerts added in each due head refresh. |
| `LOADTEST_REFRESH_DECISIONS` | `100` | Decisions added in each normal refresh. |
| `LOADTEST_REFRESH_DECISIONS_MIN_PER_ALERT` | `0` | Minimum decisions per refresh alert in blocklist mode. |
| `LOADTEST_REFRESH_DECISIONS_MAX_PER_ALERT` | `0` | Maximum decisions per refresh alert; values above zero enable blocklist mode. |
| `LOADTEST_REFRESH_DECISION_ORIGINS` | Empty (`mixed`) | Comma-separated origins used by refresh decisions. |
| `LOADTEST_MULTI_INSTANCE` | `false` | Enables Primary, Secondary, and Edge fake LAPIs. |
| `LOADTEST_FAILING_LAPI` | `false` | Makes Edge return failures in multi-instance mode. |
| `LOADTEST_SECONDARY_ALERTS` | `100000` | Secondary initial alerts when not set by a profile. |
| `LOADTEST_SECONDARY_DECISIONS` | `100000` | Secondary initial decisions when not set by a profile. |
| `LOADTEST_SECONDARY_BLOCKLIST_DECISIONS` | `25000` | Secondary concentrated blocklist size. |
| `LOADTEST_EDGE_ALERTS` | `25000` | Edge initial alerts when not set by a profile. |
| `LOADTEST_EDGE_DECISIONS` | `50000` | Edge initial decisions when not set by a profile. |
| `LOADTEST_EDGE_BLOCKLIST_DECISIONS` | `10000` | Edge concentrated blocklist size. |
| `LOADTEST_ALLOWLIST_SIZES` | Empty | Comma-separated entry counts, one allowlist per value; works with every profile. |
| `LOADTEST_METRICS_BOUNCERS` | `0` | Synthetic remediation components added to the metrics scrape. |
| `LOADTEST_METRICS_MACHINES` | `0` | Synthetic log processors added to the metrics scrape. |
| `LOADTEST_STATISTICS` | `false` | Shapes alerts for the Statistics page, seeds the archive before the cache window, and enables collection. Single-instance profiles only. |
| `LOADTEST_STATISTICS_HISTORY_DAYS` | `90` | Days of statistics history, including the cache window; retention is at least the 90-day default. |
| `LOADTEST_STATISTICS_DAILY_ALERTS` | `0` | Archived alerts per day; `0` uses the cache's daily rate. In multi-instance profiles it sets Primary's rate and scales the others by their alert counts. |
| `LOADTEST_PLACEHOLDER_ALERT_RATIO` | `0` | Fraction of regular alerts, refresh alerts, and archived alerts generated as blocklist importer batches with a `0.0.0.0` or `::` source. |
| `LOADTEST_STATISTICS_LEGACY_PLACEHOLDERS` | `false` | Stores archived placeholder cells under `0.0.0.0` like older versions, so the server migrates them on start. |

### Application configuration

Application behavior uses the normal `CONFIG_*` variables.

- The default profile sets `CONFIG_AUTH_ENABLED=true`, `CONFIG_CROWDSEC_SYNC_LOOKBACK=30d`, `CONFIG_CROWDSEC_SYNC_REFRESH_INTERVAL=1m`, and `CONFIG_CROWDSEC_SIMULATIONS_ENABLED=true`.
- Explicit `CONFIG_*` values override profile defaults.
- OIDC uses the standard `CONFIG_AUTH_OIDC_*` variables, including indexed group arrays.

## Synthetic Refresh Behavior

- Initial and later records are exposed through the fake LAPI and imported by the normal synchronization code.
- `LOADTEST_BLOCKLIST_SIZES` accepts values such as `125000,100000,60000`; remaining decisions are distributed across other decision-bearing alerts.
- `LOADTEST_REFRESH_DECISIONS_MAX_PER_ALERT > 0` creates per-alert refresh blocklists with deterministic sizes between the configured minimum and maximum instead of using `LOADTEST_REFRESH_DECISIONS`.
- Refresh records are timestamped inside the authoritative delta window.
- Historical reconciliation requests never generate unrelated refresh batches.
- No decisions are generated when `LOADTEST_ALERTS=0`, because CrowdSec decisions are embedded in alert payloads.

## Containerized Load Test

The development workflow publishes `ghcr.io/theduffman85/crowdsec-web-ui:loadtest`. It is a drop-in replacement for the regular image: retain the ports, authentication environment, OIDC environment, and `/app/data` volume; change the tag and select a profile.

```yaml
services:
  crowdsec-web-ui:
    image: ghcr.io/theduffman85/crowdsec-web-ui:loadtest
    ports:
      - "3000:3000"
    volumes:
      - ./data:/app/data
    environment:
      LOADTEST_PROFILE: blocklists-mixed
```

`LOADTEST_PROFILE` accepts `default`, `blocklist`, `blocklists-mixed`, `multi-instance`, `multi-instance-medium`, `allowlists`, `metrics-fleet`, `alert-sessions`, `alert-sessions-multi`, `statistics`, `statistics-multi`, or `blocklist-placeholders`. Individual `LOADTEST_*` and `CONFIG_*` variables override profile defaults. CrowdSec connection settings are ignored.

### Database Safety

- Local mode defaults to `/tmp/crowdsec-web-ui-load-test`.
- The container ignores `CONFIG_STORAGE_DATA_DIR` and uses `LOADTEST_DB_DIR`, also defaulting to `/tmp/crowdsec-web-ui-load-test` inside the container.
- The synthetic database, including `statistics.db`, is recreated on every container start.
- The `/app/data` application database is never used for synthetic seeding, even when that directory is mounted.
