#!/usr/bin/env bash
set -euo pipefail

# crowdsec-node-agent installer for Debian / Proxmox / Ubuntu / LXC
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/TheDuffman85/crowdsec-web-ui/main/agent/install.sh | sudo ALLOWED_IP=<web-ui-ip> bash
# Optional env overrides:
#   AGENT_PORT=8095
#   ALLOWED_IP=<your-crowdsec-web-ui-host-ip>
#   AGENT_REPO=TheDuffman85/crowdsec-web-ui
#   AGENT_VERSION=agent-latest

AGENT_PORT="${AGENT_PORT:-8095}"
ALLOWED_IP="${ALLOWED_IP:-}"
AGENT_REPO="${AGENT_REPO:-TheDuffman85/crowdsec-web-ui}"
AGENT_VERSION="${AGENT_VERSION:-agent-latest}"
BIN_PATH="/usr/local/bin/crowdsec-node-agent"
ENV_PATH="/etc/crowdsec-node-agent.env"
SERVICE_PATH="/etc/systemd/system/crowdsec-node-agent.service"

if [[ "$(id -u)" -ne 0 ]]; then
  echo "Error: please run as root (sudo)." >&2
  exit 1
fi

ARCH="$(uname -m)"
case "$ARCH" in
  x86_64|amd64) GOARCH="amd64" ;;
  aarch64|arm64) GOARCH="arm64" ;;
  *) echo "Unsupported architecture: $ARCH" >&2; exit 1 ;;
esac

if [[ "$AGENT_VERSION" == "latest" ]]; then
  DOWNLOAD_URL="https://github.com/${AGENT_REPO}/releases/latest/download/crowdsec-node-agent-linux-${GOARCH}"
else
  DOWNLOAD_URL="https://github.com/${AGENT_REPO}/releases/download/${AGENT_VERSION}/crowdsec-node-agent-linux-${GOARCH}"
fi

echo "==> Downloading crowdsec-node-agent (${GOARCH}) from ${DOWNLOAD_URL}"
curl -fsSL "$DOWNLOAD_URL" -o "${BIN_PATH}.tmp"
chmod 0755 "${BIN_PATH}.tmp"
mv "${BIN_PATH}.tmp" "${BIN_PATH}"

if [[ -f "$ENV_PATH" ]]; then
  echo "==> Keeping existing ${ENV_PATH}"
  # shellcheck disable=SC1090
  source "$ENV_PATH"
  AGENT_TOKEN="${AGENT_TOKEN:-}"
else
  AGENT_TOKEN="$(openssl rand -hex 24)"
  ALLOWED_IPS_LIST="127.0.0.1,172.17.0.1"
  if [[ -n "$ALLOWED_IP" ]]; then
    ALLOWED_IPS_LIST="${ALLOWED_IPS_LIST},${ALLOWED_IP}"
  fi
  cat > "$ENV_PATH" <<EOF
AGENT_LISTEN=0.0.0.0:${AGENT_PORT}
AGENT_TOKEN=${AGENT_TOKEN}
AGENT_ALLOWED_IPS=${ALLOWED_IPS_LIST}
CROWDSEC_CONFIG_DIR=/etc/crowdsec
CROWDSEC_SNAPSHOT_DIR=/var/lib/crowdsec-node-agent/snapshots
EOF
  chmod 0600 "$ENV_PATH"
fi

mkdir -p /var/lib/crowdsec-node-agent/snapshots
chmod 0700 /var/lib/crowdsec-node-agent /var/lib/crowdsec-node-agent/snapshots

cat > "$SERVICE_PATH" <<EOF
[Unit]
Description=CrowdSec Node Agent (crowdsec-web-ui)
After=network-online.target crowdsec.service
Wants=network-online.target

[Service]
Type=simple
EnvironmentFile=${ENV_PATH}
ExecStart=${BIN_PATH}
Restart=always
RestartSec=3
NoNewPrivileges=true
ProtectHome=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable --now crowdsec-node-agent.service

if [[ -n "$ALLOWED_IP" ]] && command -v ufw >/dev/null 2>&1 && ufw status | grep -q "Status: active"; then
  echo "==> Adding UFW rule: allow ${ALLOWED_IP} -> ${AGENT_PORT}/tcp"
  ufw allow from "${ALLOWED_IP}" to any port "${AGENT_PORT}" proto tcp comment "crowdsec-node-agent" >/dev/null || true
fi

echo ""
echo "=================================================================="
echo " crowdsec-node-agent installed and running!"
echo "=================================================================="
echo " Listen:     0.0.0.0:${AGENT_PORT}"
echo " Allowed IP: ${ALLOWED_IP:-<configure AGENT_ALLOWED_IPS in ${ENV_PATH}>}"
echo " Token:      ${AGENT_TOKEN}"
echo " Status:     systemctl status crowdsec-node-agent"
echo "=================================================================="
