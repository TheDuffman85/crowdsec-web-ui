# Deploying CrowdSec Web UI

Start with the [Docker Compose quick start](README.md#quick-start). See the [configuration reference](CONFIGURATION.md) for environment variables and YAML settings.

- [Docker run](#docker-run-alternative) · [mTLS](#mtls-compose-alternative) · [Custom LAPI certificates](#local-or-custom-lapi-certificate)
- [HTTPS reverse proxy](#https-reverse-proxy) · [Traefik](#traefik-example) · [Nginx](#nginx-example)
- [Rootless image](#rootless-image) · [Kubernetes](#kubernetes) · [Health checks](#health-check)
- [Backups, upgrades, and cache recovery](#persistence-and-alert-history) · [Alert deletion permissions](README.md#trusted-ips-for-alert-deletion)

## Docker Run Alternative

Replace the password and network name with the values for your CrowdSec installation.

```bash
docker pull ghcr.io/theduffman85/crowdsec-web-ui:latest
mkdir -p data
docker run -d \
  --name crowdsec_web_ui \
  -p 3000:3000 \
  -v "$(pwd)/data:/app/data" \
  -e CONFIG_INSTANCE_LAPI_URL=http://crowdsec:8080 \
  -e CONFIG_INSTANCE_LAPI_AUTH_USERNAME=crowdsec-web-ui \
  -e CONFIG_INSTANCE_LAPI_AUTH_PASSWORD=your-crowdsec-password \
  --network your_crowdsec_network \
  ghcr.io/theduffman85/crowdsec-web-ui:latest
```

## mTLS Compose Alternative

Configure LAPI TLS authentication and create a client certificate and key using the [CrowdSec TLS authentication guide](https://docs.crowdsec.net/docs/local_api/tls_auth/). Join the Web UI to the same Docker network as CrowdSec.

```yaml
services:
  crowdsec-web-ui:
    image: ghcr.io/theduffman85/crowdsec-web-ui:latest
    container_name: crowdsec_web_ui
    ports:
      - "3000:3000"
    environment:
      CONFIG_INSTANCE_LAPI_URL: https://crowdsec:8080
      CONFIG_INSTANCE_LAPI_AUTH_TYPE: mtls
      CONFIG_INSTANCE_LAPI_AUTH_CERT_FILE: /certs/agent.pem
      CONFIG_INSTANCE_LAPI_AUTH_KEY_FILE: /certs/agent-key.pem
      # CONFIG_INSTANCE_LAPI_TLS_CA_FILE: /certs/ca.pem
    volumes:
      - ./data:/app/data
      - /path/on/host/agent.pem:/certs/agent.pem:ro
      - /path/on/host/agent-key.pem:/certs/agent-key.pem:ro
      # - /path/on/host/ca.pem:/certs/ca.pem:ro
    restart: unless-stopped
```

Adjust the URL and certificate paths. Enable `CONFIG_INSTANCE_LAPI_TLS_CA_FILE` and its volume when LAPI uses a private CA.

## Local or Custom LAPI Certificate

A self-signed certificate or internal CA may produce the following error.

```
Login failed: unable to get local issuer certificate
```

Mount the CA certificate and configure it for the LAPI instance.

```yaml
services:
  crowdsec-web-ui:
    image: ghcr.io/theduffman85/crowdsec-web-ui:latest
    container_name: crowdsec_web_ui
    ports:
      - "3000:3000"
    environment:
      CONFIG_INSTANCE_LAPI_URL: https://crowdsec:8080
      CONFIG_INSTANCE_LAPI_AUTH_USERNAME: crowdsec-web-ui
      CONFIG_INSTANCE_LAPI_AUTH_PASSWORD_FILE: /run/secrets/crowdsec_password
      CONFIG_INSTANCE_LAPI_TLS_CA_FILE: /certs/root_ca.crt
    secrets:
      - crowdsec_password
    volumes:
      - ./data:/app/data
      - /path/on/host/root_ca.crt:/certs/root_ca.crt:ro
    restart: unless-stopped

secrets:
  crowdsec_password:
    file: ./secrets/crowdsec_password.txt
```

Keep the CA mount read-only. `CONFIG_INSTANCE_LAPI_TLS_CA_FILE` maps to `instances[0].lapi.tls.caFile`; no image rebuild is needed.

## HTTPS Reverse Proxy

CrowdSec Web UI listens for HTTP on port `3000` and does not obtain or terminate TLS certificates itself. Put a reverse proxy in front of it for HTTPS deployments and keep port `3000` private to the proxy.

HTTPS is required for passkeys because browsers expose WebAuthn only in a [secure context](https://developer.mozilla.org/en-US/docs/Web/Security/Secure_Contexts). `http://localhost` is suitable for local testing, but a remote deployment needs a stable hostname and a certificate trusted by the browser. Passkeys registered for one hostname cannot be used from a different hostname.

The proxy must preserve `Host` (or set `X-Forwarded-Host`) and set `X-Forwarded-Proto` to the original scheme. The application uses these headers for WebAuthn origins, secure session cookies, OIDC callback URLs, and mutation-origin checks.

### Traefik example

This minimal example assumes Traefik already has a `websecure` entrypoint, a Let's Encrypt resolver named `letsencrypt`, and an external Docker network named `proxy`. Add the labels and proxy network to the existing Web UI service, replacing the hostname and CrowdSec settings.

```yaml
services:
  crowdsec-web-ui:
    image: ghcr.io/theduffman85/crowdsec-web-ui:latest
    expose:
      - "3000"
    environment:
      CONFIG_INSTANCE_LAPI_URL: http://crowdsec:8080
      CONFIG_INSTANCE_LAPI_AUTH_USERNAME: crowdsec-web-ui
      CONFIG_INSTANCE_LAPI_AUTH_PASSWORD: your-crowdsec-password
      # For https://crowdsec.example.com/crowdsec/:
      # CONFIG_SERVER_BASE_PATH: /crowdsec
    volumes:
      - ./data:/app/data
    labels:
      - traefik.enable=true
      - traefik.docker.network=proxy
      # For /crowdsec/, append: && PathPrefix(`/crowdsec`)
      - 'traefik.http.routers.crowdsec-web-ui.rule=Host(`crowdsec.example.com`)'
      - traefik.http.routers.crowdsec-web-ui.entrypoints=websecure
      - traefik.http.routers.crowdsec-web-ui.tls.certresolver=letsencrypt
      - traefik.http.services.crowdsec-web-ui.loadbalancer.server.port=3000
    networks:
      - proxy
      - crowdsec
    restart: unless-stopped

networks:
  proxy:
    external: true
  crowdsec:
    external: true
    name: your_crowdsec_network
```

Traefik supplies the forwarded headers and WebSocket upgrade handling automatically. See the [Traefik ACME documentation](https://doc.traefik.io/traefik/reference/install-configuration/tls/certificate-resolvers/acme/) if the `letsencrypt` resolver is not configured yet.

### Nginx example

This equivalent example assumes Nginx already terminates HTTPS and the Web UI port is published only on loopback, for example `127.0.0.1:3000:3000`.

```nginx
# For https://crowdsec.example.com/crowdsec/, set
# CONFIG_SERVER_BASE_PATH=/crowdsec and replace both `/` paths below
# with `/crowdsec/`.
location / {
    proxy_pass http://localhost:3000/;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Host $http_host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
}
```

### Proxy requirements

- Set `CONFIG_SERVER_BASE_PATH` to a path such as `/crowdsec` without a trailing slash. The application redirects `/` to that path and serves its API and assets there.
- With Traefik on a shared hostname, add `CONFIG_SERVER_BASE_PATH: /crowdsec` and use a router rule such as ``Host(`example.com`) && PathPrefix(`/crowdsec`)``. Do not configure `StripPrefix`; the application expects to receive the base path.
- Configure HSTS at the TLS-terminating proxy.

## Rootless Image

The regular image starts as root, gives `/app/data` to the `node` user (`1000:1000`) and then drops privileges, so a new bind mount works without preparation. Each release is also published as a rootless image that starts as `1000:1000`, does not contain `gosu`, never changes file ownership, and needs no added capabilities. It meets the Kubernetes Pod Security Standards **restricted** profile.

| Image | Tags |
| --- | --- |
| Regular | `latest`, `<version>`, `dev` |
| Rootless | `latest-rootless`, `<version>-rootless`, `dev-rootless` |

Both run the same application, and the regular image's process runs as `node` as well. The difference is only who prepares the data directory: with the rootless image, a bind-mounted directory must be writable by `1000:1000` before the first start. Otherwise Docker creates it as root and the container exits with `/app/data is not writable`. Named volumes need no preparation.

With `cap_drop: [ALL]`, use the rootless image or set `user: "1000:1000"` and prepare the data directory. Starting the regular image as root requires `SETUID` and `SETGID` to drop privileges; the entrypoint reports a user-switch error if that fails.

```bash
mkdir -p ./data && sudo chown 1000:1000 ./data
```

Switching from the regular image needs no change: it has already given `/app/data` to `1000:1000`. A separate `storage.cacheDir` mount must be writable by the container user with either image. With rootless Docker or Podman, change the ownership inside the user namespace instead, for example `podman unshare chown 1000:1000 ./data`.

On Kubernetes, let `fsGroup` set the ownership of the volume:

```yaml
spec:
  securityContext:
    runAsUser: 1000
    runAsGroup: 1000
    runAsNonRoot: true
    fsGroup: 1000
    fsGroupChangePolicy: OnRootMismatch
    seccompProfile:
      type: RuntimeDefault
  containers:
    - name: crowdsec-web-ui
      image: ghcr.io/theduffman85/crowdsec-web-ui:latest-rootless
      securityContext:
        allowPrivilegeEscalation: false
        capabilities:
          drop: ["ALL"]
```

`/app/data` in the rootless image also belongs to group `0`, so platforms that assign a random UID with GID `0`, such as OpenShift, can use it.

## Kubernetes

A [Helm chart for CrowdSec Web UI](https://github.com/zekker6/helm-charts/tree/main/charts/apps/crowdsec-web-ui) is maintained by zekker6. For a restricted security context, use the [rootless image](#rootless-image).

## Health Check

The public endpoint is `GET /api/health`. Startup does not wait for LAPI: bootstrap retries in the background, so the container can become healthy before synchronization completes.

```bash
curl http://localhost:3000/api/health
# {"status":"ok","lapi":{"status":"healthy","connected":true}}
```

`/api/health` always returns `200` while the Web UI is running, so the container is not restarted when CrowdSec restarts. To monitor the LAPI connection itself, use `GET /api/health/lapi`. It returns `200` when every configured instance is connected and `503` otherwise, with per-instance `connected`, `last_check`, and `offline_since` fields. Add `?instance=<id>` to check a single instance.

```bash
curl http://localhost:3000/api/health/lapi
# {"status":"healthy","connected":true,"instances":[{"id":"default","name":"CrowdSec","connected":true,"last_check":"2026-11-30T10:00:00.000Z","offline_since":null,"sync_state":"complete","synced_through":"2026-11-30T09:59:30.000Z"}]}
```

For Uptime Kuma, either use an HTTP monitor on `/api/health/lapi`, or a JSON Query monitor on `/api/health` with the expression `lapi.connected` and expected value `true`. Neither needs access to the Docker socket or the LAPI port.

A connected LAPI does not mean the cache is current. Each instance also reports `sync_state`, the result of its latest cache sync (`idle`, `syncing`, `complete`, `partial`, or `failed`), and `synced_through`, the end of the latest LAPI window committed to the cache. Neither changes the status code. To alert on stale data, compare `synced_through` with the current time and allow at least the refresh interval; to alert on incomplete data, check for `partial` or `failed`. Set `ui.syncWarningVisible: true` to also show a warning on the Dashboard, Alerts, and Decisions pages when the selected instance's last sync did not complete.

The status comes from LAPI login, the machine heartbeat (every `30s` by default), and synchronization; health requests never contact LAPI. With `heartbeatInterval: 0`, the status only changes on synchronization, which can be as slow as the idle refresh interval, so check `last_check`.

The built-in check runs every 30 seconds with a five-second timeout, a 10-second start period, and three retries.

```bash
docker inspect --format='{{.State.Health.Status}}' crowdsec_web_ui
```

The check calls `/api/health` on the port the server actually listens on, which the server records in `/tmp/crowdsec-web-ui.port` at startup. Changing `server.port` therefore only needs a matching port mapping, and `server.basePath` does not affect the check. If `/tmp` is not writable (for example with `read_only: true` and no tmpfs), the server logs a warning and the check falls back to `CONFIG_SERVER_PORT`, then `PORT`, then `3000`.

The image contains neither `curl` nor `wget`, so a custom `healthcheck:` in Compose must use Node, for example `["CMD", "node", "/app/dist/server/healthcheck.js"]`.

## Persistence and Alert History

Application state, cached alert details, and optional historical statistics use separate SQLite files:

| File | Location | Contents | When lost |
| --- | --- | --- | --- |
| `state.db` | `storage.dataDir` | Users, passkeys, notification channels, rules and history, saved filters, queued alert deletions, and UI settings | Gone; restore it from a backup |
| `cache.db` | `storage.cacheDir` | Alerts, decisions and pending statistics observations synchronized from LAPI | Available LAPI history is reimported; unprocessed observations may be lost |
| `statistics.db` | `storage.dataDir` | Daily statistics, hourly activity for the last two days, and compact deduplication identities, when enabled | Gone; restore it from a backup |

Mount the directories, not single files: WAL mode also uses `cache.db-wal` / `cache.db-shm` and, when statistics are enabled, `statistics.db-wal` / `statistics.db-shm`. Stop the application before copying database files for a backup, or use SQLite’s online backup API. Back up `statistics.db` alongside `state.db` and `config.yaml`; completed statistics cannot be rebuilt after the underlying LAPI history expires.

To keep the cache on fast node-local storage while `state.db` and `config.yaml` stay on backed-up or network storage, set `storage.cacheDir` to a separate mount. The regular image only fixes ownership of `/app/data`, and the [rootless image](#rootless-image) none, so a cache mount elsewhere must be writable by the container user. `state.db` uses a rollback journal and is written rarely, so it works on network filesystems that do not support WAL.

Upgrading from a version that used a single `crowdsec.db` copies its durable data into `state.db` on the first start and then deletes `crowdsec.db`. Cached alerts and decisions are not copied; the first start runs a full synchronization of `crowdsec.sync.lookback`. Back up the data directory before upgrading. Older versions cannot read the new files.

- History survives restarts, merges with new LAPI data, and expires after `crowdsec.sync.lookback` (default: seven days). Decisions that are still active are imported and kept regardless of their age, together with their alerts, so long bans stay visible until they expire. Those older than the lookback are checked against LAPI on startup and on a manual full refresh, or regularly with `crowdsec.sync.reconcileDecisionsBeyondLookback: true`.
- A restart with an intact `cache.db` only fetches what changed since the last successful synchronization. Changes to the lookback, alert filters, simulations or an instance's LAPI URL trigger a full synchronization instead; `crowdsec.sync.fullResyncOnStartup: true` forces one on every start.
- Initial imports and reconciliation retry in smaller windows after timeouts.
- During LAPI outages, the application serves its available cache and retries in the background; partial imports are marked.

For a full cache reset, use **Delete cache** in the **Danger Zone** of the General settings tab (requires enforcement permission, asks for confirmation) or `POST /api/cache/clear`. It deletes cached alerts, decisions and allowlists and syncs them again; long-term statistics are kept. Synchronization internals are documented in [DEVELOPMENT.md](DEVELOPMENT.md#cache-and-synchronization-internals).

For SQLite maintenance, see [reclaiming cache space](README.md#sqlite-database-maintenance). For archive retention and resets, see [long-term statistics](CONFIGURATION.md#long-term-statistics).
