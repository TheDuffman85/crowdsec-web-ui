#!/bin/bash
set -e

# The image runs as the unprivileged 'node' user (1000:1000) and never changes
# file ownership itself. Preparing mounted directories is a deployment concern:
# chown bind mounts on the host, or use fsGroup on Kubernetes. Named volumes
# inherit the correct ownership from the image's /app/data.
if [ "$(id -u)" == "0" ]; then
    echo "WARNING: running as root. The image defaults to user 1000:1000; files created now will be owned by root."
fi

if [ -d "/app/data" ] && [ ! -w "/app/data" ]; then
    echo "ERROR: /app/data is not writable by user $(id -u):$(id -g)." >&2
    echo "Fix the ownership of the mounted directory on the host, for example:" >&2
    echo "  sudo chown -R $(id -u):$(id -g) /path/to/your/data" >&2
    echo "On Kubernetes, set securityContext.fsGroup: $(id -g) on the pod." >&2
    exit 1
fi

# Keep SQLite WAL/SHM files intact. They can contain committed writes that have
# not been checkpointed into the database yet, especially after a restart.

exec "$@"
